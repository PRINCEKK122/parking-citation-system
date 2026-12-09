import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { hasDatabase } from "../test/db.js";
import { createTestDeps, type TestDeps } from "../test/deps.js";
import { signedIn, testClient, type TestClient } from "../test/client.js";
import { ACTORS, POLICY, findRule, type Actor } from "./policy.js";

describe("policy table", () => {
  it("matches concrete paths to their rule", () => {
    expect(findRule("GET", "/api/payments/abc")?.path).toBe("/api/payments/:id");
    expect(findRule("POST", "/api/staff/payments/abc/void")?.path).toBe(
      "/api/staff/payments/:id/void",
    );
    expect(findRule("GET", "/api/staff/payments")).toBeUndefined();
    expect(findRule("DELETE", "/api/lookup")).toBeUndefined();
  });

  it("lists each method and path once", () => {
    const keys = POLICY.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// Test T8: a matrix generated from the policy table, every route against every actor.
describe.skipIf(!hasDatabase)("T8 role × route matrix", () => {
  let deps: TestDeps;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    deps = await createTestDeps({ seedVehicles: 0 });
    app = createApp(deps);
  });
  afterAll(() => deps?.close());

  const clientFor = (actor: Actor): Promise<TestClient> =>
    actor === "guest" ? testClient(app) : signedIn(app, actor);

  const cases = POLICY.flatMap((rule) => ACTORS.map((actor) => ({ rule, actor })));

  it.each(cases.map((c) => [c.rule.method, c.rule.path, c.actor, c] as const))(
    "%s %s as %s",
    async (_m, _p, _a, { rule, actor }) => {
      // A fresh client per case: sign-out in one case must not leak into the next.
      const c = await clientFor(actor);
      const path = rule.path.replace(/:[a-z]+/gi, randomUUID());
      const res = await c.send(rule.method, path, {});
      if (rule.authenticatedBy === "hmac_signature") {
        // The policy lets every actor through to the handler, which wants a signature instead.
        expect(res.status).toBe(401);
        expect(res.body.error.message).toBe("Invalid webhook signature.");
      } else if (rule.allow.includes(actor)) {
        expect([401, 403], `${actor} should reach ${rule.method} ${rule.path}`).not.toContain(
          res.status,
        );
      } else {
        expect(res.status).toBe(actor === "guest" ? 401 : 403);
        expect(res.body.error.code).toBe(actor === "guest" ? "unauthorized" : "forbidden");
      }
    },
  );

  it("returns 404 for an /api route missing from the table", async () => {
    const c = await signedIn(app, "staff");
    expect((await c.get("/api/staff/everything")).status).toBe(404);
  });
});
