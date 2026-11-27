import type pg from "pg";
import type { Charge, PaymentFailureReason } from "@pcs/shared";

/** The final outcome of a charge, from the worker, a webhook, or the reconciler. */
export type Settlement =
  | { state: "succeeded"; chargeId: string }
  | { state: "failed"; reason: PaymentFailureReason; chargeId?: string | null };

/** What a gateway charge means for the payment, or null while it is still pending. */
export function settlementFor(charge: Charge): Settlement | null {
  if (charge.status === "succeeded") return { state: "succeeded", chargeId: charge.id };
  if (charge.status === "failed") {
    return { state: "failed", reason: "card_declined", chargeId: charge.id };
  }
  return null;
}

export type SettleResult = "applied" | "already_terminal" | "not_found";

/**
 * The one conditional transition: processing → succeeded or failed. Every path that learns a
 * charge's outcome (worker, webhook, reconciler) calls this, and only the first one changes
 * anything: `succeeded` and `failed` are terminal, so a late, duplicate or out-of-order report
 * is a no-op. On success the citation is marked paid in the same transaction.
 */
export async function settlePayment(
  pool: pg.Pool,
  paymentId: string,
  outcome: Settlement,
  now: Date = new Date(),
): Promise<SettleResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ citation_id: string }>(
      outcome.state === "succeeded"
        ? `UPDATE payments SET state = 'succeeded', paid_at = $2, updated_at = $2,
                  gateway_charge_id = $3
           WHERE id = $1 AND state = 'processing' RETURNING citation_id`
        : `UPDATE payments SET state = 'failed', failure_reason = $4, updated_at = $2,
                  gateway_charge_id = coalesce($3, gateway_charge_id)
           WHERE id = $1 AND state = 'processing' RETURNING citation_id`,
      outcome.state === "succeeded"
        ? [paymentId, now, outcome.chargeId]
        : [paymentId, now, outcome.chargeId ?? null, outcome.reason],
    );
    const row = rows[0];
    if (row && outcome.state === "succeeded") {
      await client.query(
        `UPDATE citations SET status = 'paid', updated_at = $2 WHERE id = $1 AND status = 'open'`,
        [row.citation_id, now],
      );
    }
    await client.query("COMMIT");
    if (row) return "applied";
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const exists = await pool.query(`SELECT 1 FROM payments WHERE id = $1`, [paymentId]);
  return exists.rowCount ? "already_terminal" : "not_found";
}
