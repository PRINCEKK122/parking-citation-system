import type { Pool, PoolClient } from "./db/pool.js";

export interface AuditEntry {
  actorUserId: string;
  action: string;
  outcome: string;
  citationId?: string | null;
  paymentId?: string | null;
  details?: Record<string, unknown>;
}

/**
 * Record a staff action and its outcome (F3). Pass the transaction's client so the audit row
 * commits or rolls back with the action itself; a rejected attempt is recorded too.
 */
export async function audit(db: Pool | PoolClient, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (actor_user_id, action, outcome, citation_id, payment_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      e.actorUserId,
      e.action,
      e.outcome,
      e.citationId ?? null,
      e.paymentId ?? null,
      e.details ? JSON.stringify(e.details) : null,
    ],
  );
}
