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
    deps = await createTestDeps({ seedVehicles: 300 });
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
    [unknownVin(), undefined],
    ["QQQ999", "MO"],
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
