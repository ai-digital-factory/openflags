import type { Database } from "bun:sqlite"

import { nanoid } from "nanoid"

import type { UserRow } from "./db.js"

const SESSION_COOKIE_NAME = "openflags_session"
const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

// Login rate limiting: max attempts per window
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000 // 15 minutes
const LOGIN_MAX_ATTEMPTS = 5

// Argon2id parameters: 64 MiB memory, 3 iterations
const ARGON2_MEMORY_COST = 65536
const ARGON2_TIME_COST = 3

export function getSessionIdFromRequest(req: Request): string | null {
  const cookie = req.headers.get("Cookie")
  if (!cookie) return null
  const match = cookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`))
  return match ? decodeURIComponent(match[1].trim()) : null
}

export function setSessionCookieHeader(sessionId: string): string {
  const expires = new Date(Date.now() + SESSION_DURATION_MS)
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}`
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
}

export async function getSessionUser(db: Database, req: Request): Promise<UserRow | null> {
  const sessionId = getSessionIdFromRequest(req)
  if (!sessionId) return null
  // Also check that session was created after any password change
  const row = db
    .query(
      `SELECT u.id, u.email, u.password_hash, u.role, u.created_at FROM users u
       JOIN sessions s ON s.user_id = u.id
       WHERE s.id = ? AND s.expires_at > datetime('now')
         AND (u.password_changed_at IS NULL OR s.created_at >= u.password_changed_at)`
    )
    .get(sessionId) as UserRow | undefined
  return row ?? null
}

export function requirePlatformAdmin(db: Database, userId: string): boolean {
  const row = db.query("SELECT role FROM users WHERE id = ?").get(userId) as
    | { role: string }
    | undefined
  return row?.role === "admin"
}

export function requireCanCreateProject(db: Database, userId: string): boolean {
  const row = db.query("SELECT role FROM users WHERE id = ?").get(userId) as
    | { role: string }
    | undefined
  return row?.role === "admin" || row?.role === "developer"
}

export async function requireAuth(
  db: Database,
  req: Request
): Promise<{ user: UserRow } | { body: unknown; status: number }> {
  const user = await getSessionUser(db, req)
  if (!user) {
    return { body: { error: "Unauthorized", message: "Not logged in" }, status: 401 }
  }
  return { user }
}

export async function signup(
  db: Database,
  body: { email?: string; password?: string }
): Promise<{ body: unknown; status: number; sessionId?: string }> {
  const email = body.email?.trim().toLowerCase()
  const password = body.password
  if (!email) return { body: { error: "email is required" }, status: 400 }
  if (!password || password.length < 8) {
    return { body: { error: "password must be at least 8 characters" }, status: 400 }
  }
  const userId = nanoid()
  const passwordHash = await Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: ARGON2_MEMORY_COST,
    timeCost: ARGON2_TIME_COST,
  })
  const existingCount = db.query("SELECT COUNT(*) as c FROM users").get() as { c: number }
  const role = existingCount.c === 0 ? "admin" : "member"
  try {
    db.run("INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)", [
      userId,
      email,
      passwordHash,
      role,
    ])
  } catch (err: unknown) {
    const e = err as { message?: string }
    if (typeof e.message === "string" && e.message.includes("UNIQUE")) {
      return { body: { error: "An account with this email already exists" }, status: 409 }
    }
    throw err
  }
  const sessionId = nanoid()
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString()
  db.run("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)", [
    sessionId,
    userId,
    expiresAt,
  ])
  return { body: { user: { id: userId, email, role } }, status: 201, sessionId }
}

