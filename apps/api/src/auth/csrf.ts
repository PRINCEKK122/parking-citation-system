import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { HttpError } from "../http/errors.js";

export const CSRF_COOKIE = "pcs_csrf";
export const CSRF_HEADER = "X-CSRF-Token";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
} // prettier-ignore

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * CSRF protection with a double-submit token, which also covers guests (who have no session):
 *   - every response without the cookie sets pcs_csrf, a random token the page's script can read;
 *   - every unsafe /api request must echo it in X-CSRF-Token. Another site can make the browser
 *     send the cookie but cannot read it, so it cannot set the header.
 * In addition, a request whose Origin header names another site is refused outright. The session
 * cookie is SameSite=Lax as a third layer. Webhooks are exempt: they carry an HMAC signature.
 */
export function csrfProtection(opts: {
  webOrigin: string;
  secure: boolean;
  /** Other trusted origins, e.g. the API's own /docs page in development. */
  extraOrigins?: string[];
}): RequestHandler {
  const allowed = new Set(
    [opts.webOrigin, ...(opts.extraOrigins ?? [])].map((o) => new URL(o).origin),
  );
  return (req, res, next) => {
    let token = readCookie(req.headers.cookie, CSRF_COOKIE);
    if (!token || !/^[\w-]{43}$/.test(token)) {
      token = randomBytes(32).toString("base64url");
      res.cookie(CSRF_COOKIE, token, {
        httpOnly: false,
        sameSite: "lax",
        secure: opts.secure,
        path: "/",
      });
      // The cookie only reaches the browser with this response; this request has no valid
      // header to compare against yet.
      token = "";
    }

    if (SAFE_METHODS.has(req.method) || req.path.startsWith("/api/webhooks/")) {
      next();
      return;
    }

    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) {
      next(new HttpError(403, "forbidden", "Cross-site request refused."));
      return;
    }
    const sent = req.get(CSRF_HEADER);
    if (!token || !sent || !sameToken(sent, token)) {
      next(
        new HttpError(403, "forbidden", "Your session token is missing or stale. Reload the page."),
      );
      return;
    }
    next();
  };
}
