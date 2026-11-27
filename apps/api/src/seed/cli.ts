import { parseArgs } from "node:util";
import pg from "pg";
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { generate } from "./generate.js";
import { loadSeed } from "./load.js";

/**
 * npm run seed -- [--seed 42] [--anchor YYYY-MM-DD] [--vehicles 10000] [--create-db]
 * Migrates, then replaces all data. The anchor defaults to today (UTC); pass it to reproduce
 * a dataset exactly on another day. --create-db first creates the database named in
 * DATABASE_URL if it does not exist (the full-stack e2e run uses its own database).
 */
const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "42" },
    anchor: { type: "string", default: new Date().toISOString().slice(0, 10) },
    vehicles: { type: "string", default: "10000" },
    "create-db": { type: "boolean", default: false },
  },
});

const seed = Number(values.seed);
const vehicles = Number(values.vehicles);
if (!Number.isInteger(seed) || !Number.isInteger(vehicles) || vehicles < 0) {
  console.error(
    "Usage: npm run seed -- [--seed 42] [--anchor YYYY-MM-DD] [--vehicles 10000] [--create-db]",
  );
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("Set DATABASE_URL (see .env.example).");
  process.exit(2);
}

if (values["create-db"]) {
  const target = new URL(databaseUrl);
  const name = target.pathname.slice(1);
  if (!/^\w+$/.test(name)) throw new Error(`Refusing to create database "${name}"`);
  const admin = new URL(databaseUrl);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.href });
  await client.connect();
  const exists = await client.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [name]);
  if (!exists.rowCount) await client.query(`CREATE DATABASE ${name}`);
  await client.end();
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
