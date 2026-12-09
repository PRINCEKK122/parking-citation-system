import type { Request, RequestHandler } from "express";
import session from "express-session";
import type { SessionUser } from "@pcs/shared";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { IoRedisSessionStore } from "./sessionStore.js";

declare module "express-session" {
  interface SessionData {
    user?: SessionUser;
  }
}

export const SESSION_COOKIE = "pcs_sid";
const SESSION_HOURS = 8;

/** Sessions in Redis; the cookie is HttpOnly, SameSite=Lax, and Secure in production. */
export function sessionMiddleware(deps: AppDeps): RequestHandler {
  const secure = deps.config.NODE_ENV === "production";
  return session({
    name: SESSION_COOKIE,
    secret: deps.config.SESSION_SECRET,
    store: new IoRedisSessionStore(deps.redis, SESSION_HOURS * 3600),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    proxy: true,
    cookie: { httpOnly: true, sameSite: "lax", secure, maxAge: SESSION_HOURS * 3600 * 1000 },
  });
}

/** Start a fresh session for this user: a new id on sign-in prevents session fixation. */
export function startSession(req: Request, user: SessionUser): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.user = user;
      req.session.save((e) => (e ? reject(e) : resolve()));
    });
  });
}

export function endSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) =>
    req.session ? req.session.destroy((err) => (err ? reject(err) : resolve())) : resolve(),
  );
}

/** The signed-in user. Use only behind a policy rule that excludes guests. */
export function sessionUser(req: Request): SessionUser {
  const user = req.session.user;
  if (!user) throw new HttpError(401, "unauthorized", "Sign in to continue.");
  return user;
}
