import type { RequestHandler } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { HttpError } from "./errors.js";

export interface Limit {
  windowSeconds: number;
  max: number;
}

/**
 * Fixed-window rate limit per client IP, counted in Redis so it holds across API instances.
 * Over any limit → 429 rate_limited with Retry-After. If Redis is unreachable the request is
 * let through and a warning logged: a lookup outage would be worse than briefly unlimited lookups.
 */
export function rateLimit(opts: {
  name: string;
  limits: Limit[];
  redis: Redis;
  logger: Logger;
  now: () => Date;
  message: string;
}): RequestHandler {
  return async (req, res, next) => {
    const client = req.ip ?? "unknown";
    const nowSec = Math.floor(opts.now().getTime() / 1000);
    const windows = opts.limits.map((l) => {
      const index = Math.floor(nowSec / l.windowSeconds);
      return {
        ...l,
        key: `rl:${opts.name}:${l.windowSeconds}:${client}:${index}`,
        resetIn: (index + 1) * l.windowSeconds - nowSec,
      };
    });

    let counts: number[];
    try {
      const multi = opts.redis.multi();
      for (const w of windows) multi.incr(w.key).expire(w.key, w.windowSeconds, "NX");
      const results = (await multi.exec()) ?? [];
      counts = windows.map((_, i) => Number(results[i * 2]?.[1] ?? 0));
    } catch (err) {
      opts.logger.warn({ err: (err as Error).message }, "rate limit unavailable; allowing request");
      next();
      return;
    }

    const over = windows.filter((w, i) => counts[i]! > w.max);
    if (over.length) {
      const retryAfter = Math.max(...over.map((w) => w.resetIn));
      res.setHeader("Retry-After", String(retryAfter));
      next(new HttpError(429, "rate_limited", opts.message, { retryAfterSeconds: retryAfter }));
      return;
    }
    const tightest = windows.reduce((a, w, i) => {
      const left = w.max - counts[i]!;
      return left < a.left ? { left, w } : a;
    }, { left: Infinity, w: windows[0]! }); // prettier-ignore
    res.setHeader("RateLimit-Remaining", String(Math.max(0, tightest.left)));
    next();
  };
}
