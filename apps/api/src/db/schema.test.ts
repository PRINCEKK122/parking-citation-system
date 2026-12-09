import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, hasDatabase, type TestDatabase } from "../test/db.js";
import { migrate } from "./migrate.js";

describe.skipIf(!hasDatabase)("database schema", () => {
  let db: TestDatabase;
  let citationId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { rows } = await db.pool.query<{ id: string }>(`
      WITH v AS (INSERT INTO vehicles (plate_norm, plate_state) VALUES ('ABC1234', 'MO') RETURNING id),
           f AS (INSERT INTO fee_rules VALUES ('P01', 'Expired meter', 3000) RETURNING violation_code)
      INSERT INTO citations (ticket_no, vehicle_id, violation_code, issued_at, base_cents)
      SELECT 'T00000001', v.id, f.violation_code, now(), 3000 FROM v, f
      RETURNING id`);
    citationId = rows[0]!.id;
  });
  afterAll(() => db?.drop());

  const insertStaffPayment = (reference: string) =>
    db.pool.query(
      `INSERT INTO payments (citation_id, channel, state, amount_cents, reference, paid_at)
       VALUES ($1, 'mail', 'succeeded', 3000, $2, now()) RETURNING id`,
      [citationId, reference],
    );

  it("rejects a second succeeded payment for one citation", async () => {
    await insertStaffPayment("CHK-1");
    await expect(insertStaffPayment("CHK-2")).rejects.toMatchObject({
      code: "23505",
      constraint: "payments_one_active_per_citation",
    });
  });

  it("allows a new payment once the earlier one is voided", async () => {
    await db.pool.query(
      `UPDATE payments SET voided_at = now(), void_reason = 'test' WHERE citation_id = $1`,
      [citationId],
    );
    await expect(insertStaffPayment("CHK-3")).resolves.toBeDefined();
  });

  it("rejects an online payment without an idempotency key", async () => {
    await expect(
      db.pool.query(
        `INSERT INTO payments (citation_id, channel, state, amount_cents, failure_reason)
         VALUES ($1, 'online', 'failed', 3000, 'card_declined')`,
        [citationId],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "payments_online_keyed" });
  });

  it("migrates all the way down and back up", async () => {
    await migrate(db.url, "down", Infinity);
    const gone = await db.pool.query(`SELECT to_regclass('public.payments') AS t`);
    expect(gone.rows[0].t).toBeNull();
    await migrate(db.url, "up");
    const back = await db.pool.query(`SELECT to_regclass('public.payments') AS t`);
    expect(back.rows[0].t).toBe("payments");
  });
});
