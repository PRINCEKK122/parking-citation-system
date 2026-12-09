import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../db/migrate.js";

/** Integration tests need Postgres; without DATABASE_URL they are skipped (CI always sets it). */
export const hasDatabase = Boolean(process.env.DATABASE_URL);

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

/**
 * A disposable database for one test file: created empty, migrated, and dropped afterwards,
 * so tests never touch the development data and can run in parallel.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const base = new URL(process.env.DATABASE_URL!);
  const name = `pcs_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  const admin = new pg.Client({ connectionString: base.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(base.href);
  url.pathname = `/${name}`;
  await migrate(url.href);
  const pool = new pg.Pool({ connectionString: url.href, max: 20 });
  // drop() ends with DROP DATABASE ... WITH (FORCE), which terminates any connection a test
  // left closing (e.g. a job the worker was force-closed in). Postgres reports that as 57P01 on
  // the idle client; without a listener it becomes an unhandled error that fails the test run.
  pool.on("error", (err: Error & { code?: string }) => {
    if (err.code !== "57P01") console.error("test database pool error", err);
  });

  return {
    url: url.href,
    pool,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: base.href });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}
