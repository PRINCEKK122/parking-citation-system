import { randomBytes, timingSafeEqual } from "node:crypto";
import express, { type RequestHandler, type Response } from "express";
import {
  TEST_CARDS,
  chargeRequestSchema,
  tokenizeRequestSchema,
  type Charge,
  type TestCardOutcome,
  type WebhookEvent,
} from "@pcs/shared";
import { signWebhook } from "@pcs/shared/webhook-signature";
import type { GatewayConfig } from "./config.js";
import { FAULT_KINDS, FaultInjector, type FaultKind } from "./faults.js";

/**
 * A simulated card processor, run as its own service so the API meets the same failures a
 * real one causes (F4, M2): tokens for test cards, idempotent charges, a ledger, signed
 * webhooks, and seeded faults. State is in memory; restarting the gateway clears it.
 */

const IDEMPOTENCY_HEADER = "idempotency-key";

interface TokenRecord {
  outcome: TestCardOutcome;
  last4: string;
  usedBy: string | null;
}

export type Deliver = (event: WebhookEvent) => Promise<void>;

export interface GatewayOptions {
  config: GatewayConfig;
  /** Sends a webhook; defaults to a signed POST with retries. Tests capture events instead. */
  deliver?: Deliver;
  log?: (msg: string, extra?: object) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const id = (prefix: string) => `${prefix}_${randomBytes(12).toString("hex")}`;

/** POST the event, signed, retrying failed deliveries a few times like a real gateway. */
export function httpDeliver(config: GatewayConfig, log: GatewayOptions["log"]): Deliver {
  return async (event) => {
    const body = JSON.stringify(event);
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const res = await fetch(config.WEBHOOK_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Gateway-Signature": signWebhook(config.WEBHOOK_HMAC_SECRET, body),
          },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) return;
        log?.("webhook rejected", { event: event.id, status: res.status, attempt });
        if (res.status < 500) return; // the API refused it on purpose; retrying will not help
      } catch (err) {
        log?.("webhook delivery failed", { event: event.id, attempt, err: String(err) });
      }
      await sleep(500 * 2 ** attempt);
    }
  };
}

