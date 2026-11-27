import { createHash } from "node:crypto";
import type pg from "pg";
import type { PaymentAccepted, PaymentRequest } from "@pcs/shared";
import { CITATION_COLUMNS, type CitationRow } from "../citations/repo.js";
import { withTransaction, type Pool, type PoolClient } from "../db/pool.js";
import { quoteFee } from "../fees.js";
import { HttpError } from "../http/errors.js";

/**
 * Exactly-once payment (F2). Three layers keep a citation from being paid twice:
 *   1. the Idempotency-Key: a retry of the same request returns the same payment;
 *   2. SELECT … FOR UPDATE on the citation: concurrent attempts for one citation take turns,
 *      and each re-checks the state the previous one left;
 *   3. the partial unique index payments_one_active_per_citation, should 1 and 2 ever be bypassed.
 * The charge itself happens later, in the worker, keyed by the payment id.
 */

/** A stable fingerprint of the request body; the same key with a different body is refused. */
export function requestHash(body: PaymentRequest): string {
  const canonical = JSON.stringify(body, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

/** Does the citation have a payment in flight, or one that succeeded and was not voided? */
export async function hasActivePayment(db: Pool | PoolClient, citationId: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM payments WHERE citation_id = $1
       AND state IN ('created', 'processing', 'succeeded') AND voided_at IS NULL`,
    [citationId],
  );
  return Boolean(rowCount);
}

/**
 * Lock a citation row for the rest of the transaction and check it can take a payment.
 * Online and staff payments both go through here, so they cannot both succeed (US3, T6).
 */
export async function lockPayableCitation(
  client: PoolClient,
  citationId: string,
): Promise<CitationRow> {
  const { rows } = await client.query<CitationRow>(
    `SELECT ${CITATION_COLUMNS} FROM citations c WHERE c.id = $1 FOR UPDATE`,
    [citationId],
  );
  const citation = rows[0];
  if (!citation) throw new HttpError(404, "not_found", "No such citation.");
  if (citation.status !== "open" || (await hasActivePayment(client, citationId))) {
    throw new HttpError(
      409,
      "citation_not_payable",
      citation.status === "voided"
        ? "This citation was voided. Nothing is owed."
        : "This citation is already paid or has a payment in progress.",
    );
  }
  return citation;
}

interface KeyedPayment {
  id: string;
  request_hash: string;
}

async function findByKey(db: Pool | PoolClient, key: string): Promise<KeyedPayment | undefined> {
  const { rows } = await db.query<KeyedPayment>(
    `SELECT id, request_hash FROM payments WHERE idempotency_key = $1`,
    [key],
  );
  return rows[0];
}

/** The stored answer for a key seen before: the same payment, or 422 for a different body. */
function replay(existing: KeyedPayment, hash: string): PaymentAccepted {
  if (existing.request_hash !== hash) {
    throw new HttpError(
      422,
      "idempotency_key_reused",
      "This payment key was already used for a different payment.",
    );
  }
  return { paymentId: existing.id, state: "processing" };
}

const isUniqueViolation = (err: unknown, constraint: string) =>
  (err as pg.DatabaseError)?.code === "23505" &&
  (err as pg.DatabaseError).constraint === constraint;

export interface CreatePaymentInput {
  idempotencyKey: string;
  body: PaymentRequest;
  userId: string | null;
  now: Date;
}

/**
 * Create (or replay) an online payment. Returns whether it is new: only a new payment is
 * queued for charging by the caller, after this transaction has committed.
 */
export async function createOnlinePayment(
  pool: Pool,
  input: CreatePaymentInput,
): Promise<{ accepted: PaymentAccepted; created: boolean }> {
  const hash = requestHash(input.body);

  // Fast path: a plain retry needs no lock.
  const seen = await findByKey(pool, input.idempotencyKey);
  if (seen) return { accepted: replay(seen, hash), created: false };

  try {
    return await withTransaction(pool, async (client) => {
      const citation = await client.query<{ id: string }>(
        `SELECT id FROM citations WHERE id = $1 FOR UPDATE`,
        [input.body.citationId],
      );
      if (!citation.rowCount) throw new HttpError(404, "not_found", "No such citation.");

      // Holding the lock: a concurrent request with this key may have committed meanwhile.
      const raced = await findByKey(client, input.idempotencyKey);
      if (raced) return { accepted: replay(raced, hash), created: false };

      const locked = await lockPayableCitation(client, input.body.citationId);
      const quote = quoteFee(locked.base_cents, locked.steps, locked.issued_at, input.now);
      if (input.body.amountCents !== quote.amountCents) {
        throw new HttpError(
          409,
          "amount_changed",
          "The amount due changed. Review the new total.",
          {
            amountCents: quote.amountCents,
          },
        );
      }

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO payments (citation_id, user_id, channel, state, amount_cents,
                               idempotency_key, request_hash, gateway_token, created_at, updated_at)
         VALUES ($1, $2, 'online', 'processing', $3, $4, $5, $6, $7, $7)
         RETURNING id`,
        [
          locked.id,
          input.userId,
          quote.amountCents,
          input.idempotencyKey,
          hash,
          input.body.token,
          input.now,
        ],
      );
      return { accepted: { paymentId: rows[0]!.id, state: "processing" as const }, created: true };
    });
  } catch (err) {
    // The same key raced in for a different citation (so a different lock): answer as a replay.
    if (isUniqueViolation(err, "payments_idempotency_key_key")) {
      const existing = await findByKey(pool, input.idempotencyKey);
      if (existing) return { accepted: replay(existing, hash), created: false };
    }
    if (isUniqueViolation(err, "payments_one_active_per_citation")) {
      throw new HttpError(409, "citation_not_payable", "This citation already has a payment.");
    }
    throw err;
  }
}
