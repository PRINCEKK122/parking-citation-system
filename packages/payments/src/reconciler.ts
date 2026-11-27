import type pg from "pg";
import { Queue } from "bullmq";
import { CHARGE_JOB, CHARGE_QUEUE, chargeJobOptions, type ChargeJobData } from "@pcs/shared";
import type { Log } from "./chargeProcessor.js";
import type { GatewayClient } from "./gatewayClient.js";
import { settlePayment, settlementFor } from "./transitions.js";

/** The queue operations the reconciler needs. */
export interface ChargeJobs {
  /** Is a job for this payment waiting, delayed or running right now? */
  isQueued(paymentId: string): Promise<boolean>;
  /** Queue a charge again, replacing a finished job with the same id. */
  requeue(paymentId: string): Promise<void>;
  close(): Promise<void>;
}

export function bullChargeJobs(redisUrl: string, prefix: string, retryDelayMs?: number): ChargeJobs {
  const queue = new Queue<ChargeJobData>(CHARGE_QUEUE, { connection: { url: redisUrl }, prefix });
  const LIVE = new Set(["waiting", "delayed", "active", "prioritized", "waiting-children"]);
  return {
    async isQueued(paymentId) {
      const job = await queue.getJob(paymentId);
      return job ? LIVE.has(await job.getState()) : false;
    },
    async requeue(paymentId) {
      const job = await queue.getJob(paymentId);
      if (job) {
        if (LIVE.has(await job.getState())) return;
        await job.remove(); // a finished job with this id would block the new one
      }
      await queue.add(CHARGE_JOB, { paymentId }, { ...chargeJobOptions(retryDelayMs), jobId: paymentId });
    },
    close: () => queue.close(),
  };
} // prettier-ignore

export interface ReconcilerDeps {
  pool: pg.Pool;
  gateway: GatewayClient;
  jobs: ChargeJobs;
  log: Log;
  now?: () => Date;
}

export interface ReconcilerOptions {
  /** Payments processing longer than this are checked (card S2-11: 2 minutes). */
  staleAfterMs?: number;
  /** Payments with no charge after this long fail as `expired` (I3: 10 minutes). */
  expireAfterMs?: number;
  batchSize?: number;
}

export interface ReconcileSummary {
  checked: number;
  settled: number;
  requeued: number;
  expired: number;
  pending: number;
  unreachable: number;
  /** Another reconciler held the lock, so this one did nothing. */
  skipped: boolean;
}

/** Any fixed number: the advisory lock that lets one reconciler run at a time. */
const LOCK_KEY = 5_360_711;

/**
 * One reconciler pass (F4, T7, I3). For each payment stuck in processing, ask the gateway
 * what happened under its key and act on the answer:
 *   - a final charge: apply it (the worker may have died after charging);
 *   - a pending charge: leave it for the gateway's webhook;
 *   - no charge: queue it again, or fail it as `expired` once it is 10 minutes old and no job
 *     for it is still waiting or running;
 *   - gateway unreachable: try again next pass.
 */
export async function reconcileOnce(
  deps: ReconcilerDeps,
  opts: ReconcilerOptions = {},
): Promise<ReconcileSummary> {
  const staleAfterMs = opts.staleAfterMs ?? 2 * 60_000;
  const expireAfterMs = opts.expireAfterMs ?? 10 * 60_000;
  const summary: ReconcileSummary = { checked: 0, settled: 0, requeued: 0, expired: 0, pending: 0, unreachable: 0, skipped: false }; // prettier-ignore
  const now = deps.now?.() ?? new Date();

  const lock = await deps.pool.connect();
  try {
    const { rows: got } = await lock.query<{ ok: boolean }>(
      `SELECT pg_try_advisory_lock($1) AS ok`,
      [LOCK_KEY],
    );
    if (!got[0]?.ok) return { ...summary, skipped: true };
    try {
      const { rows } = await deps.pool.query<{ id: string; created_at: Date }>(
        `SELECT id, created_at FROM payments
         WHERE state = 'processing' AND updated_at < $1
         ORDER BY updated_at LIMIT $2`,
        [new Date(now.getTime() - staleAfterMs), opts.batchSize ?? 100],
      );
      for (const p of rows) {
        summary.checked++;
        await reconcileOne(deps, p, now, expireAfterMs, summary);
      }
    } finally {
      await lock.query(`SELECT pg_advisory_unlock($1)`, [LOCK_KEY]);
    }
  } finally {
    lock.release();
  }
  if (summary.checked) deps.log.info({ ...summary }, "reconciler pass");
  return summary;
}

async function reconcileOne(
  deps: ReconcilerDeps,
  p: { id: string; created_at: Date },
  now: Date,
  expireAfterMs: number,
  summary: ReconcileSummary,
) {
  let charge;
  try {
    charge = await deps.gateway.findCharge(p.id);
  } catch (err) {
    summary.unreachable++;
    deps.log.warn({ paymentId: p.id, err: (err as Error).message }, "reconciler: gateway unreachable");
    return;
  }

  if (charge) {
    const settlement = settlementFor(charge);
    if (!settlement) {
      summary.pending++;
      return;
    }
    if ((await settlePayment(deps.pool, p.id, settlement, now)) === "applied") {
      summary.settled++;
      deps.log.warn({ paymentId: p.id, state: settlement.state }, "reconciler settled a stuck payment");
    }
    return;
  }

  // The gateway has no charge for this payment.
  if (await deps.jobs.isQueued(p.id)) return; // a worker will get to it
  const old = now.getTime() - p.created_at.getTime() >= expireAfterMs;
  if (old) {
    if ((await settlePayment(deps.pool, p.id, { state: "failed", reason: "expired" }, now)) === "applied") {
      summary.expired++;
      deps.log.warn({ paymentId: p.id }, "reconciler expired a payment that was never charged");
    }
    return;
  }
  await deps.jobs.requeue(p.id);
  // Look again in another stale interval, not on every pass.
  await deps.pool.query(`UPDATE payments SET updated_at = $2 WHERE id = $1 AND state = 'processing'`, [p.id, now]);
  summary.requeued++;
} // prettier-ignore

/** Run reconcileOnce every intervalMs until stopped. */
export function startReconciler(
  deps: ReconcilerDeps,
  opts: ReconcilerOptions & { intervalMs?: number } = {},
): { stop(): Promise<void> } {
  let running: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    running = reconcileOnce(deps, opts).catch((err: unknown) =>
      deps.log.error({ err: (err as Error).message }, "reconciler pass failed"),
    );
  }, opts.intervalMs ?? 60_000);
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
