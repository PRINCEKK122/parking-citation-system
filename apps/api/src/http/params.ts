import { idSchema } from "@pcs/shared";
import { HttpError } from "./errors.js";

/** A route's :id must be a UUID; anything else cannot exist, so it is a 404, not a 500. */
export function idParam(value: unknown, what = "record"): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(404, "not_found", `No such ${what}.`);
  return parsed.data;
}
