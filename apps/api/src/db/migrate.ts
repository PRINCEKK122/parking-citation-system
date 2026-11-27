import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";

/** The SQL migrations shipped with the API. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Apply (or roll back) migrations programmatically, quietly. Used by tests and the seed script. */
export async function migrate(databaseUrl: string, direction: "up" | "down" = "up") {
  await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    direction,
    migrationsTable: "pgmigrations",
    count: direction === "up" ? Infinity : 1,
    log: () => {},
  });
}
