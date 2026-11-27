import { defineConfig } from "vitest/config";

// Load the repo's .env (DATABASE_URL, REDIS_URL) when it exists; CI sets them directly.
try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch {
  // No .env: integration tests that need services are skipped.
}

export default defineConfig({
  test: {
    // Integration tests create databases and talk to Redis; give them room.
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
