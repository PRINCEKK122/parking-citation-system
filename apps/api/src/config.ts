import { z } from "zod";
import { assertProductionEnv } from "@pcs/shared/production-env";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  WEB_ORIGIN: z.url().default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1).default("postgres://pcs:pcs_dev_password@localhost:5432/pcs"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  SESSION_SECRET: z.string().min(16).default("dev-only-session-secret-change-me"),
  GATEWAY_URL: z.url().default("http://localhost:4100"),
  GATEWAY_API_KEY: z.string().min(8).default("dev-only-gateway-key"),
  /** Prefix for BullMQ keys in Redis; the worker must use the same one. */
  QUEUE_PREFIX: z.string().min(1).default("pcs"),
  /** Base delay between charge retries (doubles each time). */
  CHARGE_RETRY_DELAY_MS: z.coerce.number().int().positive().default(1000),
  WEBHOOK_HMAC_SECRET: z.string().min(8).default("dev-only-webhook-secret"),
  // Lookup rate limits per client IP (F1): enough for a person, too few for scraping.
  LOOKUP_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  LOOKUP_LIMIT_PER_DAY: z.coerce.number().int().positive().default(100),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  /** The deployed commit or tag, reported by /health (set by the deploy). */
  APP_VERSION: z.string().min(1).default("dev"),
});

/** In production these must be set explicitly: never a dev default or a placeholder. */
const PRODUCTION_REQUIRED = [
  "DATABASE_URL",
  "REDIS_URL",
  "WEB_ORIGIN",
  "SESSION_SECRET",
  "GATEWAY_URL",
  "GATEWAY_API_KEY",
  "WEBHOOK_HMAC_SECRET",
] as const;

export type ApiConfig = z.infer<typeof envSchema>;

/** Parse env once at startup; fail fast with a readable message. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid API configuration: ${z.prettifyError(parsed.error)}`);
  }
  assertProductionEnv("API", { ...env, NODE_ENV: parsed.data.NODE_ENV }, PRODUCTION_REQUIRED);
  return parsed.data;
}
