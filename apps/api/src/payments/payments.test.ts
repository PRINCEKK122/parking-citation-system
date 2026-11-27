import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHARGE_QUEUE,
  checkoutCitationSchema,
  paymentAcceptedSchema,
  paymentStatusSchema,
} from "@pcs/shared";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { TEST_NOW, createTestDeps, type TestDeps } from "../test/deps.js";
import { signedIn, testClient, type TestClient } from "../test/client.js";
import { CITATION, PAYER } from "../test/fixtures.js";

describe.skipIf(!hasDatabase)("online payments", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let queue: Queue;
  let guest: TestClient;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0 });
    app = createApp(deps);
    queue = new Queue(CHARGE_QUEUE, {
      connection: { url: deps.config.REDIS_URL },
      prefix: deps.queuePrefix,
    });
    guest = await testClient(app);
  });
  afterAll(async () => {
    await queue?.close();
    await deps?.close();
  });

  const body = (citationId: string, amountCents: number, token = "tok_test") => ({
    citationId,
    amountCents,
    payer: PAYER,
    token,
  });
  const pay = (c: TestClient, key: string, b: object) =>
    c.post("/api/payments", b).set("Idempotency-Key", key);
  const paymentsFor = async (citationId: string) =>
    (await deps.pool.query(`SELECT * FROM payments WHERE citation_id = $1`, [citationId])).rows;

  it("shows the checkout citation as payable, with its fee now", async () => {
    const res = await guest.get(`/api/citations/${CITATION.abc}`);
    expect(res.status).toBe(200);
    const view = checkoutCitationSchema.parse(res.body);
    expect(view.payable).toBe(true);
    expect(view.citation.amountCents).toBe(5500);
    expect((await guest.get(`/api/citations/${randomUUID()}`)).status).toBe(404);
    expect((await guest.get(`/api/citations/not-a-uuid`)).status).toBe(404);
  });

  // Test T5: ten concurrent POSTs with one key make one payment and one queued charge.
  it("T5: makes one payment and one charge job for 10 concurrent same-key requests", async () => {
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => pay(guest, key, body(CITATION.abc, 5500))),
    );
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(202));
    const ids = new Set(responses.map((r) => paymentAcceptedSchema.parse(r.body).paymentId));
    expect(ids.size).toBe(1);

    const rows = await paymentsFor(CITATION.abc);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "processing", channel: "online", amount_cents: 5500 });

    const [paymentId] = [...ids];
    const job = await queue.getJob(paymentId!);
    expect(job?.data).toEqual({ paymentId });
    const counts = await queue.getJobCounts("waiting", "active", "delayed", "completed");
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("replays a retry with the same key and body", async () => {
    const key = randomUUID();
    const first = await pay(guest, key, body(CITATION.abc2, 2500));
    const again = await pay(guest, key, body(CITATION.abc2, 2500));
    expect(again.status).toBe(202);
    expect(again.body).toEqual(first.body);
  });

  it("refuses the same key with a different body (422)", async () => {
    const key = randomUUID();
    await pay(guest, key, body(CITATION.vin, 7500));
    const res = await pay(guest, key, body(CITATION.vin, 7500, "tok_other"));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("idempotency_key_reused");
  });

  it("refuses a second payment for a citation already in progress (409)", async () => {
    const res = await pay(guest, randomUUID(), body(CITATION.abc, 5500));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("citation_not_payable");
    const view = await guest.get(`/api/citations/${CITATION.abc}`);
    expect(view.body.payable).toBe(false);
  });

  it("refuses a paid citation (409)", async () => {
    const res = await pay(guest, randomUUID(), body(CITATION.paid, 4000));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("citation_not_payable");
  });

  it("lets exactly one of 10 concurrent different-key payments for one citation win", async () => {
    // Use the race citation; reset it afterwards for other tests.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => pay(guest, randomUUID(), body(CITATION.race, 4000))),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([202, ...Array(9).fill(409)]);
    expect(await paymentsFor(CITATION.race)).toHaveLength(1);
    await deps.pool.query(`DELETE FROM payments WHERE citation_id = $1`, [CITATION.race]);
  });

  it("answers 409 amount_changed with the new amount when a late fee lands mid-checkout", async () => {
    const view = await guest.get(`/api/citations/${CITATION.fee}`);
    expect(view.body.citation.amountCents).toBe(2500);
    // The resident leaves the checkout page open past the next late step.
    deps.setNow(new Date(TEST_NOW.getTime() + 2 * 86_400_000));
    try {
      const res = await pay(guest, randomUUID(), body(CITATION.fee, 2500));
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: "amount_changed",
        details: { amountCents: 3500 },
      });
      expect(await paymentsFor(CITATION.fee)).toHaveLength(0);
    } finally {
      deps.setNow(TEST_NOW);
    }
  });

  it("validates the key header and the body", async () => {
    const noKey = await guest.post("/api/payments", body(CITATION.vin, 7500));
    expect(noKey.status).toBe(400);
    const bad = await pay(guest, randomUUID(), { citationId: CITATION.vin });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_failed");
    const missing = await pay(guest, randomUUID(), body(randomUUID(), 1000));
    expect(missing.status).toBe(404);
  });

  it("reports payment status, with a receipt once succeeded", async () => {
    const accepted = await pay(guest, randomUUID(), body(CITATION.race, 4000));
    const id = accepted.body.paymentId;
    const processing = await guest.get(`/api/payments/${id}`);
    expect(paymentStatusSchema.parse(processing.body).state).toBe("processing");

    await deps.pool.query(
      `UPDATE payments SET state = 'succeeded', paid_at = now() WHERE id = $1`,
      [id],
    );
    const done = paymentStatusSchema.parse((await guest.get(`/api/payments/${id}`)).body);
    expect(done).toMatchObject({
      state: "succeeded",
      receipt: { ticketNo: "T00050001", amountCents: 4000, channel: "online" },
    });
    await deps.pool.query(`DELETE FROM payments WHERE citation_id = $1`, [CITATION.race]);
  });

  it("links a signed-in resident's payment to their history", async () => {
    const resident = await signedIn(app, "resident");
    const accepted = await pay(resident, randomUUID(), body(CITATION.race, 4000));
    expect(accepted.status).toBe(202);
    const history = await resident.get("/api/me/payments");
    expect(history.body[0]).toMatchObject({ paymentId: accepted.body.paymentId, ticketNo: "T00050001" });
  }); // prettier-ignore
});
