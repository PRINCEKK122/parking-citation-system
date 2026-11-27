import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebhookEvent } from "@pcs/shared";
import { signWebhook } from "@pcs/shared/webhook-signature";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";
import { testClient, type TestClient } from "../test/client.js";
import { CITATION, PAYER } from "../test/fixtures.js";
import { eventually, startPipeline, type Pipeline } from "../test/pipeline.js";

/** Sign with whatever secret the API under test was configured with. */
let SECRET = "";

describe.skipIf(!hasDatabase)("gateway webhooks", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let guest: TestClient;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0, env: { CHARGE_RETRY_DELAY_MS: "20" } });
    SECRET = deps.config.WEBHOOK_HMAC_SECRET;
    app = createApp(deps);
    guest = await testClient(app);
  });
  afterAll(() => deps?.close());

  /** A processing payment with no worker running, so only webhooks can settle it. */
  async function processingPayment(citationId: string, amountCents: number) {
    const res = await guest
      .post("/api/payments", { citationId, amountCents, payer: PAYER, token: "tok_x" })
      .set("Idempotency-Key", randomUUID());
    expect(res.status).toBe(202);
    return res.body.paymentId as string;
  }

  const event = (
    paymentId: string,
    type: WebhookEvent["type"],
    status: "pending" | "succeeded" | "failed",
    amountCents: number,
  ): WebhookEvent => ({
    id: `evt_${randomUUID().replace(/-/g, "")}`,
    type,
    created: Math.floor(Date.now() / 1000),
    data: {
      id: `ch_${paymentId.slice(0, 8)}`,
      idempotencyKey: paymentId,
      amountCents,
      status,
      failureCode: status === "failed" ? "card_declined" : null,
      createdAt: new Date().toISOString(),
    },
  });

  const post = (e: WebhookEvent, signature?: string) => {
    const body = JSON.stringify(e);
    return request(app)
      .post("/api/webhooks/gateway")
      .set("Content-Type", "application/json")
      .set("Gateway-Signature", signature ?? signWebhook(SECRET, body))
      .send(body);
  };
  const stateOf = async (id: string) =>
    (await deps.pool.query(`SELECT state, failure_reason FROM payments WHERE id = $1`, [id]))
      .rows[0];
  const eventCount = async () =>
    (await deps.pool.query(`SELECT count(*)::int AS n FROM webhook_events`)).rows[0].n;

  // T9, first half: a bad signature is refused and changes nothing.
  it("T9: refuses a bad signature with 401 and changes nothing", async () => {
    const id = await processingPayment(CITATION.abc, 5500);
    const e = event(id, "charge.succeeded", "succeeded", 5500);
    const before = await eventCount();

    const forged = await post(e, signWebhook("wrong-secret", JSON.stringify(e)));
    expect(forged.status).toBe(401);
    const missing = await request(app).post("/api/webhooks/gateway").send(e);
    expect(missing.status).toBe(401);
    // Right secret, but the body was altered after signing.
    const tampered = await request(app)
      .post("/api/webhooks/gateway")
      .set("Content-Type", "application/json")
      .set("Gateway-Signature", signWebhook(SECRET, JSON.stringify(e)))
      .send(JSON.stringify({ ...e, data: { ...e.data, amountCents: 1 } }));
    expect(tampered.status).toBe(401);
    const stale = await post(e, signWebhook(SECRET, JSON.stringify(e), Math.floor(Date.now() / 1000) - 600));
    expect(stale.status).toBe(401);

    expect(await stateOf(id)).toMatchObject({ state: "processing" });
    expect(await eventCount()).toBe(before);
  }); // prettier-ignore

  it("settles a processing payment from a signed event and marks the citation paid", async () => {
    const { rows } = await deps.pool.query(
      `SELECT id FROM payments WHERE citation_id = $1 AND state = 'processing'`,
      [CITATION.abc],
    );
    const id = rows[0].id;
    const res = await post(event(id, "charge.succeeded", "succeeded", 5500));
    expect(res.status).toBe(200);
    expect(await stateOf(id)).toMatchObject({ state: "succeeded" });
    const c = await deps.pool.query(`SELECT status FROM citations WHERE id = $1`, [CITATION.abc]);
    expect(c.rows[0].status).toBe("paid");
  });

  // T9, second half: a replayed event is acknowledged and changes nothing.
  it("T9: acknowledges a replayed event with 200 and changes nothing", async () => {
    const id = await processingPayment(CITATION.abc2, 2500);
    const declined = event(id, "charge.failed", "failed", 2500);
    expect((await post(declined)).status).toBe(200);
    expect(await stateOf(id)).toMatchObject({ state: "failed", failure_reason: "card_declined" });
    const count = await eventCount();

    const replay = await post(declined);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ received: true, duplicate: true });
    expect(await eventCount()).toBe(count);

    // A conflicting later event for the same payment cannot change a terminal state either.
    expect((await post(event(id, "charge.succeeded", "succeeded", 2500))).status).toBe(200);
    expect(await stateOf(id)).toMatchObject({ state: "failed" });
  });

  it("ignores a stale pending event that arrives after the final one", async () => {
    const id = await processingPayment(CITATION.vin, 7500);
    await post(event(id, "charge.succeeded", "succeeded", 7500));
    expect((await post(event(id, "charge.pending", "pending", 7500))).status).toBe(200);
    expect(await stateOf(id)).toMatchObject({ state: "succeeded" });
  });

  it("acknowledges an event for an unknown payment without failing", async () => {
    const res = await post(event(randomUUID(), "charge.succeeded", "succeeded", 100));
    expect(res.status).toBe(200);
  });

  it("refuses a well-signed event that is not a valid event (400)", async () => {
    const body = JSON.stringify({ hello: "world" });
    const res = await request(app)
      .post("/api/webhooks/gateway")
      .set("Content-Type", "application/json")
      .set("Gateway-Signature", signWebhook(SECRET, body))
      .send(body);
    expect(res.status).toBe(400);
  });
});

