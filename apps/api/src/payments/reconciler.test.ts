import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHARGE_QUEUE, type ChargeJobData } from "@pcs/shared";
import {
  bullChargeJobs,
  httpGatewayClient,
  reconcileOnce,
  type ChargeJobs,
  type ReconcilerDeps,
} from "@pcs/payments";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { TEST_NOW, createTestDeps, type TestDeps } from "../test/deps.js";
import { testClient, type TestClient } from "../test/client.js";
import { PAYER } from "../test/fixtures.js";
import { eventually, startPipeline, type Pipeline } from "../test/pipeline.js";

const quiet = { info() {}, warn() {}, error() {} };
const MIN = 60_000;

describe.skipIf(!hasDatabase)("reconciler", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let pipe: Pipeline;
  let jobs: ChargeJobs;
  let guest: TestClient;
  let rdeps: ReconcilerDeps;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 300, env: { CHARGE_RETRY_DELAY_MS: "20" } });
    app = createApp(deps);
    pipe = await startPipeline(deps);
    jobs = bullChargeJobs(deps.config.REDIS_URL, deps.queuePrefix, 20);
    guest = await testClient(app);
    rdeps = { pool: deps.pool, gateway: pipe.client, jobs, log: quiet };
  });
  afterAll(async () => {
    await jobs?.close();
    await pipe?.stop();
    await deps?.close();
  });

  /** An open seeded citation with no payment yet, and its amount now. */
  async function freshCitation(): Promise<{ id: string; amountCents: number }> {
    const { rows } = await deps.pool.query<{ id: string }>(
      `SELECT c.id FROM citations c WHERE c.status = 'open' AND c.ticket_no LIKE 'T1%'
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.citation_id = c.id)
       ORDER BY random() LIMIT 1`,
    );
    const view = await guest.get(`/api/citations/${rows[0]!.id}`);
    return { id: rows[0]!.id, amountCents: view.body.citation.amountCents };
  }

  /** A processing payment that is queued, though no worker is running yet. */
  async function payment(
    card = "4242424242424242",
    citation?: { id: string; amountCents: number },
  ) {
    const c = citation ?? (await freshCitation());
    const token = await pipe.tokenize(card);
    const res = await guest
      .post("/api/payments", { citationId: c.id, amountCents: c.amountCents, payer: PAYER, token })
      .set("Idempotency-Key", randomUUID());
    expect(res.status).toBe(202);
    const { rows } = await deps.pool.query(`SELECT gateway_token, amount_cents FROM payments WHERE id = $1`, [res.body.paymentId]); // prettier-ignore
    return { id: res.body.paymentId as string, token: rows[0].gateway_token, amount: rows[0].amount_cents as number }; // prettier-ignore
  }
  const stateOf = async (id: string) =>
    (await deps.pool.query(`SELECT state, failure_reason FROM payments WHERE id = $1`, [id]))
      .rows[0];
  const at = (msAfter: number) => () => new Date(TEST_NOW.getTime() + msAfter);
  const dropJob = async (id: string) => {
    const { Queue } = await import("bullmq");
    const q = new Queue(CHARGE_QUEUE, { connection: { url: deps.config.REDIS_URL }, prefix: deps.queuePrefix });
    await (await q.getJob(id))?.remove();
    await q.close();
  }; // prettier-ignore

  // T7: the worker charged the card and died before recording it.
  it("T7: settles a payment charged by a worker that died, with one charge", async () => {
    const p = await payment();
    await pipe.client.charge(p.id, p.token, p.amount); // the charge went through...
    await dropJob(p.id); // ...and the worker took the job with it
    expect((await stateOf(p.id)).state).toBe("processing");

    // Under two minutes: not yet stuck.
    expect((await reconcileOnce({ ...rdeps, now: at(1 * MIN) })).checked).toBe(0);
    const pass = await reconcileOnce({ ...rdeps, now: at(3 * MIN) });
    expect(pass.settled).toBeGreaterThanOrEqual(1);
    expect(await stateOf(p.id)).toMatchObject({ state: "succeeded" });
    expect((await pipe.ledger()).filter((c) => c.idempotencyKey === p.id)).toHaveLength(1);
  });

  // T7 with a real crash: the worker dies mid-job; BullMQ hands the stalled job to another.
  it("T7: a stalled job from a killed worker is finished by another, with one charge", async () => {
    const p = await payment();
    let charged = false;
    const doomed = new Worker<ChargeJobData>(
      CHARGE_QUEUE,
      async (job) => {
        await pipe.client.charge(job.data.paymentId, p.token, p.amount);
        charged = true;
        await new Promise(() => {}); // the process dies here, before recording anything
      },
      { connection: { url: deps.config.REDIS_URL, maxRetriesPerRequest: null }, prefix: deps.queuePrefix, lockDuration: 1000, stalledInterval: 500 },
    ); // prettier-ignore
    await eventually(async () => charged);
    await doomed.close(true); // kill: no lock renewal, no completion

    pipe.startWorker({ lockDurationMs: 1000 });
    await eventually(async () => (await stateOf(p.id)).state === "succeeded", 20_000);
    expect((await pipe.ledger()).filter((c) => c.idempotencyKey === p.id)).toHaveLength(1);
    await pipe.worker?.close();
    pipe.worker = null;
  }, 30_000);

  it("queues a stuck payment again when the gateway never saw it", async () => {
    const p = await payment();
    await dropJob(p.id); // the job was lost, e.g. Redis restarted without persistence
    const pass = await reconcileOnce({ ...rdeps, now: at(3 * MIN) });
    expect(pass.requeued).toBeGreaterThanOrEqual(1);
    expect(await jobs.isQueued(p.id)).toBe(true);

    pipe.startWorker();
    await eventually(async () => (await stateOf(p.id)).state === "succeeded");
    expect((await pipe.ledger()).filter((c) => c.idempotencyKey === p.id)).toHaveLength(1);
    await pipe.worker?.close();
    pipe.worker = null;
  });

  it("expires a payment never charged after 10 minutes, with no job left", async () => {
    const p = await payment();
    await dropJob(p.id);
    // At 9 minutes it is requeued, not expired; drop that job too.
    await reconcileOnce({ ...rdeps, now: at(9 * MIN) });
    expect((await stateOf(p.id)).state).toBe("processing");
    await dropJob(p.id);

    const pass = await reconcileOnce({ ...rdeps, now: at(12 * MIN) });
    expect(pass.expired).toBeGreaterThanOrEqual(1);
    expect(await stateOf(p.id)).toMatchObject({ state: "failed", failure_reason: "expired" });
    const status = await guest.get(`/api/payments/${p.id}`);
    expect(status.body).toMatchObject({ state: "failed", reason: "expired" });
  });

  it("does not expire a payment whose job is still queued", async () => {
    const p = await payment();
    const pass = await reconcileOnce({ ...rdeps, now: at(12 * MIN) });
    expect(await stateOf(p.id)).toMatchObject({ state: "processing" });
    expect(pass.expired).toBe(0);
    await dropJob(p.id);
    await deps.pool.query(`UPDATE payments SET state = 'failed', failure_reason = 'expired' WHERE id = $1`, [p.id]); // prettier-ignore
  });

  it("leaves a pending charge for the gateway's webhook", async () => {
    const p = await payment("4000000000000077");
    await pipe.client.charge(p.id, p.token, p.amount);
    await dropJob(p.id);
    const pass = await reconcileOnce({ ...rdeps, now: at(3 * MIN) });
    expect(pass.pending).toBeGreaterThanOrEqual(1);
    expect((await stateOf(p.id)).state).toBe("processing");
    await deps.pool.query(`UPDATE payments SET state = 'failed', failure_reason = 'expired' WHERE id = $1`, [p.id]); // prettier-ignore
  });

  it("changes nothing when the gateway is unreachable", async () => {
    const p = await payment();
    await dropJob(p.id);
    const down = httpGatewayClient({ baseUrl: "http://127.0.0.1:9", apiKey: "x".repeat(8), timeoutMs: 200 }); // prettier-ignore
    const pass = await reconcileOnce({ ...rdeps, gateway: down, now: at(30 * MIN) });
    expect(pass.unreachable).toBeGreaterThanOrEqual(1);
    expect(pass.expired).toBe(0);
    expect((await stateOf(p.id)).state).toBe("processing");
  });

  it("runs one reconciler at a time", async () => {
    const holder = await deps.pool.connect();
    await holder.query(`SELECT pg_advisory_lock(5360711)`);
    try {
      expect((await reconcileOnce({ ...rdeps, now: at(3 * MIN) })).skipped).toBe(true);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(5360711)`);
      holder.release();
    }
  });
});
