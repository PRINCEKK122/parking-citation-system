import { defineConfig, devices } from "@playwright/test";

/**
 * Full-stack end-to-end tests (card S2-14): the production web build with mocks off, the real
 * API, gateway and worker, Postgres and Redis. The API's start command first creates, migrates
 * and seeds its own database (pcs_e2e), so a run never touches development data. Every server
 * uses its own port, so this can run next to the dev servers.
 */
try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch {
  // CI sets DATABASE_URL and REDIS_URL directly.
}

const CI = Boolean(process.env.CI);
const PORTS = { web: 4174, api: 4010, gateway: 4110, worker: 4210 };
const db = new URL(
  process.env.DATABASE_URL ?? "postgres://pcs:pcs_dev_password@localhost:5432/pcs",
);
db.pathname = "/pcs_e2e";

const env = {
  DATABASE_URL: db.href,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  WEB_ORIGIN: `http://localhost:${PORTS.web}`,
  API_PORT: String(PORTS.api),
  GATEWAY_PORT: String(PORTS.gateway),
  GATEWAY_URL: `http://localhost:${PORTS.gateway}`,
  GATEWAY_API_KEY: "e2e-gateway-key",
  WEBHOOK_URL: `http://localhost:${PORTS.api}/api/webhooks/gateway`,
  WEBHOOK_HMAC_SECRET: "e2e-webhook-secret",
  QUEUE_PREFIX: "pcs-e2e",
  WORKER_HEALTH_PORT: String(PORTS.worker),
  GATEWAY_FAULT_RATE: "0",
  SLOW_SETTLE_MS: "2000",
  LOG_LEVEL: "warn",
};

export default defineConfig({
  testDir: "e2e-full",
  // One stack, one database: run tests one at a time.
  workers: 1,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : "list",
  use: { baseURL: `http://localhost:${PORTS.web}`, trace: "retain-on-failure" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "npx tsx src/seed/cli.ts --create-db --vehicles 2000 && npx tsx src/index.ts",
      cwd: "../api",
      url: `http://localhost:${PORTS.api}/health`,
      env,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "npx tsx src/index.ts",
      cwd: "../gateway",
      url: `http://localhost:${PORTS.gateway}/health`,
      env,
      reuseExistingServer: false,
    },
    {
      command: "npx tsx src/index.ts",
      cwd: "../worker",
      url: `http://localhost:${PORTS.worker}/health`,
      env,
      reuseExistingServer: false,
    },
    {
      command: `npx vite build && npx vite preview --port ${PORTS.web} --strictPort`,
      url: `http://localhost:${PORTS.web}`,
      env: {
        VITE_USE_MOCKS: "false",
        VITE_API_URL: `http://localhost:${PORTS.api}`,
        VITE_GATEWAY_URL: `http://localhost:${PORTS.gateway}`,
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