function checkLoginRateLimit(db: Database, email: string): { allowed: boolean; retryAfterMs?: number } {
  const windowStart = new Date(Date.now() - LOGIN_RATE_LIMIT_WINDOW_MS).toISOString()
  const attempts = db
    .query(
      "SELECT COUNT(*) as c FROM login_attempts WHERE email = ? AND timestamp > ? AND success = 0"
    )
    .get(email, windowStart) as { c: number }
  if (attempts.c >= LOGIN_MAX_ATTEMPTS) {
    // Find oldest attempt in window to calculate retry time
    const oldest = db
      .query(
        "SELECT timestamp FROM login_attempts WHERE email = ? AND timestamp > ? AND success = 0 ORDER BY timestamp ASC LIMIT 1"
      )
      .get(email, windowStart) as { timestamp: string } | undefined
    if (oldest) {
      const oldestTime = new Date(oldest.timestamp).getTime()
      const retryAfterMs = oldestTime + LOGIN_RATE_LIMIT_WINDOW_MS - Date.now()
      return { allowed: false, retryAfterMs: Math.max(0, retryAfterMs) }
    }
    return { allowed: false }
  }
  return { allowed: true }
}

function recordLoginAttempt(db: Database, email: string, success: boolean, ip?: string): void {
  db.run("INSERT INTO login_attempts (email, ip, success) VALUES (?, ?, ?)", [
    email,
    ip ?? null,
    success ? 1 : 0,
  ])
}

export async function login(
  db: Database,
  body: { email?: string; password?: string },
  clientIp?: string
): Promise<{ body: unknown; status: number; sessionId?: string }> {
  const email = body.email?.trim().toLowerCase()
  const password = body.password
  if (!email) return { body: { error: "email is required" }, status: 400 }
  if (!password) return { body: { error: "password is required" }, status: 400 }

  // Check rate limit before attempting login
  const rateLimit = checkLoginRateLimit(db, email)
  if (!rateLimit.allowed) {
    const retryAfterSec = Math.ceil((rateLimit.retryAfterMs ?? 0) / 1000)
    return {
      body: {
        error: "Too many login attempts",
        message: `Please try again in ${Math.ceil(retryAfterSec / 60)} minutes`,
      },
      status: 429,
    }
  }

  const user = db
    .query("SELECT id, email, password_hash, role, created_at FROM users WHERE email = ?")
    .get(email) as UserRow | undefined
  if (!user) {
    recordLoginAttempt(db, email, false, clientIp)
    return { body: { error: "Invalid email or password" }, status: 401 }
  }
  const valid = await Bun.password.verify(password, user.password_hash)
  if (!valid) {
    recordLoginAttempt(db, email, false, clientIp)
    return { body: { error: "Invalid email or password" }, status: 401 }
  }

  recordLoginAttempt(db, email, true, clientIp)
  const sessionId = nanoid()
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString()
  db.run("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)", [
    sessionId,
    user.id,
    expiresAt,
  ])
  const role = (user as UserRow).role ?? "member"
  return {
    body: { user: { id: user.id, email: user.email, role } },
    status: 200,
    sessionId,
  }
}

export async function logout(
  db: Database,
  req: Request
): Promise<{ body: unknown; status: number }> {
  const sessionId = getSessionIdFromRequest(req)
  if (sessionId) {
    db.run("DELETE FROM sessions WHERE id = ?", [sessionId])
  }
  return { body: { ok: true }, status: 200 }
}

export async function changePassword(
  db: Database,
  userId: string,
  body: { oldPassword?: string; newPassword?: string }
): Promise<{ body: unknown; status: number }> {
  const oldPassword = body.oldPassword
  const newPassword = body.newPassword

  if (!oldPassword) return { body: { error: "oldPassword is required" }, status: 400 }
  if (!newPassword || newPassword.length < 8) {
    return { body: { error: "newPassword must be at least 8 characters" }, status: 400 }
  }

  const user = db.query("SELECT password_hash FROM users WHERE id = ?").get(userId) as
    | { password_hash: string }
    | undefined

  if (!user) {
    return { body: { error: "User not found" }, status: 404 }
  }

  const valid = await Bun.password.verify(oldPassword, user.password_hash)
  if (!valid) {
    return { body: { error: "Incorrect old password" }, status: 401 }
  }

  const newHash = await Bun.password.hash(newPassword, {
    algorithm: "argon2id",
    memoryCost: ARGON2_MEMORY_COST,
    timeCost: ARGON2_TIME_COST,
  })

  const now = new Date().toISOString()
  db.run("UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?", [
    newHash,
    now,
    userId,
  ])

  return { body: { ok: true, sessionsInvalidated: true }, status: 200 }
}
