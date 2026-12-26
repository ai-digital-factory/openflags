import type { Database } from "bun:sqlite"
import { nanoid } from "nanoid"

export type AuditAction = "create" | "update" | "delete"
export type AuditEntityType = "flag" | "segment" | "project" | "user" | "project_role"

export interface AuditEntry {
  actorId: string | null
  actorEmail: string | null
  action: AuditAction
  entityType: AuditEntityType
  entityId: string
  projectId?: string | null
  beforeState?: unknown
  afterState?: unknown
}

export function recordAudit(db: Database, entry: AuditEntry): void {
  const id = nanoid()
  db.run(
    `INSERT INTO audit_log (id, actor_id, actor_email, action, entity_type, entity_id, project_id, before_state, after_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      entry.actorId,
      entry.actorEmail,
      entry.action,
      entry.entityType,
      entry.entityId,
      entry.projectId ?? null,
      entry.beforeState !== undefined ? JSON.stringify(entry.beforeState) : null,
      entry.afterState !== undefined ? JSON.stringify(entry.afterState) : null,
    ]
  )
}

export interface AuditLogRow {
  id: string
  timestamp: string
  actor_id: string | null
  actor_email: string | null
  action: string
  entity_type: string
  entity_id: string
  project_id: string | null
  before_state: string | null
  after_state: string | null
}

export function getAuditLog(
  db: Database,
  options: { projectId?: string; limit?: number; offset?: number } = {}
): AuditLogRow[] {
  const { projectId, limit = 100, offset = 0 } = options
  if (projectId) {
    return db
      .query(
        `SELECT * FROM audit_log WHERE project_id = ? ORDER BY timestamp DESC LIMIT ? OFFSET ?`
      )
      .all(projectId, limit, offset) as AuditLogRow[]
  }
  return db
    .query(`SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as AuditLogRow[]
}
