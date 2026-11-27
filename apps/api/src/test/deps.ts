import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { loadConfig } from "../config.js";
import type { AppDeps } from "../deps.js";
import { createLogger } from "../logger.js";
import { bullChargeQueue } from "../payments/queue.js";
import { generate } from "../seed/generate.js";
import { loadSeed } from "../seed/load.js";
import { createTestDatabase, type TestDatabase } from "./db.js";

/** The seeded data's anchor date, and noon on it as the test clock's start. */
export const TEST_ANCHOR = "2026-11-26";
export const TEST_NOW = new Date(`${TEST_ANCHOR}T12:00:00Z`);
export const TEST_SEED = 42;

export interface TestDeps extends AppDeps {
  db: TestDatabase;
  /** The BullMQ prefix this run's charge queue uses. */
  queuePrefix: string;
  /** Move the test clock. It starts at TEST_NOW. */
  setNow(d: Date): void;
  close(): Promise<void>;
}

export interface TestDepsOptions {
  env?: NodeJS.ProcessEnv;
  /** Load the seeded dataset (demo records plus this many random vehicles). */
  seedVehicles?: number;
}

/**
 * Real dependencies for integration tests: a throwaway database, and Redis with a key prefix
 * unique to this run so parallel test files never see each other's sessions or counters.
 */
export async function createTestDeps({
  env = {},
  seedVehicles,
}: TestDepsOptions = {}): Promise<TestDeps> {
  const db = await createTestDatabase();
  if (seedVehicles !== undefined) {
    const data = generate({ seed: TEST_SEED, anchor: TEST_ANCHOR, vehicles: seedVehicles });
    await loadSeed(db.pool, data, TEST_SEED);
  }
  const config = loadConfig({ ...process.env, NODE_ENV: "test", DATABASE_URL: db.url, ...env });
  const runId = randomUUID();
  const redis = new Redis(config.REDIS_URL, { keyPrefix: `test:${runId}:` });
  // Each test file gets its own queue namespace too; a worker under test uses queuePrefix.
  const queuePrefix = `test:${runId}:bull`;
  const charges = bullChargeQueue(config.REDIS_URL, queuePrefix, config.CHARGE_RETRY_DELAY_MS);
  let now = TEST_NOW;
  return {
    config,
    logger: createLogger(config),
    pool: db.pool,
    redis,
    charges,
    queuePrefix,
    now: () => now,
    setNow(d) {
      now = d;
    },
    db,
    async close() {
      await charges.close();
      await redis.quit();
      await db.drop();
    },
  };
}
