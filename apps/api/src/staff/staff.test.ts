import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { staffCitationSchema } from "@pcs/shared";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";
import { signedIn, testClient, type TestClient } from "../test/client.js";
import { CITATION, PAYER } from "../test/fixtures.js";

describe.skipIf(!hasDatabase)("staff payments and voids", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  let staff: TestClient;
  let guest: TestClient;

  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0 });
    app = createApp(deps);
    staff = await signedIn(app, "staff");
    guest = await testClient(app);
  });
  afterAll(() => deps?.close());

  const record = (citationId: string, reference = "CHK-1001") =>
    staff.post("/api/staff/payments", { citationId, channel: "mail", reference });
  const payOnline = (citationId: string, amountCents: number) =>
    guest
      .post("/api/payments", { citationId, amountCents, payer: PAYER, token: "tok_test" })
      .set("Idempotency-Key", randomUUID());
  const auditFor = async (citationId: string) =>
    (
      await deps.pool.query(
        `SELECT action, outcome FROM audit_log WHERE citation_id = $1 ORDER BY id`,
        [citationId],
      )
    ).rows;
  const reset = (citationId: string) =>
    deps.pool.query(
      `WITH d AS (DELETE FROM audit_log WHERE citation_id = $1),
            p AS (DELETE FROM payments WHERE citation_id = $1)
       UPDATE citations SET status = 'open' WHERE id = $1`,
      [citationId],
    );

  it("finds a citation by ticket number with its payments", async () => {
    const res = await staff.get("/api/staff/citations?ticketNo=t0003-0001");
    expect(res.status).toBe(200);
    const c = staffCitationSchema.parse(res.body);
    expect(c).toMatchObject({ ticketNo: "T00030001", status: "paid" });
    expect(c.vehicle).toEqual({ kind: "plate", value: "XYZ789", state: "IL" });
    expect(c.payments).toEqual([expect.objectContaining({ channel: "online", state: "succeeded" })]);
    expect((await staff.get("/api/staff/citations?ticketNo=T99999999")).status).toBe(404);
  }); // prettier-ignore

  // US3: a clerk records a mailed check; it succeeds at once and is audited.
  it("records a mailed check, marks the citation paid, and audits it", async () => {
    const res = await record(CITATION.abc2);
    expect(res.status).toBe(201);
    expect(res.body.state).toBe("succeeded");
    const c = await staff.get("/api/staff/citations?ticketNo=T00012346");
    expect(c.body.status).toBe("paid");
    expect(c.body.payments[0]).toMatchObject({ channel: "mail", reference: "CHK-1001" });
    expect(await auditFor(CITATION.abc2)).toEqual([
      { action: "record_payment", outcome: "recorded" },
    ]);
  });

  // US3: the citation was paid online first; the clerk gets 409 and the refusal is audited.
  it("refuses to record a payment for a paid citation, and audits the refusal", async () => {
    const res = await record(CITATION.paid, "CHK-2002");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("citation_not_payable");
    const { rows } = await deps.pool.query(
      `SELECT count(*)::int AS n FROM payments WHERE citation_id = $1 AND channel = 'mail'`,
      [CITATION.paid],
    );
    expect(rows[0].n).toBe(0);
    expect(await auditFor(CITATION.paid)).toEqual([
      { action: "record_payment", outcome: "rejected_not_payable" },
    ]);
  });

  it("refuses while an online payment is in progress", async () => {
    expect((await payOnline(CITATION.vin, 7500)).status).toBe(202);
    expect((await record(CITATION.vin)).status).toBe(409);
  });

  // Test T6: an online payment and a staff payment race for one citation.
  it("T6: online and staff racing for one citation: one 2xx, one 409, every time", async () => {
    const winners = { online: 0, staff: 0 };
    for (let round = 0; round < 15; round++) {
      await reset(CITATION.race);
      const [online, clerk] = await Promise.all([
        payOnline(CITATION.race, 4000),
        record(CITATION.race, `CHK-R${round}`),
      ]);
      const ok = [online.status, clerk.status].filter((s) => s === 202 || s === 201);
      expect(ok, `round ${round}`).toHaveLength(1);
      expect([online.status, clerk.status].filter((s) => s === 409)).toHaveLength(1);
      const { rows } = await deps.pool.query(
        `SELECT count(*)::int AS n FROM payments WHERE citation_id = $1`,
        [CITATION.race],
      );
      expect(rows[0].n).toBe(1);
      if (online.status === 202) {
        winners.online++;
        expect(await auditFor(CITATION.race)).toEqual([
          { action: "record_payment", outcome: "rejected_not_payable" },
        ]);
      } else winners.staff++;
    }
    expect(winners.online + winners.staff).toBe(15);
  });

  it("voids a payment, which reopens the citation; a second void is refused and audited", async () => {
    await reset(CITATION.race);
    const paid = await record(CITATION.race, "CHK-V1");
    const id = paid.body.paymentId;
    const voided = await staff.post(`/api/staff/payments/${id}/void`, { reason: "Check bounced" });
    expect(voided.status).toBe(200);
    expect(voided.body).toEqual({ paymentId: id, citationStatus: "open" });

    const view = await guest.get(`/api/citations/${CITATION.race}`);
    expect(view.body.payable).toBe(true);

    const again = await staff.post(`/api/staff/payments/${id}/void`, { reason: "twice" });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("payment_not_voidable");
    expect((await auditFor(CITATION.race)).map((a) => a.outcome)).toEqual([
      "recorded",
      "voided",
      "rejected_not_voidable",
    ]);
  });

  it("refuses to void a payment still processing", async () => {
    const { rows } = await deps.pool.query(
      `SELECT id FROM payments WHERE citation_id = $1 AND state = 'processing'`,
      [CITATION.vin],
    );
    const res = await staff.post(`/api/staff/payments/${rows[0].id}/void`, { reason: "x" });
    expect(res.status).toBe(409);
  });

  it("validates reference and reason", async () => {
    const noRef = await staff.post("/api/staff/payments", {
      citationId: CITATION.abc,
      channel: "walk_in",
      reference: " ",
    });
    expect(noRef.status).toBe(400);
    const noReason = await staff.post(`/api/staff/payments/${randomUUID()}/void`, {});
    expect(noReason.status).toBe(400);
    const missing = await staff.post(`/api/staff/payments/${randomUUID()}/void`, { reason: "x" });
    expect(missing.status).toBe(404);
  });
});
