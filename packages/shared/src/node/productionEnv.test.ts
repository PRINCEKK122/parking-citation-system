import { describe, expect, it } from "vitest";
import { assertProductionEnv, unsafeProductionEnv } from "./productionEnv.js";

const KEYS = ["SESSION_SECRET", "DATABASE_URL"] as const;
const good = {
  NODE_ENV: "production",
  SESSION_SECRET: "4f1c9a0e7b2d4c6e8a1f3b5d7c9e0a2b",
  DATABASE_URL: "postgres://pcs:9c1e7a3b5d@postgres:5432/pcs",
};

describe("production env guard (S3-03)", () => {
  it("accepts explicit real values", () => {
    expect(() => assertProductionEnv("api", good, KEYS)).not.toThrow();
  });

  it.each([
    ["missing", { SESSION_SECRET: undefined }],
    ["empty", { SESSION_SECRET: "  " }],
    ["a dev default", { SESSION_SECRET: "dev-only-session-secret-change-me" }],
    ["an .env.example placeholder", { SESSION_SECRET: "change-me-to-a-long-random-string" }],
    ["the dev database password", { DATABASE_URL: "postgres://pcs:pcs_dev_password@x:5432/pcs" }],
  ])("refuses a value that is %s", (_label, override) => {
    expect(() => assertProductionEnv("api", { ...good, ...override }, KEYS)).toThrow(
      /Invalid api configuration: set a real value for (SESSION_SECRET|DATABASE_URL)/,
    );
  });

  it("names every bad variable at once", () => {
    expect(unsafeProductionEnv({ NODE_ENV: "production" }, KEYS)).toEqual([...KEYS]);
  });

  it("does nothing outside production, so dev defaults keep working", () => {
    expect(() => assertProductionEnv("api", { NODE_ENV: "development" }, KEYS)).not.toThrow();
    expect(() => assertProductionEnv("api", {}, KEYS)).not.toThrow();
  });
});
