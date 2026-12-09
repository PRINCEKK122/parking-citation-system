import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { POLICY } from "../auth/policy.js";
import { loadConfig } from "../config.js";
import type { AppDeps } from "../deps.js";
import { createLogger } from "../logger.js";
import { OPERATIONS, buildOpenApi } from "./openapi.js";

describe("API docs", () => {
  it("documents every route in the policy table", () => {
    const missing = POLICY.map((r) => `${r.method} ${r.path}`).filter((k) => !OPERATIONS[k]);
    expect(missing).toEqual([]);
    const spec = buildOpenApi("http://localhost:4000");
    const ops = Object.values(spec.paths).flatMap((p) => Object.keys(p));
    expect(ops.length).toBe(POLICY.length + 1); // + /health
  });

  it("serves Swagger UI, its assets and the spec", async () => {
    const config = loadConfig({ NODE_ENV: "test" });
    const deps = { config, logger: createLogger(config), now: () => new Date() } as AppDeps;
    const app = createApp(deps);
    const page = await request(app).get("/docs");
    expect(page.status).toBe(200);
    expect(page.text).toContain("swagger-ui-bundle.js");
    expect((await request(app).get("/docs/ui/swagger-ui-bundle.js")).status).toBe(200);
    const spec = await request(app).get("/docs/openapi.json");
    expect(spec.body.openapi).toBe("3.1.0");
    expect(spec.body.paths["/api/payments"].post.requestBody).toBeDefined();
    // Relative, so "Try it out" works behind the proxy, not only on localhost.
    expect(spec.body.servers).toEqual([{ url: "/" }]);
  });
});
