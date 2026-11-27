import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";

/** The SQL migrations shipped with the API. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * Apply (or roll back) migrations programmatically, quietly. Used by tests and the seed script.
 * Up applies all pending; down rolls back `count` (default: the last one).
 */
export async function migrate(
  databaseUrl: string,
  direction: "up" | "down" = "up",
  count = direction === "up" ? Infinity : 1,
) {
  await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    direction,
    migrationsTable: "pgmigrations",
    count,
    log: () => {},
  });
}
