import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import type { AppDeps } from "./deps.js";
import { createLogger } from "./logger.js";
import { hasDatabase } from "./test/db.js";
import { createTestDeps, type TestDeps } from "./test/deps.js";

/** Dependencies whose every call fails, as when Postgres and Redis are both unreachable. */
function brokenDeps(): AppDeps {
  const config = loadConfig({ NODE_ENV: "test" });
  const down = () => Promise.reject(new Error("connection refused"));
  return {
    config,
    logger: createLogger(config),
    pool: { query: down } as unknown as AppDeps["pool"],
    redis: { ping: down } as unknown as AppDeps["redis"],
    charges: { enqueue: down, close: async () => {} },
    now: () => new Date(),
  };
}

describe("api app without services", () => {
  const app = createApp(brokenDeps());

  it("reports 503 with each dependency's status when they are down", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: "degraded",
      service: "api",
      version: "dev",
      checks: { database: "down", redis: "down" },
    });
  });

  it("returns the JSON error shape for unknown routes", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });

  it("returns JSON 400 for a malformed JSON body", async () => {
    const res = await request(app).post("/nope").set("Content-Type", "application/json").send("{");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_failed");
  });

  it("makes a request id, or keeps a well-formed one", async () => {
    const made = await request(app).get("/nope");
    expect(made.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    const kept = await request(app).get("/nope").set("X-Request-Id", "abc-123");
    expect(kept.headers["x-request-id"]).toBe("abc-123");
    const replaced = await request(app).get("/nope").set("X-Request-Id", "bad id <script>");
    expect(replaced.headers["x-request-id"]).not.toBe("bad id <script>");
  });
});

describe.skipIf(!hasDatabase)("api app with services", () => {
  let deps: TestDeps;
  beforeAll(async () => {
    deps = await createTestDeps();
  });
  afterAll(() => deps?.close());

  it("reports database and Redis as ok", async () => {
    const res = await request(createApp(deps)).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      service: "api",
      version: "dev",
      checks: { database: "ok", redis: "ok" },
    });
  });
});
