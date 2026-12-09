import { Router } from "express";
import {
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKeySchema,
  paymentRequestSchema,
  type CheckoutCitation,
  type PaymentFailureReason,
  type PaymentState,
  type PaymentStatus,
} from "@pcs/shared";
import { findById, toSummary } from "../citations/repo.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { idParam } from "../http/params.js";
import { parseOr400 } from "../http/validate.js";
import { createOnlinePayment, hasActivePayment } from "./service.js";

interface StatusRow {
  id: string;
  citation_id: string;
  ticket_no: string;
  state: PaymentState;
  channel: "online" | "mail" | "walk_in";
  amount_cents: number;
  failure_reason: PaymentFailureReason | null;
  paid_at: Date | null;
}

export function paymentsRouter(deps: AppDeps) {
  const router = Router();
  const { pool } = deps;

  /** The checkout page's view of one citation: the fee now, and whether it can be paid. */
  router.get("/citations/:id", async (req, res) => {
    const id = idParam(req.params.id, "citation");
    const c = await findById(pool, id);
    if (!c) throw new HttpError(404, "not_found", "No such citation.");
    const payable = c.status === "open" && !(await hasActivePayment(pool, c.id));
    res.json({ citation: toSummary(c, deps.now()), payable } satisfies CheckoutCitation);
  });

  router.post("/payments", async (req, res) => {
    const key = idempotencyKeySchema.safeParse(req.get(IDEMPOTENCY_KEY_HEADER));
    if (!key.success) {
      throw new HttpError(
        400,
        "validation_failed",
        `Send a UUID in the ${IDEMPOTENCY_KEY_HEADER} header.`,
      );
    }
    const body = parseOr400(paymentRequestSchema, req.body, "Check the payment details.");
    const { accepted, created } = await createOnlinePayment(pool, {
      idempotencyKey: key.data,
      body,
      userId: req.session.user?.id ?? null,
      now: deps.now(),
    });
    if (created) {
      // After commit. If Redis is down the payment stays processing and the reconciler
      // queues it later (S2-11); the resident still gets a payment id to poll.
      await deps.charges.enqueue(accepted.paymentId).catch((err: unknown) => {
        req.log.error({ err, paymentId: accepted.paymentId }, "could not queue charge");
      });
    }
    res.status(202).json(accepted);
  });

  router.get("/payments/:id", async (req, res) => {
    const id = idParam(req.params.id, "payment");
    const { rows } = await pool.query<StatusRow>(
      `SELECT p.id, p.citation_id, c.ticket_no, p.state, p.channel, p.amount_cents,
              p.failure_reason, p.paid_at
       FROM payments p JOIN citations c ON c.id = p.citation_id WHERE p.id = $1`,
      [id],
    );
    const p = rows[0];
    if (!p) throw new HttpError(404, "not_found", "No such payment.");
    const base = { paymentId: p.id, citationId: p.citation_id };
    let status: PaymentStatus;
    if (p.state === "succeeded") {
      status = {
        ...base,
        state: "succeeded",
        receipt: {
          paymentId: p.id,
          citationId: p.citation_id,
          ticketNo: p.ticket_no,
          amountCents: p.amount_cents,
          channel: p.channel,
          paidAt: p.paid_at!.toISOString(),
        },
      };
    } else if (p.state === "failed") {
      status = { ...base, state: "failed", reason: p.failure_reason ?? "gateway_error" };
    } else {
      status = { ...base, state: p.state };
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(status);
  });

  return router;
}
