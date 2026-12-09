import { randomUUID } from "node:crypto";
import express from "express";
import { pinoHttp } from "pino-http";
import { accountRouter } from "./account/routes.js";
import { csrfProtection } from "./auth/csrf.js";
import { enforcePolicy } from "./auth/policy.js";
import { authRouter } from "./auth/routes.js";
import { sessionMiddleware } from "./auth/session.js";
import type { AppDeps } from "./deps.js";
import { docsRouter } from "./docs/routes.js";
import { errorHandler, notFound } from "./http/errors.js";
import { lookupRouter } from "./lookup/routes.js";
import { paymentsRouter } from "./payments/routes.js";
import { staffRouter } from "./staff/routes.js";
import { webhooksRouter } from "./webhooks/routes.js";

const REQUEST_ID_HEADER = "X-Request-Id";
const SAFE_REQUEST_ID = /^[\w.-]{1,64}$/;

/** Resolve within ms, or reject: a health check must not hang when a dependency does. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms).unref()),
  ]);
}

/** App factory, so tests can create an app without opening a port. */
export function createApp(deps: AppDeps) {
  const { pool, redis, logger } = deps;
  const app = express();
  app.disable("x-powered-by");
  // One reverse proxy (Caddy) sits in front in deployment; trust it for the client IP.
  app.set("trust proxy", 1);

  // Request IDs: keep a well-formed one from the proxy, otherwise make one; echo it back.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers[REQUEST_ID_HEADER.toLowerCase()];
        const id =
          typeof incoming === "string" && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader(REQUEST_ID_HEADER, id);
        return id;
      },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
      autoLogging: { ignore: (req) => req.url === "/health" },
    }),
  );
  app.use(
    express.json({
      limit: "32kb",
      // Webhook signatures cover the exact bytes sent, so keep them for that route.
      verify: (req, _res, buf) => {
        if (req.url?.startsWith("/api/webhooks/")) req.rawBody = buf.toString("utf8");
      },
    }),
  );

  app.get("/health", async (_req, res) => {
    const [database, cache] = await Promise.allSettled([
      withTimeout(pool.query("SELECT 1"), 1_000),
      withTimeout(redis.ping(), 1_000),
    ]);
    const checks = {
      database: database.status === "fulfilled" ? "ok" : "down",
      redis: cache.status === "fulfilled" ? "ok" : "down",
    } as const;
    const healthy = checks.database === "ok" && checks.redis === "ok";
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "degraded",
      service: "api",
      version: deps.config.APP_VERSION,
      checks,
    });
  });

  // Security layers for /api, in order: CSRF token and origin, session, then the policy table.
  app.use(
    csrfProtection({
      webOrigin: deps.config.WEB_ORIGIN,
      secure: deps.config.NODE_ENV === "production",
      // Swagger UI's "Try it out" posts from the API's own origin; allowed outside production.
      extraOrigins:
        deps.config.NODE_ENV === "production" ? [] : [`http://localhost:${deps.config.API_PORT}`],
    }),
  );
  app.use(sessionMiddleware(deps));
  app.use(enforcePolicy);

  app.use("/api", lookupRouter(deps));
  app.use("/api", authRouter(deps));
  app.use("/api", accountRouter(deps));
  app.use("/api", paymentsRouter(deps));
  app.use("/api", staffRouter(deps));
  app.use("/api", webhooksRouter(deps));
  app.use(docsRouter(deps));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