describe.skipIf(!hasDatabase)("webhooks end to end", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let pipe: Pipeline;
  let guest: TestClient;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0, env: { CHARGE_RETRY_DELAY_MS: "20" } });
    SECRET = deps.config.WEBHOOK_HMAC_SECRET;
    app = createApp(deps);
    // The gateway delivers signed webhooks straight into the API app.
    pipe = await startPipeline(deps, {
      deliver: async (e) => {
        const body = JSON.stringify(e);
        await request(app)
          .post("/api/webhooks/gateway")
          .set("Content-Type", "application/json")
          .set("Gateway-Signature", signWebhook(SECRET, body))
          .send(body);
      },
    });
    pipe.startWorker();
    guest = await testClient(app);
  });
  afterAll(async () => {
    await pipe?.stop();
    await deps?.close();
  });

  async function pay(citationId: string, amountCents: number, card: string) {
    const token = await pipe.tokenize(card);
    const res = await guest
      .post("/api/payments", { citationId, amountCents, payer: PAYER, token })
      .set("Idempotency-Key", randomUUID());
    return res.body.paymentId as string;
  }
  const stateOf = async (id: string) =>
    (await deps.pool.query(`SELECT state FROM payments WHERE id = $1`, [id])).rows[0].state;

  it("settles the slow card, which the worker leaves pending, by webhook", async () => {
    const id = await pay(CITATION.abc, 5500, "4000000000000077");
    await eventually(async () => (await stateOf(id)) === "succeeded");
    // The handler records an event just after applying it, so wait for both rows.
    const types = async () =>
      (
        await deps.pool.query(
          `SELECT type FROM webhook_events WHERE payment_id = $1 ORDER BY received_at`,
          [id],
        )
      ).rows.map((r) => r.type);
    await eventually(async () => (await types()).length === 2);
    expect(await types()).toEqual(["charge.pending", "charge.succeeded"]);
  });

  it("stays correct with duplicate and out-of-order webhooks from the gateway", async () => {
    const admin = (forceFault: string | null) =>
      fetch(`${pipe.gatewayUrl}/v1/admin/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-only-gateway-key" },
        body: JSON.stringify({ forceFault }),
      }); // prettier-ignore
    await admin("duplicate_webhook");
    const a = await pay(CITATION.abc2, 2500, "4242424242424242");
    await admin("out_of_order_webhook");
    const b = await pay(CITATION.vin, 7500, "4000000000000002");
    await admin(null);
    await eventually(async () => (await stateOf(a)) === "succeeded" && (await stateOf(b)) === "failed");
    // Give the stale event time to arrive, then check nothing moved.
    await new Promise((r) => setTimeout(r, 400));
    expect(await stateOf(a)).toBe("succeeded");
    expect(await stateOf(b)).toBe("failed");
    const ledger = await pipe.ledger();
    expect(ledger.filter((c) => c.idempotencyKey === a)).toHaveLength(1);
  }); // prettier-ignore
});
