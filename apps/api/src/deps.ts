import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { ApiConfig } from "./config.js";
import { createPool, type Pool } from "./db/pool.js";
import { createLogger } from "./logger.js";
import { bullChargeQueue, type ChargeQueue } from "./payments/queue.js";

/** Everything the app needs from the outside world. Tests build their own. */
export interface AppDeps {
  config: ApiConfig;
  logger: Logger;
  pool: Pool;
  redis: Redis;
  charges: ChargeQueue;
  /** The clock. Tests pass a fixed or movable one, e.g. to land a late fee mid-checkout. */
  now: () => Date;
}

export function createDeps(config: ApiConfig): AppDeps {
  const logger = createLogger(config);
  const pool = createPool(config.DATABASE_URL);
  pool.on("error", (err) => logger.error({ err }, "idle database client error"));
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on("error", (err) => logger.warn({ err: err.message }, "redis error"));
  const charges = bullChargeQueue(
    config.REDIS_URL,
    config.QUEUE_PREFIX,
    config.CHARGE_RETRY_DELAY_MS,
  );
  return { config, logger, pool, redis, charges, now: () => new Date() };
}

export async function closeDeps(deps: AppDeps) {
  await Promise.allSettled([deps.pool.end(), deps.redis.quit(), deps.charges.close()]);
}
