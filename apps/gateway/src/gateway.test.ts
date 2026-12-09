import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { chargeSchema, type WebhookEvent } from "@pcs/shared";
import { createGateway } from "./app.js";
import { loadConfig } from "./config.js";
import { FaultInjector } from "./faults.js";

const KEY = "Bearer dev-only-gateway-key";

function setup(env: NodeJS.ProcessEnv = {}) {
  const events: WebhookEvent[] = [];
  const config = loadConfig({
    SLOW_SETTLE_MS: "50",
    FAULT_DELAY_MAX_MS: "20",
    FAULT_TIMEOUT_MS: "300",
    ...env,
  });
  const gw = createGateway({ config, deliver: async (e) => void events.push(e) });
  const tokenize = async (number = "4242424242424242") => {
    const res = await request(gw.app)
      .post("/v1/tokens")
      .send({ number, expMonth: 12, expYear: 2099, cvc: "123" });
    return res.body.token as string;
  };
  const charge = (idempotencyKey: string, token: string, amountCents = 5500) =>
    request(gw.app)
      .post("/v1/charges")
      .set("Authorization", KEY)
      .set("Idempotency-Key", idempotencyKey)
      .send({ token, amountCents });
  const admin = (body: object) =>
    request(gw.app).post("/v1/admin/config").set("Authorization", KEY).send(body);
  return { gw, events, tokenize, charge, admin };
}

const waitFor = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

let current: ReturnType<typeof setup> | undefined;
afterEach(() => current?.gw.stop());
const make = (env?: NodeJS.ProcessEnv) => (current = setup(env));

describe("tokens", () => {
  it("tokenizes test cards and refuses others, expired ones, and junk", async () => {
    const { gw, tokenize } = make();
    expect(await tokenize()).toMatch(/^tok_/);
    const post = (body: object) => request(gw.app).post("/v1/tokens").send(body);
    const bad = await post({ number: "4111111111111111", expMonth: 1, expYear: 2099, cvc: "123" });
    expect(bad.body).toEqual({ error: "invalid_card" });
    const old = await post({ number: "4242424242424242", expMonth: 1, expYear: 2020, cvc: "123" });
    expect(old.body).toEqual({ error: "expired_card" });
    expect((await post({ number: "abc" })).status).toBe(400);
  });

  it("allows the web origin by CORS", async () => {
    const { gw } = make();
    const res = await request(gw.app).options("/v1/tokens").set("Origin", "http://localhost:5173");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });
});

describe("charges", () => {
  it("returns the same charge for the same idempotency key, and records it once", async () => {
    const { gw, tokenize, charge } = make();
    const token = await tokenize();
    const a = await charge("pay-1", token);
    const b = await charge("pay-1", token);
    expect(a.status).toBe(200);
    expect(chargeSchema.parse(a.body)).toMatchObject({ status: "succeeded", amountCents: 5500 });
    expect(b.body).toEqual(a.body);
    const ledger = await request(gw.app).get("/v1/ledger").set("Authorization", KEY);
    expect(ledger.body).toHaveLength(1);
  });

  it("answers ten concurrent requests with one key with one charge", async () => {
    const { gw, tokenize, charge } = make();
    const token = await tokenize();
    const all = await Promise.all(Array.from({ length: 10 }, () => charge("pay-c", token)));
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(gw.charges.size).toBe(1);
  });

  it("refuses a used token under a new key", async () => {
    const { tokenize, charge } = make();
    const token = await tokenize();
    await charge("pay-2", token);
    expect((await charge("pay-3", token)).body).toEqual({ error: "token_used" });
  });

  it("declines the decline card with 402 and a failure code", async () => {
    const { tokenize, charge, events } = make();
    const res = await charge("pay-d", await tokenize("4000000000000002"));
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ status: "failed", failureCode: "card_declined" });
    await waitFor(() => events.length > 0);
    expect(events.map((e) => e.type)).toEqual(["charge.failed"]);
  });

  it("answers 502 without charging for the gateway-error card", async () => {
    const { gw, tokenize, charge } = make();
    const res = await charge("pay-e", await tokenize("4000000000000119"));
    expect(res.status).toBe(502);
    expect(gw.charges.size).toBe(0);
  });

  it("keeps the slow card pending, then settles it by webhook", async () => {
    const { tokenize, charge, events } = make();
    const res = await charge("pay-s", await tokenize("4000000000000077"));
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("pending");
    await waitFor(() => events.length === 2);
    expect(events.map((e) => e.type)).toEqual(["charge.pending", "charge.succeeded"]);
    const replay = await charge("pay-s", "ignored");
    expect(replay.body.status).toBe("succeeded");
  });

  it("finds a charge by idempotency key for the reconciler", async () => {
    const { gw, tokenize, charge } = make();
    await charge("pay-r", await tokenize());
    const auth = (p: string) => request(gw.app).get(p).set("Authorization", KEY);
    expect((await auth("/v1/charges?idempotency_key=pay-r")).body.status).toBe("succeeded");
    expect((await auth("/v1/charges?idempotency_key=nope")).status).toBe(404);
  });

  it("requires the secret key for server endpoints", async () => {
    const { gw } = make();
    expect((await request(gw.app).get("/v1/ledger")).status).toBe(401);
    const wrong = await request(gw.app).get("/v1/ledger").set("Authorization", "Bearer nope");
    expect(wrong.status).toBe(401);
  });
});

