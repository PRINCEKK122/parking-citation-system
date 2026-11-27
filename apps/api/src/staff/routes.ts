import { Router } from "express";
import {
  normalizeInput,
  staffPaymentRequestSchema,
  voidPaymentRequestSchema,
  type MatchedIdentifier,
  type StaffCitation,
  type StaffPaymentRecord,
  type StaffPaymentResponse,
  type VoidPaymentResponse,
} from "@pcs/shared";
import { audit } from "../audit.js";
import { sessionUser } from "../auth/session.js";
import { findByTicket } from "../citations/repo.js";
import { withTransaction } from "../db/pool.js";
import type { AppDeps } from "../deps.js";
import { quoteFee } from "../fees.js";
import { HttpError } from "../http/errors.js";
import { idParam } from "../http/params.js";
import { parseOr400 } from "../http/validate.js";
import { lockPayableCitation } from "../payments/service.js";

/**
 * Staff console (F3, US3): find a citation, record a mailed check or walk-in payment, and void
 * a payment. Recording goes through the same locked path as online payments, and every action,
 * including a refused one, writes an audit row in the same transaction.
 */
export function staffRouter(deps: AppDeps) {
  const router = Router();
  const { pool } = deps;

  router.get("/staff/citations", async (req, res) => {
    const ticketNo = normalizeInput(String(req.query.ticketNo ?? ""));
    const c = ticketNo ? await findByTicket(pool, ticketNo) : null;
    if (!c) throw new HttpError(404, "not_found", `No citation ${ticketNo || "with that number"}.`);

    const [vehicle, payments] = await Promise.all([
      pool.query<{ plate_norm: string | null; plate_state: string | null; vin: string | null }>(
        `SELECT plate_norm, plate_state, vin FROM vehicles WHERE id = $1`,
        [c.vehicle_id],
      ),
      pool.query<{
        id: string;
        channel: StaffPaymentRecord["channel"];
        state: StaffPaymentRecord["state"];
        amount_cents: number;
        created_at: Date;
        reference: string | null;
        voided_at: Date | null;
      }>(
        `SELECT id, channel, state, amount_cents, created_at, reference, voided_at
         FROM payments WHERE citation_id = $1 ORDER BY created_at, id`,
        [c.id],
      ),
    ]);
    const v = vehicle.rows[0]!;
    const identifier: MatchedIdentifier = v.plate_norm
      ? { kind: "plate", value: v.plate_norm, state: v.plate_state as MatchedIdentifier["state"] }
      : { kind: "vin", value: v.vin! };

    const body: StaffCitation = {
      id: c.id,
      ticketNo: c.ticket_no,
      status: c.status,
      issuedAt: c.issued_at.toISOString(),
      amountCents: quoteFee(c.base_cents, c.steps, c.issued_at, deps.now()).amountCents,
      vehicle: identifier,
      payments: payments.rows.map((p) => ({
        paymentId: p.id,
        channel: p.channel,
        state: p.state,
        amountCents: p.amount_cents,
        createdAt: p.created_at.toISOString(),
        ...(p.reference ? { reference: p.reference } : {}),
        ...(p.voided_at ? { voidedAt: p.voided_at.toISOString() } : {}),
      })),
    };
    res.json(body);
  });

  router.post("/staff/payments", async (req, res) => {
    const clerk = sessionUser(req);
    const body = parseOr400(staffPaymentRequestSchema, req.body, "Check the payment details.");
    const now = deps.now();

    const outcome = await withTransaction(pool, async (client) => {
      let citation;
      try {
        citation = await lockPayableCitation(client, body.citationId);
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) {
          // Keep the refusal on record: commit the audit row, then report the 409.
          await audit(client, {
            actorUserId: clerk.id,
            action: "record_payment",
            outcome: "rejected_not_payable",
            citationId: body.citationId,
            details: { channel: body.channel, reference: body.reference },
          });
          return { rejected: err };
        }
        throw err;
      }
      const amount = quoteFee(citation.base_cents, citation.steps, citation.issued_at, now);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO payments (citation_id, channel, state, amount_cents, reference, recorded_by,
                               created_at, updated_at, paid_at)
         VALUES ($1, $2, 'succeeded', $3, $4, $5, $6, $6, $6) RETURNING id`,
        [citation.id, body.channel, amount.amountCents, body.reference, clerk.id, now],
      );
      const paymentId = rows[0]!.id;
      await client.query(`UPDATE citations SET status = 'paid', updated_at = $2 WHERE id = $1`, [
        citation.id,
        now,
      ]);
      await audit(client, {
        actorUserId: clerk.id,
        action: "record_payment",
        outcome: "recorded",
        citationId: citation.id,
        paymentId,
        details: { channel: body.channel, reference: body.reference, amountCents: amount.amountCents },
      });
      return { paymentId };
    });

    if ("rejected" in outcome) {
      throw new HttpError(
        409,
        "citation_not_payable",
        "This citation is already paid or has a payment in progress. No payment was recorded.",
      );
    }
    res.status(201).json({ paymentId: outcome.paymentId, state: "succeeded" } satisfies StaffPaymentResponse);
  }); // prettier-ignore

  router.post("/staff/payments/:id/void", async (req, res) => {
    const clerk = sessionUser(req);
    const paymentId = idParam(req.params.id, "payment");
    const body = parseOr400(voidPaymentRequestSchema, req.body, "Give a reason for the void.");
    const now = deps.now();

    const found = await pool.query<{ citation_id: string }>(
      `SELECT citation_id FROM payments WHERE id = $1`,
      [paymentId],
    );
    const citationId = found.rows[0]?.citation_id;
    if (!citationId) throw new HttpError(404, "not_found", "No such payment.");

    const voided = await withTransaction(pool, async (client) => {
      // Lock the citation first, as the payment path does, so the two cannot deadlock.
      await client.query(`SELECT id FROM citations WHERE id = $1 FOR UPDATE`, [citationId]);
      const { rows } = await client.query<{ state: string; voided_at: Date | null }>(
        `SELECT state, voided_at FROM payments WHERE id = $1 FOR UPDATE`,
        [paymentId],
      );
      const p = rows[0]!;
      if (p.state !== "succeeded" || p.voided_at) {
        await audit(client, {
          actorUserId: clerk.id,
          action: "void_payment",
          outcome: "rejected_not_voidable",
          citationId,
          paymentId,
          details: { reason: body.reason, state: p.state },
        });
        return false;
      }
      await client.query(
        `UPDATE payments SET voided_at = $2, voided_by = $3, void_reason = $4, updated_at = $2
         WHERE id = $1`,
        [paymentId, now, clerk.id, body.reason],
      );
      await client.query(`UPDATE citations SET status = 'open', updated_at = $2 WHERE id = $1`, [
        citationId,
        now,
      ]);
      await audit(client, {
        actorUserId: clerk.id,
        action: "void_payment",
        outcome: "voided",
        citationId,
        paymentId,
        details: { reason: body.reason },
      });
      return true;
    });

    if (!voided) {
      throw new HttpError(
        409,
        "payment_not_voidable",
        "Only a successful payment that is not already voided can be voided.",
      );
    }
    res.json({ paymentId, citationStatus: "open" } satisfies VoidPaymentResponse);
  });

  return router;
}
