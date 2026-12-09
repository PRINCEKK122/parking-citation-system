import { Router } from "express";
import { hash, verify } from "@node-rs/argon2";
import {
  registerRequestSchema,
  signInRequestSchema,
  type SessionResponse,
  type SessionUser,
} from "@pcs/shared";
import { audit } from "../audit.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { rateLimit } from "../http/rateLimit.js";
import { parseOr400 } from "../http/validate.js";
import { SESSION_COOKIE, endSession, sessionUser, startSession } from "./session.js";

/** Verified against when the email is unknown, so a miss takes as long as a wrong password. */
let dummyHash: Promise<string> | undefined;

export function authRouter(deps: AppDeps) {
  const router = Router();
  const { pool } = deps;
  dummyHash ??= hash("not-a-real-password-for-timing");

  // Guessing passwords: 10 attempts a minute per client across sign-in and register.
  const limit = rateLimit({
    name: "auth",
    limits: [{ windowSeconds: 60, max: 10 }],
    redis: deps.redis,
    logger: deps.logger,
    now: deps.now,
    message: "Too many attempts. Wait a minute and try again.",
  });

  router.post("/auth/sign-in", limit, async (req, res) => {
    const body = parseOr400(signInRequestSchema, req.body, "Enter your email and password.");
    const { rows } = await pool.query<SessionUser & { password_hash: string }>(
      `SELECT id, email, role, password_hash FROM users WHERE email = $1`,
      [body.email.toLowerCase()],
    );
    const row = rows[0];
    const ok = await verify(row?.password_hash ?? (await dummyHash!), body.password);
    if (!row || !ok) {
      throw new HttpError(401, "unauthorized", "That email and password don't match an account.");
    }
    const user: SessionUser = { id: row.id, email: row.email, role: row.role };
    await startSession(req, user);
    if (user.role === "staff") {
      await audit(pool, { actorUserId: user.id, action: "sign_in", outcome: "ok" });
    }
    res.json({ user } satisfies SessionResponse);
  });

  router.post("/auth/register", limit, async (req, res) => {
    const body = parseOr400(registerRequestSchema, req.body);
    const email = body.email.toLowerCase();
    const passwordHash = await hash(body.password);
    const { rows } = await pool.query<SessionUser>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'resident')
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, role`,
      [email, passwordHash],
    );
    const user = rows[0];
    if (!user) {
      throw new HttpError(
        409,
        "email_taken",
        "An account with this email already exists. Sign in instead.",
      );
    }
    await startSession(req, user);
    res.status(201).json({ user } satisfies SessionResponse);
  });

  router.post("/auth/sign-out", async (req, res) => {
    await endSession(req);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.status(204).end();
  });

  // The CSRF middleware has already set the cookie on this response; nothing else to send.
  router.get("/auth/csrf", (_req, res) => {
    res.status(204).end();
  });

  router.get("/auth/me", (req, res) => {
    res.json({ user: sessionUser(req) } satisfies SessionResponse);
  });

  return router;
}
