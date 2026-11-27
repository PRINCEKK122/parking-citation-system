import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Worker } from "bullmq";
import { createGateway, type Deliver } from "@pcs/gateway";
import { loadConfig as loadGatewayConfig } from "@pcs/gateway/config";
import { httpGatewayClient, startChargeWorker, type GatewayClient } from "@pcs/payments";
import type { TestDeps } from "./deps.js";

const quiet = { info() {}, warn() {}, error() {} };

export interface Pipeline {
  gateway: ReturnType<typeof createGateway>;
  gatewayUrl: string;
  client: GatewayClient;
  worker: Worker | null;
  /** Start (or restart) the charge worker. */
  startWorker(opts?: { lockDurationMs?: number }): Worker;
  tokenize(card?: string): Promise<string>;
  ledger(): Promise<Array<{ id: string; idempotencyKey: string; status: string }>>;
  stop(): Promise<void>;
}

/**
 * The payment pipeline in one process: the real gateway on a random port, the real charge
 * worker on this test run's queue, and the gateway client both use. Webhooks go to `deliver`.
 */
export async function startPipeline(
  deps: TestDeps,
  opts: { gatewayEnv?: NodeJS.ProcessEnv; deliver?: Deliver; clientTimeoutMs?: number } = {},
): Promise<Pipeline> {
  const config = loadGatewayConfig({
    SLOW_SETTLE_MS: "200",
    FAULT_DELAY_MAX_MS: "50",
    FAULT_TIMEOUT_MS: "1000",
    ...opts.gatewayEnv,
  });
  const gateway = createGateway({ config, deliver: opts.deliver ?? (async () => {}) });
  const server: Server = await new Promise((resolve) => {
    const s = gateway.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = httpGatewayClient({
    baseUrl: gatewayUrl,
    apiKey: config.GATEWAY_API_KEY,
    timeoutMs: opts.clientTimeoutMs ?? 400,
  });
  const auth = { Authorization: `Bearer ${config.GATEWAY_API_KEY}` };

  const pipeline: Pipeline = {
    gateway,
    gatewayUrl,
    client,
    worker: null,
    startWorker(o = {}) {
      pipeline.worker = startChargeWorker({
        redisUrl: deps.config.REDIS_URL,
        prefix: deps.queuePrefix,
        concurrency: 5,
        lockDurationMs: o.lockDurationMs,
        deps: { pool: deps.pool, gateway: client, log: quiet },
      });
      return pipeline.worker;
    },
    async tokenize(card = "4242424242424242") {
      const res = await fetch(`${gatewayUrl}/v1/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number: card, expMonth: 12, expYear: 2099, cvc: "123" }),
      });
      return ((await res.json()) as { token: string }).token;
    },
    async ledger() {
      const res = await fetch(`${gatewayUrl}/v1/ledger`, { headers: auth });
      return res.json() as never;
    },
    async stop() {
      await pipeline.worker?.close(true);
      gateway.stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
  return pipeline;
}

/** Poll until check() is true or the time runs out. */
export async function eventually(check: () => Promise<boolean>, ms = 15_000, every = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, every));
  }
  throw new Error(`condition not met within ${ms} ms`);
}
