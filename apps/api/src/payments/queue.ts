import { Queue } from "bullmq";
import { CHARGE_JOB, CHARGE_JOB_OPTIONS, CHARGE_QUEUE, type ChargeJobData } from "@pcs/shared";

/** What the API needs from the charge queue. */
export interface ChargeQueue {
  /** Queue a charge for this payment. A payment already queued is not queued twice. */
  enqueue(paymentId: string): Promise<void>;
  close(): Promise<void>;
}

export function bullChargeQueue(redisUrl: string, prefix: string): ChargeQueue {
  const queue = new Queue<ChargeJobData>(CHARGE_QUEUE, { connection: { url: redisUrl }, prefix });
  return {
    async enqueue(paymentId) {
      await queue.add(CHARGE_JOB, { paymentId }, { ...CHARGE_JOB_OPTIONS, jobId: paymentId });
    },
    close: () => queue.close(),
  };
}
