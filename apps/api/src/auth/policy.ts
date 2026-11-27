import type { RequestHandler } from "express";
import type { UserRole } from "@pcs/shared";
import { HttpError } from "../http/errors.js";

/** Who is asking: a stored role, or a guest with no session. */
export type Actor = UserRole | "guest";
export const ACTORS: readonly Actor[] = ["guest", "resident", "staff"];

export interface PolicyRule {
  method: "GET" | "POST" | "DELETE";
  path: string;
  allow: readonly Actor[];
  /** Authenticated by something other than the session, checked in the handler. */
  authenticatedBy?: "hmac_signature";
}

const EVERYONE: readonly Actor[] = ACTORS;

/**
 * The policy table (F3): every API route and which actors may call it. The middleware denies
 * any /api route that is not listed here, and test T8 checks every row against every actor.
 * Ownership (a resident sees only their own vehicles and payments) is checked in the handlers.
 */
export const POLICY: readonly PolicyRule[] = [
  { method: "GET", path: "/api/lookup", allow: EVERYONE },
  { method: "GET", path: "/api/citations/:id", allow: EVERYONE },
  { method: "POST", path: "/api/payments", allow: EVERYONE },
  { method: "GET", path: "/api/payments/:id", allow: EVERYONE },

  { method: "POST", path: "/api/auth/sign-in", allow: EVERYONE },
  { method: "POST", path: "/api/auth/register", allow: EVERYONE },
  { method: "POST", path: "/api/auth/sign-out", allow: EVERYONE },
  { method: "GET", path: "/api/auth/me", allow: ["resident", "staff"] },
  // Sets the CSRF cookie for a page whose first request would otherwise be a POST.
  { method: "GET", path: "/api/auth/csrf", allow: EVERYONE },

  { method: "GET", path: "/api/me/vehicles", allow: ["resident"] },
  { method: "POST", path: "/api/me/vehicles", allow: ["resident"] },
  { method: "DELETE", path: "/api/me/vehicles/:id", allow: ["resident"] },
  { method: "GET", path: "/api/me/payments", allow: ["resident"] },

  { method: "GET", path: "/api/staff/citations", allow: ["staff"] },
  { method: "POST", path: "/api/staff/payments", allow: ["staff"] },
  { method: "POST", path: "/api/staff/payments/:id/void", allow: ["staff"] },

  // Authenticated by HMAC signature, not by session (card S2-10).
  {
    method: "POST",
    path: "/api/webhooks/gateway",
    allow: EVERYONE,
    authenticatedBy: "hmac_signature",
  },
];

const compiled = POLICY.map((rule) => ({
  rule,
  re: new RegExp(`^${rule.path.replace(/:[a-z]+/gi, "[^/]+")}/?$`),
}));

export function findRule(method: string, path: string): PolicyRule | undefined {
  const m = method === "HEAD" ? "GET" : method;
  return compiled.find((c) => c.rule.method === m && c.re.test(path))?.rule;
}

/** Enforce the table: 401 for a guest who must sign in, 403 for a signed-in wrong role. */
export const enforcePolicy: RequestHandler = (req, _res, next) => {
  if (!req.path.startsWith("/api/")) {
    next();
    return;
  }
  const rule = findRule(req.method, req.path);
  if (!rule) {
    next(new HttpError(404, "not_found", "No such route."));
    return;
  }
  const actor: Actor = req.session?.user?.role ?? "guest";
  if (rule.allow.includes(actor)) {
    next();
    return;
  }
  next(
    actor === "guest"
      ? new HttpError(401, "unauthorized", "Sign in to continue.")
      : new HttpError(403, "forbidden", "You don't have access to this page."),
  );
};
