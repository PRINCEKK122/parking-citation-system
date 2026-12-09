import { z } from "zod";
import { assertProductionEnv } from "@pcs/shared/production-env";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1).default("postgres://pcs:pcs_dev_password@localhost:5432/pcs"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  GATEWAY_URL: z.url().default("http://localhost:4100"),
  GATEWAY_API_KEY: z.string().min(8).default("dev-only-gateway-key"),
  /** Give up on one gateway request after this long; the job is retried with the same key. */
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  /** Must match the API's QUEUE_PREFIX. */
  QUEUE_PREFIX: z.string().min(1).default("pcs"),
  CHARGE_RETRY_DELAY_MS: z.coerce.number().int().positive().default(1000),
  /** Reconciler (S2-11): how often it runs, when a payment counts as stuck, when it expires. */
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  RECONCILE_STALE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 60_000),
  PAYMENT_EXPIRE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 60_000),
  /** If set, serve GET /health on this port (for process managers and the e2e harness). */
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().optional(),
  /**
   * Charge jobs run at once. 20, not 5: each gateway timeout holds a slot for GATEWAY_TIMEOUT_MS,
   * and at 5 slots a burst with 10% faults queued past the 10 s p95 target (results/README.md, M2).
   */
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(20),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

/** In production these must be set explicitly: never a dev default or a placeholder. */
const PRODUCTION_REQUIRED = [
  "DATABASE_URL",
  "REDIS_URL",
  "GATEWAY_URL",
  "GATEWAY_API_KEY",
] as const;

export type WorkerConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid worker configuration: ${z.prettifyError(parsed.error)}`);
  }
  assertProductionEnv("worker", env, PRODUCTION_REQUIRED);
  return parsed.data;
}
