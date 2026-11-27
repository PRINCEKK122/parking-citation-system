import type pg from "pg";
import { RetryableGatewayError, type GatewayClient } from "./gatewayClient.js";
import { settlePayment, settlementFor } from "./transitions.js";

export interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface ChargeDeps {
  pool: pg.Pool;
  gateway: GatewayClient;
  log: Log;
  now?: () => Date;
}

export type ChargeJobResult =
  | "skipped_terminal"
  | "skipped_missing"
  | "succeeded"
  | "failed"
  | "pending"
  | "left_for_reconciler";

/**
 * Charge one payment (F4). Safe to run any number of times for the same payment:
 *   - a payment that is no longer processing is skipped (another path already settled it);
 *   - the gateway is called with the payment id as the idempotency key, so a retry after a
 *     timeout or a crash returns the charge already made instead of charging again;
 *   - the result is applied with the conditional transition (processing → terminal only).
 *
 * Timeouts, network errors and 5xx throw RetryableGatewayError so the queue retries with
 * backoff. On the last attempt the processor asks the gateway whether a charge exists before
 * giving up, so a charge that went through is never recorded as failed.
 */
export async function processCharge(
  deps: ChargeDeps,
  paymentId: string,
  { finalAttempt }: { finalAttempt: boolean },
): Promise<ChargeJobResult> {
  const now = () => deps.now?.() ?? new Date();
  const { rows } = await deps.pool.query<{
    state: string;
    amount_cents: number;
    gateway_token: string | null;
  }>(`SELECT state, amount_cents, gateway_token FROM payments WHERE id = $1`, [paymentId]);
  const p = rows[0];
  if (!p) return "skipped_missing";
  if (p.state !== "processing") return "skipped_terminal";
  if (!p.gateway_token) {
    await settlePayment(deps.pool, paymentId, { state: "failed", reason: "gateway_error" }, now());
    return "failed";
  }

  let result;
  try {
    result = await deps.gateway.charge(paymentId, p.gateway_token, p.amount_cents);
  } catch (err) {
    if (!(err instanceof RetryableGatewayError) || !finalAttempt) throw err;
    return giveUp(deps, paymentId, err, now());
  }

  if (result.kind === "refused") {
    deps.log.warn({ paymentId, error: result.error }, "gateway refused the charge");
    await settlePayment(deps.pool, paymentId, { state: "failed", reason: "gateway_error" }, now());
    return "failed";
  }
  const settlement = settlementFor(result.charge);
  if (!settlement) return "pending"; // the webhook (or the reconciler) settles it later
  await settlePayment(deps.pool, paymentId, settlement, now());
  return settlement.state;
}

/** Out of retries: settle from the gateway's ledger if it can answer, else leave it. */
async function giveUp(
  deps: ChargeDeps,
  paymentId: string,
  cause: Error,
  now: Date,
): Promise<ChargeJobResult> {
  try {
    const charge = await deps.gateway.findCharge(paymentId);
    if (!charge) {
      await settlePayment(deps.pool, paymentId, { state: "failed", reason: "gateway_error" }, now);
      deps.log.warn({ paymentId, err: cause.message }, "charge failed after all retries");
      return "failed";
    }
    const settlement = settlementFor(charge);
    if (!settlement) return "pending";
    await settlePayment(deps.pool, paymentId, settlement, now);
    return settlement.state;
  } catch (err) {
    deps.log.error(
      { paymentId, err: (err as Error).message },
      "gateway unreachable after all retries; the reconciler will settle this payment",
    );
    return "left_for_reconciler";
  }
}