describe("faults", () => {
  it("error_500 does not charge; error_after_charge charges but answers 500", async () => {
    const { gw, tokenize, charge, admin } = make();
    await admin({ forceFault: "error_500" });
    expect((await charge("pay-f1", await tokenize())).status).toBe(500);
    expect(gw.charges.has("pay-f1")).toBe(false);

    await admin({ forceFault: "error_after_charge" });
    const token = await tokenize();
    expect((await charge("pay-f2", token)).status).toBe(500);
    expect(gw.charges.has("pay-f2")).toBe(true);

    // A retry with the same key, once the fault clears, gets the existing charge.
    await admin({ forceFault: null });
    const retry = await charge("pay-f2", token);
    expect(retry.status).toBe(200);
    expect(gw.charges.size).toBe(1);
  });

  it("timeout charges but never answers", async () => {
    const { gw, tokenize, charge, admin } = make();
    await admin({ forceFault: "timeout" });
    const res = charge("pay-t", await tokenize()).timeout(150);
    await expect(res).rejects.toThrow(/timeout/i);
    expect(gw.charges.has("pay-t")).toBe(true);
  });

  it("duplicate and out-of-order webhooks", async () => {
    const { tokenize, charge, admin, events } = make();
    await admin({ forceFault: "duplicate_webhook" });
    await charge("pay-w1", await tokenize());
    await admin({ forceFault: "out_of_order_webhook" });
    await charge("pay-w2", await tokenize());
    await waitFor(() => events.length === 4);
    const w1 = events.filter((e) => e.data.idempotencyKey === "pay-w1");
    expect(w1.map((e) => e.type)).toEqual(["charge.succeeded", "charge.succeeded"]);
    expect(w1[0]!.id).toBe(w1[1]!.id); // the same event, delivered twice
    const w2 = events.filter((e) => e.data.idempotencyKey === "pay-w2");
    expect(w2.map((e) => e.type)).toEqual(["charge.succeeded", "charge.pending"]);
  });

  it("fault rate 0.3 gives about 30% faults, the same ones for the same seed", () => {
    const run = (seed: number) => {
      const f = new FaultInjector(0.3, seed);
      const drawn = Array.from({ length: 2000 }, () => f.next());
      return { drawn, rate: f.stats.faults / f.stats.requests, byKind: f.stats.byKind };
    };
    const a = run(1);
    expect(a.rate).toBeGreaterThan(0.27);
    expect(a.rate).toBeLessThan(0.33);
    expect(Object.keys(a.byKind)).toHaveLength(6); // every kind occurs
    expect(run(1).drawn).toEqual(a.drawn);
    expect(run(2).drawn).not.toEqual(a.drawn);
  });

  it("fault rate 0 never injects a fault", () => {
    const f = new FaultInjector(0, 1);
    for (let i = 0; i < 500; i++) expect(f.next()).toBeNull();
  });
});
