import { Router } from "express";
import { lookupQuerySchema } from "@pcs/shared";
import type { AppDeps } from "../deps.js";
import { rateLimit } from "../http/rateLimit.js";
import { parseOr400 } from "../http/validate.js";
import { dbNearMatchFinder } from "./nearMatch.js";
import { lookup } from "./service.js";

/** GET /api/lookup?q=...&state=MO */
export function lookupRouter(deps: AppDeps) {
  const router = Router();
  const findNearMatch = dbNearMatchFinder(deps.pool);

  router.get(
    "/lookup",
    rateLimit({
      name: "lookup",
      limits: [
        { windowSeconds: 60, max: deps.config.LOOKUP_LIMIT_PER_MINUTE },
        { windowSeconds: 86_400, max: deps.config.LOOKUP_LIMIT_PER_DAY },
      ],
      redis: deps.redis,
      logger: deps.logger,
      now: deps.now,
      message: "Too many searches. Wait a minute and try again.",
    }),
    async (req, res) => {
      const query = parseOr400(
        lookupQuerySchema,
        { q: req.query.q, state: req.query.state || undefined },
        "Enter something to search for.",
      );
      const result = await lookup(deps.pool, query, deps.now(), findNearMatch);
      res.status(result.status).json(result.body);
    },
  );

  return router;
}
