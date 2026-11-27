import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type request from "supertest";
import { paymentHistoryItemSchema, savedVehicleSchema, sessionResponseSchema } from "@pcs/shared";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";
import { DEMO, signedIn, testClient } from "../test/client.js";
import { SESSION_COOKIE } from "./session.js";

const sidOf = (res: request.Response) =>
  ([] as string[])
    .concat(res.headers["set-cookie"] ?? [])
    .find((c) => c.startsWith(`${SESSION_COOKIE}=`))
    ?.split(";")[0];

describe.skipIf(!hasDatabase)("auth, sessions and CSRF", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0 });
    app = createApp(deps);
  });
  afterAll(() => deps?.close());

  describe("sign-in", () => {
    it("signs in, sets an HttpOnly SameSite cookie, and reports the user", async () => {
      const c = await testClient(app);
      const res = await c.post("/api/auth/sign-in", DEMO.resident);
      expect(res.status).toBe(200);
      expect(sessionResponseSchema.parse(res.body).user).toMatchObject({
        email: "resident@example.com",
        role: "resident",
      });
      const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []).join(";");
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect((await c.get("/api/auth/me")).body.user.role).toBe("resident");
    });

    it("accepts the email in any case", async () => {
      const c = await testClient(app);
      const res = await c.post("/api/auth/sign-in", { ...DEMO.staff, email: "STAFF@Example.com" });
      expect(res.status).toBe(200);
    });

    it("gives one message for a wrong password and an unknown email", async () => {
      const c = await testClient(app);
      const wrong = await c.post("/api/auth/sign-in", { ...DEMO.resident, password: "nope" });
      const unknown = await c.post("/api/auth/sign-in", {
        email: "nobody@example.com",
        password: "whatever",
      });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body.error.message).toBe(unknown.body.error.message);
    });

    it("issues a new session id on sign-in (no session fixation)", async () => {
      const c = await testClient(app);
      const a = sidOf(await c.post("/api/auth/sign-in", DEMO.resident));
      const b = sidOf(await c.post("/api/auth/sign-in", DEMO.resident));
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(a).not.toBe(b);
    });

    it("signs out, after which the session is gone", async () => {
      const c = await signedIn(app, "resident");
      expect((await c.post("/api/auth/sign-out")).status).toBe(204);
      expect((await c.get("/api/auth/me")).status).toBe(401);
    });

    it("writes an audit row when staff sign in", async () => {
      await signedIn(app, "staff");
      const { rows } = await deps.pool.query(
        `SELECT a.action, a.outcome FROM audit_log a JOIN users u ON u.id = a.actor_user_id
         WHERE u.email = 'staff@example.com' AND a.action = 'sign_in'`,
      );
      expect(rows.length).toBeGreaterThan(0);
    });

    it("limits sign-in attempts to 10 a minute per client", async () => {
      const c = await testClient(app);
      const bad = { ...DEMO.resident, password: "wrong" };
      for (let i = 0; i < 10; i++)
        expect((await c.post("/api/auth/sign-in", bad)).status).toBe(401);
      expect((await c.post("/api/auth/sign-in", DEMO.resident)).status).toBe(429);
    });
  });

  describe("register", () => {
    it("creates a resident account, signs it in, and refuses a duplicate", async () => {
      const c = await testClient(app);
      const body = { email: "New.Resident@example.com", password: "a-long-password-1" };
      const res = await c.post("/api/auth/register", body);
      expect(res.status).toBe(201);
      expect(res.body.user).toMatchObject({ email: "new.resident@example.com", role: "resident" });
      expect((await c.get("/api/auth/me")).status).toBe(200);

      const again = await (await testClient(app)).post("/api/auth/register", body);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("email_taken");
    });

    it("stores an argon2id hash, never the password", async () => {
      const { rows } = await deps.pool.query(
        `SELECT password_hash FROM users WHERE email = 'new.resident@example.com'`,
      );
      expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
    });

    it("rejects a short password with 400", async () => {
      const c = await testClient(app);
      const res = await c.post("/api/auth/register", { email: "x@example.com", password: "short" });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("validation_failed");
    });
  });

  describe("CSRF", () => {
    it("refuses an unsafe request without the token header", async () => {
      const c = await testClient(app);
      const res = await c.agent
        .post("/api/auth/sign-in")
        .set("X-Forwarded-For", c.ip)
        .send(DEMO.resident);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
    });

    it("refuses a token that does not match the cookie", async () => {
      const c = await testClient(app);
      const res = await c.agent
        .post("/api/auth/sign-in")
        .set("X-Forwarded-For", c.ip)
        .set("X-CSRF-Token", "x".repeat(43))
        .send(DEMO.resident);
      expect(res.status).toBe(403);
    });

    it("refuses a request from another origin even with the token", async () => {
      const c = await testClient(app);
      const res = await c.post("/api/auth/sign-in", DEMO.resident).set("Origin", "https://evil.example");
      expect(res.status).toBe(403);
    }); // prettier-ignore

    it("lets same-origin requests through", async () => {
      const c = await testClient(app);
      const res = await c
        .post("/api/auth/sign-in", DEMO.resident)
        .set("Origin", deps.config.WEB_ORIGIN);
      expect(res.status).toBe(200);
    });
  });

  describe("resident account", () => {
    it("saves, lists and deletes the resident's own vehicles, normalized", async () => {
      const c = await signedIn(app, "resident");
      const saved = await c.post("/api/me/vehicles", {
        nickname: "Work truck",
        identifier: { kind: "plate", value: "xyz-789", state: "IL" },
      });
      expect(saved.status).toBe(201);
      expect(savedVehicleSchema.parse(saved.body).identifier.value).toBe("XYZ789");

      const list = await c.get("/api/me/vehicles");
      expect(list.body.map((v: { nickname: string }) => v.nickname)).toEqual([
        "My car",
        "Work truck",
      ]);
      expect((await c.delete(`/api/me/vehicles/${saved.body.id}`)).status).toBe(204);
      expect((await c.get("/api/me/vehicles")).body).toHaveLength(1);
    });

    it("refuses a saved vehicle lookup would reject", async () => {
      const c = await signedIn(app, "resident");
      const res = await c.post("/api/me/vehicles", {
        nickname: "Bad VIN",
        identifier: { kind: "vin", value: "1HGCM82643A004352" },
      });
      expect(res.status).toBe(400);
    });

    it("cannot delete another resident's vehicle", async () => {
      const other = await testClient(app);
      await other.post("/api/auth/register", {
        email: "other@example.com",
        password: "another-long-password",
      });
      const mine = await (await signedIn(app, "resident")).get("/api/me/vehicles");
      const res = await other.delete(`/api/me/vehicles/${mine.body[0].id}`);
      expect(res.status).toBe(404);
      expect((await other.get("/api/me/vehicles")).body).toEqual([]);
      expect((await other.get("/api/me/payments")).body).toEqual([]);
    });

    it("shows the resident's payment history", async () => {
      const c = await signedIn(app, "resident");
      const res = await c.get("/api/me/payments");
      expect(res.status).toBe(200);
      const items = res.body.map((x: unknown) => paymentHistoryItemSchema.parse(x));
      expect(items).toEqual([expect.objectContaining({ ticketNo: "T00030001", state: "succeeded" })]);
    }); // prettier-ignore
  });
});
