/**
 * The charge queue between the API (producer), the reconciler (re-producer) and the worker
 * (consumer). The job id is the payment id, so a payment can be queued at most once at a time.
 */
export const CHARGE_QUEUE = "charges";
export const CHARGE_JOB = "charge";

export interface ChargeJobData {
  paymentId: string;
}

/**
 * Retries for timeouts and gateway 5xx: 5 attempts, waiting 1 s, 2 s, 4 s, 8 s between them
 * by default. Tests pass a shorter base delay.
 */
export function chargeJobOptions(retryDelayMs = 1000) {
  return {
    attempts: 5,
    backoff: { type: "exponential" as const, delay: retryDelayMs },
    removeOnComplete: { age: 24 * 3600, count: 10_000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  };
}
