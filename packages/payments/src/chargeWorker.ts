import { Worker } from "bullmq";
import { CHARGE_QUEUE, type ChargeJobData } from "@pcs/shared";
import { processCharge, type ChargeDeps, type ChargeJobResult } from "./chargeProcessor.js";

export interface ChargeWorkerOptions {
  redisUrl: string;
  prefix: string;
  deps: ChargeDeps;
  concurrency?: number;
  /**
   * How long a job's lock lasts without renewal. If a worker dies mid-charge, BullMQ sees the
   * job as stalled after this and runs it again elsewhere; the idempotency key makes that safe.
   */
  lockDurationMs?: number;
}

/** Consume the charge queue. Returns the BullMQ worker; call close() to stop it. */
export function startChargeWorker(opts: ChargeWorkerOptions): Worker<ChargeJobData, ChargeJobResult> {
  const lockDuration = opts.lockDurationMs ?? 30_000;
  const worker = new Worker<ChargeJobData, ChargeJobResult>(
    CHARGE_QUEUE,
    async (job) => {
      const attempts = job.opts.attempts ?? 1;
      const finalAttempt = job.attemptsMade + 1 >= attempts;
      const result = await processCharge(opts.deps, job.data.paymentId, { finalAttempt });
      opts.deps.log.info({ paymentId: job.data.paymentId, attempt: job.attemptsMade + 1, result }, "charge job done");
      return result;
    },
    {
      connection: { url: opts.redisUrl, maxRetriesPerRequest: null },
      prefix: opts.prefix,
      concurrency: opts.concurrency ?? 5,
      lockDuration,
      stalledInterval: Math.max(1000, Math.floor(lockDuration / 2)),
    },
  );
  worker.on("failed", (job, err) => {
    opts.deps.log.warn(
      { paymentId: job?.data.paymentId, attempt: job?.attemptsMade, err: err.message },
      "charge attempt failed; will retry if attempts remain",
    );
  });
  worker.on("error", (err) => opts.deps.log.error({ err: err.message }, "charge worker error"));
  return worker;
} // prettier-ignore
