import type { Database } from "bun:sqlite"

export type ProjectRole = "admin" | "developer" | "readonly"

export interface ProjectRoleRow {
  user_id: string
  project_id: string
  role: ProjectRole
  created_at: string
}

/**
 * Returns the user's role for a specific project.
 * Falls back to platform role if no project-specific role exists.
 */
export function getProjectRole(
  db: Database,
  userId: string,
  projectId: string
): ProjectRole | null {
  const projectRole = db
    .query("SELECT role FROM project_roles WHERE user_id = ? AND project_id = ?")
    .get(userId, projectId) as { role: ProjectRole } | undefined

  if (projectRole) {
    return projectRole.role
  }

  // Fall back to platform role
  const user = db.query("SELECT role FROM users WHERE id = ?").get(userId) as
    | { role: string }
    | undefined
  if (!user) return null

  // Platform admin → project admin, developer → developer, member → readonly
  if (user.role === "admin") return "admin"
  if (user.role === "developer") return "developer"
  return "readonly"
}

/**
 * Check if user can write (create/update/delete) flags/segments in a project.
 */
export function canWriteProject(db: Database, userId: string, projectId: string): boolean {
  const role = getProjectRole(db, userId, projectId)
  return role === "admin" || role === "developer"
}

/**
 * Check if user can read a project (all roles can read).
 */
export function canReadProject(db: Database, userId: string, projectId: string): boolean {
  const role = getProjectRole(db, userId, projectId)
  return role !== null
}

/**
 * Set a user's role for a project.
 */
export function setProjectRole(
  db: Database,
  userId: string,
  projectId: string,
  role: ProjectRole
): void {
  db.run(
    `INSERT INTO project_roles (user_id, project_id, role)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id, project_id) DO UPDATE SET role = excluded.role`,
    [userId, projectId, role]
  )
}

/**
 * Remove a user's role for a project (falls back to platform role).
 */
export function removeProjectRole(db: Database, userId: string, projectId: string): void {
  db.run("DELETE FROM project_roles WHERE user_id = ? AND project_id = ?", [userId, projectId])
}

/**
 * List all project-specific roles for a project.
 */
export function listProjectRoles(db: Database, projectId: string): ProjectRoleRow[] {
  return db
    .query("SELECT * FROM project_roles WHERE project_id = ?")
    .all(projectId) as ProjectRoleRow[]
}

/**
 * List all project-specific roles for a user.
 */
export function listUserProjectRoles(db: Database, userId: string): ProjectRoleRow[] {
  return db
    .query("SELECT * FROM project_roles WHERE user_id = ?")
    .all(userId) as ProjectRoleRow[]
}
