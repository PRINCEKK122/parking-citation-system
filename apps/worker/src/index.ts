import { createServer } from "node:http";
import pg from "pg";
import pino from "pino";
import {
  bullChargeJobs,
  httpGatewayClient,
  startChargeWorker,
  startReconciler,
} from "@pcs/payments";
import { loadConfig } from "./config.js";

/**
 * The charge worker takes payments off the queue and charges them at the gateway (F4); the
 * reconciler, in the same process, settles payments left stuck in processing.
 */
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
const jobs = bullChargeJobs(config.REDIS_URL, config.QUEUE_PREFIX, config.CHARGE_RETRY_DELAY_MS);
const reconciler = startReconciler(
  { pool, gateway, jobs, log },
  {
    intervalMs: config.RECONCILE_INTERVAL_MS,
    staleAfterMs: config.RECONCILE_STALE_MS,
    expireAfterMs: config.PAYMENT_EXPIRE_MS,
  },
);
log.info({ concurrency: config.WORKER_CONCURRENCY }, "charge worker and reconciler started");

// Healthy while the worker is connected to Redis and running.
const health = config.WORKER_HEALTH_PORT
  ? createServer((req, res) => {
      const ok = req.url === "/health" && worker.isRunning();
      res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: ok ? "ok" : "down", service: "worker" }));
    }).listen(config.WORKER_HEALTH_PORT)
  : null;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log.info({ signal }, "shutting down: finishing jobs in progress");
    health?.close();
    void Promise.all([worker.close(), reconciler.stop()])
      .then(() => jobs.close())
      .then(() => pool.end())
      .then(() => process.exit(0));
    setTimeout(() => process.exit(1), 15_000).unref();
  });
}
