import pg from "pg";
import pino from "pino";
import { httpGatewayClient, startChargeWorker } from "@pcs/payments";
import { loadConfig } from "./config.js";

/** The charge worker: takes payments off the queue and charges them at the gateway (F4). */
const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL, base: { service: "worker" } });
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.WORKER_CONCURRENCY + 2,
});
pool.on("error", (err) => log.error({ err }, "idle database client error"));
const gateway = httpGatewayClient({
  baseUrl: config.GATEWAY_URL,
  apiKey: config.GATEWAY_API_KEY,
  timeoutMs: config.GATEWAY_TIMEOUT_MS,
});

const worker = startChargeWorker({
  redisUrl: config.REDIS_URL,
  prefix: config.QUEUE_PREFIX,
  concurrency: config.WORKER_CONCURRENCY,
  deps: { pool, gateway, log },
});
log.info({ concurrency: config.WORKER_CONCURRENCY }, "charge worker started");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log.info({ signal }, "shutting down: finishing jobs in progress");
    void worker
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
    setTimeout(() => process.exit(1), 15_000).unref();
  });
}
