import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";
import { testClient, type TestClient } from "../test/client.js";
import { CITATION, PAYER } from "../test/fixtures.js";
import { eventually, startPipeline, type Pipeline } from "../test/pipeline.js";

const CARDS = {
  succeeds: "4242424242424242",
  declined: "4000000000000002",
  gatewayError: "4000000000000119",
};

describe.skipIf(!hasDatabase)("charge worker", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let pipe: Pipeline;
  let guest: TestClient;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 400, env: { CHARGE_RETRY_DELAY_MS: "20" } });
    app = createApp(deps);
    pipe = await startPipeline(deps);
    pipe.startWorker();
    guest = await testClient(app);
  });
  afterAll(async () => {
    await pipe?.stop();
    await deps?.close();
  });

  async function pay(citationId: string, card = CARDS.succeeds, key = randomUUID()) {
    const view = await guest.get(`/api/citations/${citationId}`);
    const token = await pipe.tokenize(card);
    const res = await guest
      .post("/api/payments", {
        citationId,
        amountCents: view.body.citation.amountCents,
        payer: PAYER,
        token,
      })
      .set("Idempotency-Key", key);
    expect(res.status).toBe(202);
    return res.body.paymentId as string;
  }
  const stateOf = async (paymentId: string) =>
    (await deps.pool.query(`SELECT * FROM payments WHERE id = $1`, [paymentId])).rows[0];
  const settled = (paymentId: string) =>
    eventually(async () => ["succeeded", "failed"].includes((await stateOf(paymentId)).state));

  it("charges a payment and marks the citation paid", async () => {
    const id = await pay(CITATION.abc);
    await settled(id);
    const p = await stateOf(id);
    expect(p).toMatchObject({ state: "succeeded" });
    expect(p.gateway_charge_id).toMatch(/^ch_/);
    const status = await guest.get(`/api/payments/${id}`);
    expect(status.body.receipt).toMatchObject({ ticketNo: "T00012345", amountCents: 5500 });
    const c = await deps.pool.query(`SELECT status FROM citations WHERE id = $1`, [CITATION.abc]);
    expect(c.rows[0].status).toBe("paid");
  });

  it("records a declined card as failed, leaving the citation open", async () => {
    const id = await pay(CITATION.abc2, CARDS.declined);
    await settled(id);
    expect(await stateOf(id)).toMatchObject({ state: "failed", failure_reason: "card_declined" });
    const view = await guest.get(`/api/citations/${CITATION.abc2}`);
    expect(view.body.payable).toBe(true);
  });

  it("retries a processor error five times, then fails with gateway_error", async () => {
    const id = await pay(CITATION.vin, CARDS.gatewayError);
    await settled(id);
    expect(await stateOf(id)).toMatchObject({ state: "failed", failure_reason: "gateway_error" });
    expect((await pipe.ledger()).some((c) => c.idempotencyKey === id)).toBe(false);
  });

  // T5, end to end: ten concurrent same-key requests make one payment and one charge.
  it("T5: one charge in the gateway ledger for 10 concurrent same-key requests", async () => {
    const key = randomUUID();
    const view = await guest.get(`/api/citations/${CITATION.race}`);
    const token = await pipe.tokenize();
    const body = { citationId: CITATION.race, amountCents: view.body.citation.amountCents, payer: PAYER, token };
    const all = await Promise.all(
      Array.from({ length: 10 }, () => guest.post("/api/payments", body).set("Idempotency-Key", key)),
    );
    const id = all[0]!.body.paymentId;
    expect(new Set(all.map((r) => r.body.paymentId))).toEqual(new Set([id]));
    await settled(id);
    expect((await pipe.ledger()).filter((c) => c.idempotencyKey === id)).toHaveLength(1);
  }); // prettier-ignore

  it("skips a job whose payment is already terminal", async () => {
    const { processCharge } = await import("@pcs/payments");
    const { rows } = await deps.pool.query(`SELECT id FROM payments WHERE state = 'succeeded' LIMIT 1`);
    const before = (await pipe.ledger()).length;
    const result = await processCharge(
      { pool: deps.pool, gateway: pipe.client, log: { info() {}, warn() {}, error() {} } },
      rows[0].id,
      { finalAttempt: false },
    );
    expect(result).toBe("skipped_terminal");
    expect((await pipe.ledger()).length).toBe(before);
  }); // prettier-ignore

  // Card S2-09: with the gateway at 10% faults, every payment ends terminal, one charge each.
  it("settles every payment with one charge each when 10% of gateway calls fault", async () => {
    await fetch(`${pipe.gatewayUrl}/v1/admin/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dev-only-gateway-key" },
      body: JSON.stringify({ faultRate: 0.1, seed: 7 }),
    });
    const { rows } = await deps.pool.query<{ id: string }>(
      `SELECT c.id FROM citations c WHERE c.status = 'open' AND c.ticket_no LIKE 'T1%'
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.citation_id = c.id
                         AND p.state IN ('processing', 'succeeded'))
       ORDER BY c.ticket_no LIMIT 40`,
    );
    expect(rows.length).toBe(40);
    const ids = await Promise.all(
      rows.map((r, i) => pay(r.id, i % 5 === 4 ? CARDS.declined : CARDS.succeeds)),
    );
    await eventually(async () => {
      const { rows: left } = await deps.pool.query(
        `SELECT count(*)::int AS n FROM payments WHERE id = ANY($1) AND state = 'processing'`,
        [ids],
      );
      return left[0].n === 0;
    }, 60_000);

    const ledger = await pipe.ledger();
    const stats = (await (
      await fetch(`${pipe.gatewayUrl}/v1/admin/stats`, {
        headers: { Authorization: "Bearer dev-only-gateway-key" },
      })
    ).json()) as { faults: number };
    expect(stats.faults).toBeGreaterThan(0);

    const { rows: final } = await deps.pool.query(
      `SELECT id, state, failure_reason, gateway_charge_id FROM payments WHERE id = ANY($1)`,
      [ids],
    );
    for (const p of final) {
      const charges = ledger.filter((c) => c.idempotencyKey === p.id);
      // One charge per payment, never two; a payment that failed for a gateway error has none.
      expect(charges.length, p.id).toBe(p.failure_reason === "gateway_error" ? 0 : 1);
      if (p.state === "succeeded") expect(charges[0]!.id).toBe(p.gateway_charge_id);
    }
    expect(final.filter((p) => p.state === "succeeded").length).toBeGreaterThanOrEqual(28);
  }, 90_000);
});
