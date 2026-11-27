import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { loadConfig } from "../config.js";
import type { AppDeps } from "../deps.js";
import { createLogger } from "../logger.js";
import { createTestDatabase, type TestDatabase } from "./db.js";

export interface TestDeps extends AppDeps {
  db: TestDatabase;
  close(): Promise<void>;
}

/**
 * Real dependencies for integration tests: a throwaway database, and Redis with a key prefix
 * unique to this run so parallel test files never see each other's sessions or counters.
 */
export async function createTestDeps(env: NodeJS.ProcessEnv = {}): Promise<TestDeps> {
  const db = await createTestDatabase();
  const config = loadConfig({ ...process.env, NODE_ENV: "test", DATABASE_URL: db.url, ...env });
  const redis = new Redis(config.REDIS_URL, { keyPrefix: `test:${randomUUID()}:` });
  return {
    config,
    logger: createLogger(config),
    pool: db.pool,
    redis,
    db,
    async close() {
      await redis.quit();
      await db.drop();
    },
  };
}
