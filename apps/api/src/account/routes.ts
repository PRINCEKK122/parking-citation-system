import { Router } from "express";
import {
  classifyIdentifier,
  newSavedVehicleSchema,
  type MatchedIdentifier,
  type PaymentHistoryItem,
  type SavedVehicle,
} from "@pcs/shared";
import { sessionUser } from "../auth/session.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { idParam } from "../http/params.js";
import { parseOr400 } from "../http/validate.js";

interface SavedRow {
  id: string;
  nickname: string;
  kind: MatchedIdentifier["kind"];
  value: string;
  state: MatchedIdentifier["state"] | null;
}

const toSaved = (r: SavedRow): SavedVehicle => ({
  id: r.id,
  nickname: r.nickname,
  identifier: { kind: r.kind, value: r.value, ...(r.state ? { state: r.state } : {}) },
});

/** A resident's own saved vehicles and payment history. Every query is scoped to their id. */
export function accountRouter({ pool }: AppDeps) {
  const router = Router();

  router.get("/me/vehicles", async (req, res) => {
    const user = sessionUser(req);
    const { rows } = await pool.query<SavedRow>(
      `SELECT id, nickname, kind, value, state FROM saved_vehicles
       WHERE user_id = $1 ORDER BY created_at, id`,
      [user.id],
    );
    res.json(rows.map(toSaved));
  });

  router.post("/me/vehicles", async (req, res) => {
    const user = sessionUser(req);
    const body = parseOr400(newSavedVehicleSchema, req.body, "Check the vehicle details.");
    // Store the identifier the way lookup will read it, and refuse one lookup would reject.
    const id = classifyIdentifier(body.identifier.value, body.identifier.state);
    if (!id.ok || id.kind !== body.identifier.kind) {
      throw new HttpError(
        400,
        "validation_failed",
        "That plate, VIN or ticket number isn't valid.",
      );
    }
    const { rows } = await pool.query<SavedRow>(
      `INSERT INTO saved_vehicles (user_id, nickname, kind, value, state)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, kind, value, coalesce(state, ''))
         DO UPDATE SET nickname = EXCLUDED.nickname
       RETURNING id, nickname, kind, value, state`,
      [user.id, body.nickname, id.kind, id.value, id.kind === "plate" ? id.state : null],
    );
    res.status(201).json(toSaved(rows[0]!));
  });

  router.delete("/me/vehicles/:id", async (req, res) => {
    const user = sessionUser(req);
    const id = idParam(req.params.id, "saved vehicle");
    const { rowCount } = await pool.query(
      `DELETE FROM saved_vehicles WHERE id = $1 AND user_id = $2`,
      [id, user.id],
    );
    // Someone else's vehicle looks the same as one that does not exist.
    if (!rowCount) throw new HttpError(404, "not_found", "No such saved vehicle.");
    res.status(204).end();
  });

  router.get("/me/payments", async (req, res) => {
    const user = sessionUser(req);
    const { rows } = await pool.query<{
      id: string;
      ticket_no: string;
      amount_cents: number;
      state: PaymentHistoryItem["state"];
      created_at: Date;
    }>(
      `SELECT p.id, c.ticket_no, p.amount_cents, p.state, p.created_at
       FROM payments p JOIN citations c ON c.id = p.citation_id
       WHERE p.user_id = $1 ORDER BY p.created_at DESC, p.id`,
      [user.id],
    );
    res.json(
      rows.map((r): PaymentHistoryItem => ({
        paymentId: r.id,
        ticketNo: r.ticket_no,
        amountCents: r.amount_cents,
        state: r.state,
        createdAt: r.created_at.toISOString(),
      })),
    );
  });

  return router;
}
