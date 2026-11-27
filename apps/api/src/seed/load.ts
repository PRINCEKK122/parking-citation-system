import { createHash } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { withTransaction, type Pool } from "../db/pool.js";
import type { SeedData } from "./generate.js";

/**
 * Replace every row with the generated data, in one transaction. Password hashes use a salt
 * derived from the seed, so two runs with the same seed produce byte-identical tables. That is
 * only acceptable because these are published demo passwords; real sign-ups get random salts.
 */
export async function loadSeed(pool: Pool, data: SeedData, seed: number) {
  const passwordHashes = await Promise.all(
    data.users.map((u) =>
      hash(u.password, {
        salt: createHash("sha256").update(`${seed}:${u.email}`).digest().subarray(0, 16),
      }),
    ),
  );

  await withTransaction(pool, async (db) => {
    await db.query(`TRUNCATE audit_log, webhook_events, payment_drafts, payments, saved_vehicles,
      citations, fee_late_steps, fee_rules, vehicles, users`);

    const col = <T, K extends keyof T>(rows: T[], key: K) => rows.map((r) => r[key]);

    await db.query(
      `INSERT INTO users (id, email, password_hash, role)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[])`,
      [col(data.users, "id"), col(data.users, "email"), passwordHashes, col(data.users, "role")],
    );

    await db.query(
      `INSERT INTO fee_rules (violation_code, description, base_cents)
       SELECT * FROM unnest($1::text[], $2::text[], $3::int[])`,
      [
        col(data.feeRules, "code"),
        col(data.feeRules, "description"),
        col(data.feeRules, "baseCents"),
      ],
    );
    const steps = data.feeRules.flatMap((f) => f.steps.map((s) => ({ code: f.code, ...s })));
    await db.query(
      `INSERT INTO fee_late_steps (violation_code, after_days, add_cents)
       SELECT * FROM unnest($1::text[], $2::int[], $3::int[])`,
      [col(steps, "code"), col(steps, "afterDays"), col(steps, "addCents")],
    );

    const v = data.vehicles;
    await db.query(
      `INSERT INTO vehicles (id, plate_norm, plate_state, vin, make)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::char(2)[], $4::text[], $5::text[])`,
      [col(v, "id"), col(v, "plateNorm"), col(v, "plateState"), col(v, "vin"), col(v, "make")],
    );

    const c = data.citations;
    await db.query(
      `INSERT INTO citations (id, ticket_no, vehicle_id, violation_code, issued_at, location, base_cents, status)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::text[], $5::timestamptz[],
                            $6::text[], $7::int[], $8::text[])`,
      [
        col(c, "id"),
        col(c, "ticketNo"),
        col(c, "vehicleId"),
        col(c, "violationCode"),
        col(c, "issuedAt"),
        col(c, "location"),
        col(c, "baseCents"),
        col(c, "status"),
      ],
    );

    const p = data.payments;
    await db.query(
      `INSERT INTO payments (id, citation_id, user_id, channel, state, amount_cents, idempotency_key,
                             request_hash, failure_reason, reference, created_at, updated_at, paid_at)
       SELECT id, citation_id, user_id, channel, state, amount_cents, idempotency_key, request_hash,
              failure_reason, reference, created_at, coalesce(paid_at, created_at), paid_at
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::int[], $7::uuid[],
                   $8::text[], $9::text[], $10::text[], $11::timestamptz[], $12::timestamptz[])
         AS t(id, citation_id, user_id, channel, state, amount_cents, idempotency_key, request_hash,
              failure_reason, reference, created_at, paid_at)`,
      [
        col(p, "id"),
        col(p, "citationId"),
        col(p, "userId"),
        col(p, "channel"),
        col(p, "state"),
        col(p, "amountCents"),
        col(p, "idempotencyKey"),
        col(p, "requestHash"),
        col(p, "failureReason"),
        col(p, "reference"),
        col(p, "createdAt"),
        col(p, "paidAt"),
      ],
    );

    const s = data.savedVehicles;
    await db.query(
      `INSERT INTO saved_vehicles (id, user_id, nickname, kind, value, state)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::char(2)[])`,
      [
        col(s, "id"),
        col(s, "userId"),
        col(s, "nickname"),
        col(s, "kind"),
        col(s, "value"),
        col(s, "state"),
      ],
    );
  });
}
