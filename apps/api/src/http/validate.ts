import type { z } from "zod";
import { HttpError } from "./errors.js";

/** Parse with a shared schema, or throw 400 validation_failed carrying the Zod issues. */
export function parseOr400<S extends z.ZodType>(
  schema: S,
  value: unknown,
  message = "Check the highlighted fields.",
): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "validation_failed", message, parsed.error.issues);
  return parsed.data;
}
