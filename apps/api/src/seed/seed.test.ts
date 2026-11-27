import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyIdentifier, isValidVin } from "@pcs/shared";
import { createTestDatabase, hasDatabase, type TestDatabase } from "../test/db.js";
import { generate } from "./generate.js";
import { loadSeed } from "./load.js";

const opts = { seed: 42, anchor: "2026-11-26", vehicles: 2000 };

describe("seed generator", () => {
  const data = generate(opts);

  it("is a pure function of seed and anchor", () => {
    expect(generate(opts)).toEqual(data);
    expect(generate({ ...opts, seed: 43 }).vehicles[10]).not.toEqual(data.vehicles[10]);
  });

  it("gives every vehicle a valid VIN and a well-formed plate", () => {
    for (const v of data.vehicles) {
      if (v.vin) expect(isValidVin(v.vin), v.vin).toBe(true);
      if (v.plateNorm) {
        const c = classifyIdentifier(v.plateNorm, v.plateState!);
        expect(c.ok && c.kind, v.plateNorm).toBe("plate");
      }
    }
  });

  it("keeps plates and VINs unique", () => {
    const plates = data.vehicles
      .filter((v) => v.plateNorm)
      .map((v) => `${v.plateState}:${v.plateNorm}`);
    expect(new Set(plates).size).toBe(plates.length);
    const vins = data.vehicles.filter((v) => v.vin).map((v) => v.vin);
    expect(new Set(vins).size).toBe(vins.length);
  });

  it("has exactly one succeeded payment for each paid citation, and none otherwise", () => {
    const succeeded = new Map<string, number>();
    for (const p of data.payments.filter((x) => x.state === "succeeded"))
      succeeded.set(p.citationId, (succeeded.get(p.citationId) ?? 0) + 1);
    for (const c of data.citations)
      expect(succeeded.get(c.id) ?? 0, c.ticketNo).toBe(c.status === "paid" ? 1 : 0);
  });

  it("includes the demo inputs from the mock API", () => {
    const tickets = data.citations.map((c) => c.ticketNo);
    expect(tickets).toEqual(expect.arrayContaining(["T00012345", "T00030001", "T00050001"]));
    expect(data.users.map((u) => u.email)).toEqual(["resident@example.com", "staff@example.com"]);
  });
});

describe.skipIf(!hasDatabase)("seed loader", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(() => db?.drop());

  /** A digest of every seeded table, in a stable order. */
  async function snapshot() {
    const h = createHash("sha256");
    for (const table of ["users", "fee_rules", "fee_late_steps", "vehicles", "citations", "payments", "saved_vehicles"]) {
      const { rows } = await db.pool.query(
        `SELECT to_jsonb(t) - 'created_at' - 'updated_at' AS r FROM ${table} t ORDER BY 1`,
      );
      h.update(table + JSON.stringify(rows));
    }
    return h.digest("hex");
  } // prettier-ignore

  it("writes the same data twice for the same seed", async () => {
    await loadSeed(db.pool, generate(opts), opts.seed);
    const first = await snapshot();
    await loadSeed(db.pool, generate(opts), opts.seed);
    expect(await snapshot()).toBe(first);
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM vehicles`);
    expect(rows[0].n).toBe(opts.vehicles + 6);
  });
});
