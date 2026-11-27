import session from "express-session";
import type { Redis } from "ioredis";

/**
 * express-session store on the API's ioredis client. Sessions are JSON under sess:<id>, and
 * expire with the cookie (or after the default TTL), so a stolen cookie stops working on time.
 */
export class IoRedisSessionStore extends session.Store {
  constructor(
    private readonly redis: Redis,
    private readonly defaultTtlSeconds: number,
    private readonly prefix = "sess:",
  ) {
    super();
  }

  private ttl(sess: session.SessionData): number {
    const expires = sess.cookie?.expires;
    if (!expires) return this.defaultTtlSeconds;
    return Math.max(1, Math.ceil((new Date(expires).getTime() - Date.now()) / 1000));
  }

  override get(sid: string, cb: (err: unknown, s?: session.SessionData | null) => void) {
    this.redis.get(this.prefix + sid).then(
      (raw) => cb(null, raw ? (JSON.parse(raw) as session.SessionData) : null),
      (err) => cb(err),
    );
  }

  override set(sid: string, sess: session.SessionData, cb?: (err?: unknown) => void) {
    this.redis.set(this.prefix + sid, JSON.stringify(sess), "EX", this.ttl(sess)).then(
      () => cb?.(),
      (err) => cb?.(err),
    );
  }

  override destroy(sid: string, cb?: (err?: unknown) => void) {
    this.redis.del(this.prefix + sid).then(
      () => cb?.(),
      (err) => cb?.(err),
    );
  }

  override touch(sid: string, sess: session.SessionData, cb?: (err?: unknown) => void) {
    this.redis.expire(this.prefix + sid, this.ttl(sess)).then(
      () => cb?.(),
      (err) => cb?.(err),
    );
  }
}
