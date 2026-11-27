import { Router } from "express";
import { lookupQuerySchema } from "@pcs/shared";
import type { AppDeps } from "../deps.js";
import { parseOr400 } from "../http/validate.js";
import { lookup } from "./service.js";

/** GET /api/lookup?q=...&state=MO */
export function lookupRouter(deps: AppDeps) {
  const router = Router();

  router.get("/lookup", async (req, res) => {
    const query = parseOr400(
      lookupQuerySchema,
      { q: req.query.q, state: req.query.state || undefined },
      "Enter something to search for.",
    );
    const result = await lookup(deps.pool, query, deps.now());
    res.status(result.status).json(result.body);
  });

  return router;
}
