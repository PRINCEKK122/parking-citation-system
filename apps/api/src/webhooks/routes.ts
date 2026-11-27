import { Router } from "express";
import { WEBHOOK_SIGNATURE_HEADER, idSchema, webhookEventSchema } from "@pcs/shared";
import { verifyWebhook } from "@pcs/shared/webhook-signature";
import { settlePayment, settlementFor } from "@pcs/payments";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";

declare module "http" {
  interface IncomingMessage {
    /** The exact bytes of a webhook body, kept for signature checks. */
    rawBody?: string;
  }
}

/**
 * POST /api/webhooks/gateway (F4, T9). The gateway reports charge outcomes here. Each event is:
 *   1. verified: HMAC-SHA256 over "<timestamp>.<raw body>", timestamp within 5 minutes,
 *      or 401 and nothing changes;
 *   2. deduplicated by event id: a replay or duplicate delivery is acknowledged and ignored;
 *   3. applied with the same conditional transition as the worker, so a late or out-of-order
 *      event cannot move a settled payment.
 */
export function webhooksRouter(deps: AppDeps) {
  const router = Router();
  const { pool } = deps;

  router.post("/webhooks/gateway", async (req, res) => {
    const raw = req.rawBody ?? "";
    const check = verifyWebhook(
      deps.config.WEBHOOK_HMAC_SECRET,
      raw,
      req.get(WEBHOOK_SIGNATURE_HEADER),
      // Freshness is about real time, not the business clock tests may move.
    );
    if (!check.ok) {
      req.log.warn({ reason: check.reason }, "webhook signature rejected");
      throw new HttpError(401, "unauthorized", "Invalid webhook signature.");
    }

    const parsed = webhookEventSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "validation_failed", "Unrecognized event.", parsed.error.issues);
    }
    const event = parsed.data;

    const seen = await pool.query(`SELECT 1 FROM webhook_events WHERE event_id = $1`, [event.id]);
    if (seen.rowCount) {
      res.json({ received: true, duplicate: true });
      return;
    }

    // The gateway's idempotency key is our payment id.
    const key = idSchema.safeParse(event.data.idempotencyKey);
    const payment = key.success
      ? (await pool.query<{ id: string }>(`SELECT id FROM payments WHERE id = $1`, [key.data]))
          .rows[0]
      : undefined;

    let result = "ignored";
    const settlement = settlementFor(event.data);
    if (payment && settlement && event.type !== "charge.pending") {
      result = await settlePayment(pool, payment.id, settlement, deps.now());
    }

    // Record after applying: if this insert fails, the retried delivery re-applies a no-op.
    await pool.query(
      `INSERT INTO webhook_events (event_id, type, payment_id, payload) VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.type, payment?.id ?? null, JSON.stringify(event)],
    );
    req.log.info(
      { eventId: event.id, type: event.type, paymentId: payment?.id, result },
      "webhook",
    );
    res.json({ received: true });
  });

  return router;
}
