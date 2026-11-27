import { parseArgs } from "node:util";
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { generate } from "./generate.js";
import { loadSeed } from "./load.js";

/**
 * npm run seed -- [--seed 42] [--anchor YYYY-MM-DD] [--vehicles 10000]
 * Migrates, then replaces all data. The anchor defaults to today (UTC); pass it to reproduce
 * a dataset exactly on another day.
 */
const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "42" },
    anchor: { type: "string", default: new Date().toISOString().slice(0, 10) },
    vehicles: { type: "string", default: "10000" },
  },
});

const seed = Number(values.seed);
const vehicles = Number(values.vehicles);
if (!Number.isInteger(seed) || !Number.isInteger(vehicles) || vehicles < 0) {
  console.error("Usage: npm run seed -- [--seed 42] [--anchor YYYY-MM-DD] [--vehicles 10000]");
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("Set DATABASE_URL (see .env.example).");
  process.exit(2);
}

const started = Date.now();
const data = generate({ seed, anchor: values.anchor, vehicles });
await migrate(databaseUrl);
const pool = createPool(databaseUrl);
try {
  await loadSeed(pool, data, seed);
} finally {
  await pool.end();
}
const open = data.citations.filter((c) => c.status === "open").length;
console.info(
  `Seeded (seed ${seed}, anchor ${values.anchor}) in ${Date.now() - started} ms: ` +
    `${data.vehicles.length} vehicles, ${data.citations.length} citations (${open} open), ` +
    `${data.payments.length} payments, ${data.users.length} users.`,
);
