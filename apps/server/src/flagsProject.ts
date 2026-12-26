import type { Database } from "bun:sqlite"

import type { CreateFlagInput, UpdateFlagInput } from "@openflagsdev/types"
import { nanoid } from "nanoid"

import { recordAudit } from "./auditLog.js"
import { rowToFlag, type FlagRow, type UserRow } from "./db.js"
import { canWriteProject } from "./projectRoles.js"
import { getProjectById, getProjectBySlug } from "./projects.js"

/**
 * Flags are a simple on/off toggle: there is no traffic slider.
 * When on, a flag with no targeted users or segments serves everyone (100%);
 * a flag with targeted users or segments serves only them (0%).
 * The stored rollout is derived here so SDK evaluation stays unchanged.
 */
export function derivedRollout(users: string[], segments: string[] | null | undefined): number {
  return users.length > 0 || (segments?.length ?? 0) > 0 ? 0 : 100
}

export async function handleFlagsList(
  db: Database,
  projectIdOrSlug: string
): Promise<{ body: unknown; status: number }> {
  const project =
    (await getProjectById(db, projectIdOrSlug)) ?? (await getProjectBySlug(db, projectIdOrSlug))
  if (!project) return { body: { error: "Project not found" }, status: 404 }
  const projectId = project.id

  const rows = db.query("SELECT * FROM flags WHERE project_id = ?").all(projectId) as FlagRow[]

  // We compute the "effective" users array for each flag.
  // It's the union of the flag's explicit users and the users in its assigned segments.
  const flags = rows.map((row) => {
    const flag = rowToFlag(row)
    let effectiveUsers = new Set<string>(flag.users ?? [])

    if (flag.segments && flag.segments.length > 0) {
      const placeholders = flag.segments.map(() => "?").join(",")
      const segmentRows = db
        .query(`SELECT users FROM segments WHERE id IN (${placeholders})`)
        .all(...flag.segments) as { users: string | null }[]

      for (const sRow of segmentRows) {
        if (sRow.users) {
          const sUsers = JSON.parse(sRow.users) as string[]
          for (const u of sUsers) effectiveUsers.add(u)
        }
      }
    }

    flag.users = Array.from(effectiveUsers)
    return flag
  })

  return { body: flags, status: 200 }
}

export async function handleFlagsCreate(
  db: Database,
  projectIdOrSlug: string,
  user: UserRow,
  body: CreateFlagInput
): Promise<{ body: unknown; status: number }> {
  const project =
    (await getProjectById(db, projectIdOrSlug)) ?? (await getProjectBySlug(db, projectIdOrSlug))
  if (!project) return { body: { error: "Project not found" }, status: 404 }
  const projectId = project.id
  if (!canWriteProject(db, user.id, projectId)) {
    return { body: { error: "Forbidden" }, status: 403 }
  }
  if (!body.key?.trim()) return { body: { error: "key is required" }, status: 400 }

  const id = nanoid()
  const enabled = body.enabled ?? false
  const rolloutPercentage = derivedRollout(body.users ?? [], body.segments)
  const usersJson = JSON.stringify(body.users ?? [])
  const segmentsJson =
    body.segments && body.segments.length > 0 ? JSON.stringify(body.segments) : null

  try {
    db.run(
      "INSERT INTO flags (id, project_id, key, enabled, rollout_percentage, users, segments) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, projectId, body.key.trim(), enabled ? 1 : 0, rolloutPercentage, usersJson, segmentsJson]
    )
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string }
    const isUnique =
      // @ts-ignore
      e.code === "SQLITE_CONSTRAINT_UNIQUE" ||
      (typeof e.message === "string" &&
        (e.message.includes("UNIQUE") || e.message.includes("constraint failed")))
    if (isUnique) {
      return { body: { error: "Flag with this key already exists" }, status: 409 }
    }
    throw err
  }

  const row = db.query("SELECT * FROM flags WHERE id = ?").get(id) as FlagRow
  const flag = rowToFlag(row)

  recordAudit(db, {
    actorId: user.id,
    actorEmail: user.email,
    action: "create",
    entityType: "flag",
    entityId: id,
    projectId,
    afterState: flag,
  })

  return { body: flag, status: 201 }
}

export async function handleFlagUpdate(
  db: Database,
  projectIdOrSlug: string,
  flagId: string,
  user: UserRow,
  body: UpdateFlagInput
): Promise<{ body: unknown; status: number }> {
  const project =
    (await getProjectById(db, projectIdOrSlug)) ?? (await getProjectBySlug(db, projectIdOrSlug))
  if (!project) return { body: { error: "Project not found" }, status: 404 }
  const projectId = project.id
  if (!canWriteProject(db, user.id, projectId)) {
    return { body: { error: "Forbidden" }, status: 403 }
  }

  const row = db
    .query("SELECT * FROM flags WHERE id = ? AND project_id = ?")
    .get(flagId, projectId) as FlagRow | null
  if (!row) return { body: { error: "Flag not found" }, status: 404 }

  const beforeState = rowToFlag(row)

  const enabled = body.enabled !== undefined ? body.enabled : row.enabled === 1
  const users =
    body.users !== undefined ? body.users : row.users ? (JSON.parse(row.users) as string[]) : []
  const usersJson = JSON.stringify(users)

  let segmentsJson: string | null = row.segments
  if (body.segments !== undefined) {
    segmentsJson = body.segments.length > 0 ? JSON.stringify(body.segments) : null
  }
  const rolloutPercentage = derivedRollout(
    users,
    segmentsJson ? (JSON.parse(segmentsJson) as string[]) : null
  )

  db.run(
    "UPDATE flags SET enabled = ?, rollout_percentage = ?, users = ?, segments = ? WHERE id = ?",
    [enabled ? 1 : 0, rolloutPercentage, usersJson, segmentsJson, flagId]
  )

  const updated = db.query("SELECT * FROM flags WHERE id = ?").get(flagId) as FlagRow
  const afterState = rowToFlag(updated)

  recordAudit(db, {
    actorId: user.id,
    actorEmail: user.email,
    action: "update",
    entityType: "flag",
    entityId: flagId,
    projectId,
    beforeState,
    afterState,
  })

  return { body: afterState, status: 200 }
}

export async function handleFlagDelete(
  db: Database,
  projectIdOrSlug: string,
  flagId: string,
  user: UserRow
): Promise<{ body: unknown; status: number }> {
  const project =
    (await getProjectById(db, projectIdOrSlug)) ?? (await getProjectBySlug(db, projectIdOrSlug))
  if (!project) return { body: { error: "Project not found" }, status: 404 }
  const projectId = project.id
  if (!canWriteProject(db, user.id, projectId)) {
    return { body: { error: "Forbidden" }, status: 403 }
  }

  const row = db
    .query("SELECT * FROM flags WHERE id = ? AND project_id = ?")
    .get(flagId, projectId) as FlagRow | null
  if (!row) return { body: { error: "Flag not found" }, status: 404 }

  const beforeState = rowToFlag(row)

  db.run("DELETE FROM flags WHERE id = ?", [flagId])

  recordAudit(db, {
    actorId: user.id,
    actorEmail: user.email,
    action: "delete",
    entityType: "flag",
    entityId: flagId,
    projectId,
    beforeState,
  })

  return { body: { ok: true }, status: 200 }
}