export function createGateway({ config, deliver, log }: GatewayOptions) {
  const send = deliver ?? httpDeliver(config, log);
  const tokens = new Map<string, TokenRecord>();
  /** The ledger: one charge per idempotency key. */
  const charges = new Map<string, Charge>();
  const faults = new FaultInjector(config.GATEWAY_FAULT_RATE, config.GATEWAY_SEED);
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  const emit = (type: WebhookEvent["type"], charge: Charge, times = 1) => {
    const event: WebhookEvent = {
      id: id("evt"),
      type,
      created: Math.floor(Date.now() / 1000),
      data: { ...charge },
    };
    for (let i = 0; i < times; i++) void send(event).catch(() => {});
  };

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));

  // ---------- Browser-facing: tokenize a test card (CORS for the web origin) ----------
  const allowedOrigin = new URL(config.WEB_ORIGIN).origin;
  app.use("/v1/tokens", (req, res, next) => {
    if (req.headers.origin === allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.post("/v1/tokens", (req, res) => {
    const body = tokenizeRequestSchema.safeParse(req.body);
    const card = body.success ? TEST_CARDS.find((c) => c.number === body.data.number) : undefined;
    if (!body.success || !card) {
      res.status(400).json({ error: "invalid_card" });
      return;
    }
    const now = new Date();
    const { expYear, expMonth } = body.data;
    if (expYear < now.getFullYear() || (expYear === now.getFullYear() && expMonth < now.getMonth() + 1)) {
      res.status(400).json({ error: "expired_card" });
      return;
    } // prettier-ignore
    const token = id("tok");
    tokens.set(token, { outcome: card.outcome, last4: card.number.slice(-4), usedBy: null });
    res.json({ token });
  });

  // ---------- Server-facing: secret key required ----------
  const key = Buffer.from(`Bearer ${config.GATEWAY_API_KEY}`);
  const requireKey: RequestHandler = (req, res, next) => {
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== key.length || !timingSafeEqual(given, key)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  };
  app.use(["/v1/charges", "/v1/ledger", "/v1/admin"], requireKey);

  const replyWith = (res: Response, charge: Charge) =>
    res
      .status(charge.status === "succeeded" ? 200 : charge.status === "pending" ? 202 : 402)
      .json(charge);

  /** Create the charge for a new key, or return null if the card's processor is "down". */
  function processCharge(key: string, token: TokenRecord, amountCents: number): Charge | null {
    if (token.outcome === "gateway_error") return null;
    const charge: Charge = {
      id: id("ch"),
      idempotencyKey: key,
      amountCents,
      status:
        token.outcome === "succeeds"
          ? "succeeded"
          : token.outcome === "slow"
            ? "pending"
            : "failed",
      failureCode: token.outcome === "declined" ? "card_declined" : null,
      createdAt: new Date().toISOString(),
    };
    charges.set(key, charge);
    token.usedBy = key;
    return charge;
  }

  function announce(charge: Charge, fault: FaultKind | null) {
    const times = fault === "duplicate_webhook" ? 2 : 1;
    if (charge.status === "pending") {
      emit("charge.pending", charge, times);
      later(config.SLOW_SETTLE_MS, () => {
        charge.status = "succeeded";
        emit("charge.succeeded", charge, times);
      });
      return;
    }
    emit(charge.status === "succeeded" ? "charge.succeeded" : "charge.failed", charge, times);
    if (fault === "out_of_order_webhook") {
      // A stale event arrives after the final one; the API must not move backwards.
      later(200, () => emit("charge.pending", { ...charge, status: "pending" }));
    }
  }

  app.post("/v1/charges", async (req, res) => {
    const idemKey = req.get(IDEMPOTENCY_HEADER);
    const body = chargeRequestSchema.safeParse(req.body);
    if (!idemKey || idemKey.length > 255 || !body.success) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }

    const fault = faults.next();
    if (fault) log?.("fault injected", { fault, idempotencyKey: idemKey });
    if (fault === "delay") await sleep(faults.delayMs(config.FAULT_DELAY_MAX_MS));
    if (fault === "error_500") {
      res.status(500).json({ error: "gateway_unavailable" });
      return;
    }

    let charge = charges.get(idemKey);
    if (!charge) {
      const token = tokens.get(body.data.token);
      if (!token) {
        res.status(400).json({ error: "invalid_token" });
        return;
      }
      if (token.usedBy) {
        res.status(409).json({ error: "token_used" });
        return;
      }
      const created = processCharge(idemKey, token, body.data.amountCents);
      if (!created) {
        res.status(502).json({ error: "processor_error" });
        return;
      }
      charge = created;
      announce(charge, fault);
    }

    if (fault === "error_after_charge") {
      res.status(500).json({ error: "gateway_unavailable" });
      return;
    }
    if (fault === "timeout") {
      // Hold the response far past any client timeout, then drop the connection.
      later(config.FAULT_TIMEOUT_MS, () => res.socket?.destroy());
      return;
    }
    replyWith(res, charge);
  });

  /** Look a charge up by idempotency key: the reconciler's question "did this get charged?". */
  app.get("/v1/charges", (req, res) => {
    const k = typeof req.query.idempotency_key === "string" ? req.query.idempotency_key : "";
    const charge = charges.get(k);
    if (!charge) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(charge);
  });

  app.get("/v1/ledger", (_req, res) => {
    res.json([...charges.values()]);
  });

  // ---------- Admin, for tests and evaluation runs ----------
  app.get("/v1/admin/stats", (_req, res) => {
    res.json({ ...faults.stats, rate: faults.rate, forced: faults.forced, charges: charges.size });
  });

  app.post("/v1/admin/config", (req, res) => {
    const { faultRate, seed, forceFault } = req.body ?? {};
    if (faultRate !== undefined) {
      if (typeof faultRate !== "number" || faultRate < 0 || faultRate > 1) {
        res.status(400).json({ error: "faultRate must be between 0 and 1" });
        return;
      }
      faults.rate = faultRate;
    }
    if (seed !== undefined) faults.reseed(Number(seed));
    if (forceFault !== undefined) {
      if (forceFault !== null && !FAULT_KINDS.includes(forceFault)) {
        res.status(400).json({ error: `forceFault must be one of ${FAULT_KINDS.join(", ")}` });
        return;
      }
      faults.forced = forceFault;
    }
    res.json({ rate: faults.rate, forced: faults.forced });
  });

  app.post("/v1/admin/reset", (_req, res) => {
    tokens.clear();
    charges.clear();
    faults.reseed(config.GATEWAY_SEED);
    faults.rate = config.GATEWAY_FAULT_RATE;
    faults.forced = null;
    res.status(204).end();
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "gateway" });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  return {
    app,
    charges,
    faults,
    /** Cancel pending settle and stale-webhook timers (tests, shutdown). */
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
