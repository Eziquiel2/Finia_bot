import { auditLogs, type FiniaDb } from "@finia/database";

export type DbOrTx = Pick<FiniaDb, "select" | "insert" | "update" | "delete" | "query">;

export interface AuditLogInput {
  entityType: string;
  entityId: string;
  action: string;
  actorId: string;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
}

export async function recordAuditLog(db: DbOrTx, input: AuditLogInput): Promise<void> {
  await db.insert(auditLogs).values({
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    actorId: input.actorId,
    beforeState: input.beforeState ?? null,
    afterState: input.afterState ?? null
  });
}
