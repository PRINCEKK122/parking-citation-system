import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { lookupResponseSchema, vinCheckDigit } from "@pcs/shared";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";

/** A VIN with a correct check digit that is not on file. */
function unknownVin() {
  const draft = "1FTEW1EP0MKE12345";
  return draft.slice(0, 8) + vinCheckDigit(draft) + draft.slice(9);
}

// Test T2 (exact-match part): each input reaches its own outcome.
describe.skipIf(!hasDatabase)("GET /api/lookup", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    // Limits are raised here; the rate-limit tests below use the real ones.
    deps = await createTestDeps({
      seedVehicles: 300,
      env: { LOOKUP_LIMIT_PER_MINUTE: "1000", LOOKUP_LIMIT_PER_DAY: "1000" },
    });
    app = createApp(deps);
  });
  afterAll(() => deps?.close());

  async function look(q: string, state?: string) {
    const res = await request(app)
      .get("/api/lookup")
      .query({ q, ...(state ? { state } : {}) });
    if (res.status === 200 || res.status === 422) lookupResponseSchema.parse(res.body);
    return res;
  }

  it.each([
    ["ABC1234", "MO", 2],
    ["abc-1234", "MO", 2],
    ["1HGCM82633A004352", undefined, 1],
    // O and I typed for 0 and 1 are read as digits in a VIN.
    ["1HGCM82633AOO4352", undefined, 1],
    ["T00012345", undefined, 1],
    ["t0001-2345", undefined, 1],
  ])("finds open citations for %s %s", async (q, state, count) => {
    const res = await look(q, state);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("found");
    expect(res.body.citations).toHaveLength(count);
  });

  it("prices citations with late fees as of now", async () => {
    const res = await look("T00012345");
    // Issued 55 days before the anchor: one 30-day step passed, the 60-day step is next.
    expect(res.body.citations[0]).toMatchObject({
      ticketNo: "T00012345",
      baseCents: 4000,
      lateFeeCents: 1500,
      amountCents: 5500,
    });
    expect(new Date(res.body.citations[0].nextIncreaseAt) > deps.now()).toBe(true);
  });

  it.each([
    ["XYZ789", "IL", "plate whose only citation is paid"],
    ["1M8GDM9AXKP042788", undefined, "VIN with no citations"],
    ["T00030001", undefined, "paid ticket"],
  ])("says no open citations for %s %s (%s)", async (q, state, _why) => {
    const res = await look(q, state);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("no_open_citations");
  });

  it.each([
    ["A8C1234", "ABC1234", [1]], // 8 for B
    ["ABC1Z34", "ABC1234", [4]], // Z for 2
    ["ACB1234", "ABC1234", [1, 2]], // swapped
    ["XYZ7B9", "XYZ789", [4]], // B for 8; plate in IL
    ["RACEOO1", "RACE001", [4, 5]], // O for 0, twice
  ])("suggests a near match for %s → %s", async (q, suggestion, changedPositions) => {
    const res = await look(q, q === "XYZ7B9" ? "IL" : "MO");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "near_match", suggestion, changedPositions });
    // No citations are sent until the resident confirms the suggestion.
    expect(res.body.citations).toBeUndefined();
  });

  // A swap on a short plate breaks most trigrams (similarity 0.273 and 0.167 here, under the 0.3
  // threshold), so these are found through plate_anagram_key, not pg_trgm (evaluation M1).
  it.each([
    ["XY7Z89", [2, 3]], // swapped
    ["XY7ZB9", [2, 3, 4]], // swapped, and B for 8
  ])("suggests a near match for a short swapped plate %s → XYZ789", async (q, changedPositions) => {
    const res = await look(q, "IL");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: "near_match",
      suggestion: "XYZ789",
      changedPositions,
    });
  });

  it("does not suggest a plate from another state", async () => {
    expect((await look("A8C1234", "IL")).body.outcome).toBe("unknown_identifier");
  });

  it.each([
    [unknownVin(), undefined],
    ["QQQ999", "MO"],
    ["AB", "MO"],
    ["ABC1234", "KS"],
    ["T99999999", undefined],
  ])("says unknown identifier for %s %s", async (q, state) => {
    const res = await look(q, state);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("unknown_identifier");
  });

  it.each([
    ["1HGCM82643A004352", undefined, "check_digit"],
    ["1HGCM82633A00435", undefined, "length"],
    ["ABC1234", undefined, "missing_state"],
    ["ABC$123", "MO", "characters"],
  ])("rejects %s as invalid_format (%s)", async (q, state, reason) => {
    const res = await look(q, state);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ outcome: "invalid_format", reason });
  });

  it("returns 400 validation_failed for a missing query or an unknown state", async () => {
    expect((await request(app).get("/api/lookup")).body.error.code).toBe("validation_failed");
    const res = await request(app).get("/api/lookup").query({ q: "ABC1234", state: "ZZ" });
    expect(res.status).toBe(400);
  });
});

describe.skipIf(!hasDatabase)("lookup rate limits", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    deps = await createTestDeps();
    app = createApp(deps);
  });
  afterAll(() => deps?.close());

  const from = (ip: string) =>
    request(app).get("/api/lookup").query({ q: "QQQ999", state: "MO" }).set("X-Forwarded-For", ip);

  it("returns 429 on the 11th lookup in a minute, with Retry-After", async () => {
    for (let i = 1; i <= 10; i++) expect((await from("203.0.113.1")).status).toBe(200);
    const res = await from("203.0.113.1");
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("rate_limited");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    // Another client is not affected.
    expect((await from("203.0.113.2")).status).toBe(200);
  });

  it("allows lookups again in the next minute, up to 100 a day", async () => {
    const ip = "203.0.113.3";
    const start = deps.now().getTime();
    let ok = 0;
    for (let minute = 0; minute < 11; minute++) {
      deps.setNow(new Date(start + minute * 60_000));
      for (let i = 0; i < 10; i++) if ((await from(ip)).status === 200) ok++;
    }
    expect(ok).toBe(100);
    deps.setNow(new Date(start));
  });
});
