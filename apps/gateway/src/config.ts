import { z } from "zod";
import { assertProductionEnv } from "@pcs/shared/production-env";

const envSchema = z.object({
  GATEWAY_PORT: z.coerce.number().int().positive().default(4100),
  WEB_ORIGIN: z.url().default("http://localhost:5173"),
  /** Secret key the API and worker send as a bearer token; only /v1/tokens is public. */
  GATEWAY_API_KEY: z.string().min(8).default("dev-only-gateway-key"),
  WEBHOOK_URL: z.url().default("http://localhost:4000/api/webhooks/gateway"),
  WEBHOOK_HMAC_SECRET: z.string().min(8).default("dev-only-webhook-secret"),
  /** Share of charge requests that get a fault (evaluation M2), 0 to 1. */
  GATEWAY_FAULT_RATE: z.coerce.number().min(0).max(1).default(0),
  GATEWAY_SEED: z.coerce.number().int().default(1),
  /** How long the "slow" test card stays pending before it succeeds. */
  SLOW_SETTLE_MS: z.coerce.number().int().nonnegative().default(8000),
  /** Longest injected delay, and how long a "timeout" fault holds the response. */
  FAULT_DELAY_MAX_MS: z.coerce.number().int().nonnegative().default(4000),
  FAULT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),
});

/** In production these must be set explicitly: never a dev default or a placeholder. */
const PRODUCTION_REQUIRED = [
  "WEB_ORIGIN",
  "GATEWAY_API_KEY",
  "WEBHOOK_URL",
  "WEBHOOK_HMAC_SECRET",
] as const;

export type GatewayConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid gateway configuration: ${z.prettifyError(parsed.error)}`);
  }
  assertProductionEnv("gateway", env, PRODUCTION_REQUIRED);
  return parsed.data;
}
