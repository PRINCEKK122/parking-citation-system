import {
  classifyIdentifier,
  type LookupResponse,
  type MatchedIdentifier,
  type StateCode,
} from "@pcs/shared";
import type { Pool } from "../db/pool.js";
import { findByTicket, openForVehicle, toSummary } from "../citations/repo.js";

/**
 * Lookup (feature F1). Five distinct outcomes, never one catch-all "No Tickets Found":
 *
 *   invalid_format      the input cannot be a ticket, plate or VIN (sent with 422)
 *   found               a vehicle or ticket on file with open citations
 *   no_open_citations   on file, but nothing is owed
 *   near_match          not on file, but one identifier on file is a likely typo of it
 *   unknown_identifier  not on file and no likely typo
 */

export interface LookupResult {
  status: 200 | 422;
  body: LookupResponse;
}

/** Finds a likely typo for an identifier that is not on file (card S2-06). */
export type NearMatchFinder = (
  identifier: MatchedIdentifier,
) => Promise<{ suggestion: string; changedPositions: number[] } | null>;

const noNearMatch: NearMatchFinder = async () => null;

export async function lookup(
  pool: Pool,
  input: { q: string; state?: StateCode | undefined },
  now: Date,
  findNearMatch: NearMatchFinder = noNearMatch,
): Promise<LookupResult> {
  const id = classifyIdentifier(input.q, input.state);
  if (!id.ok) return { status: 422, body: { outcome: "invalid_format", reason: id.reason } };

  const identifier: MatchedIdentifier =
    id.kind === "plate"
      ? { kind: "plate", value: id.value, state: id.state }
      : { kind: id.kind, value: id.value };

  if (id.kind === "ticket") {
    const c = await findByTicket(pool, id.value);
    if (c) {
      return c.status === "open"
        ? ok({ outcome: "found", identifier, citations: [toSummary(c, now)] })
        : ok({ outcome: "no_open_citations", identifier });
    }
  } else {
    const { rows } = await pool.query<{ id: string }>(
      id.kind === "vin"
        ? `SELECT id FROM vehicles WHERE vin = $1`
        : `SELECT id FROM vehicles WHERE plate_state = $2 AND plate_norm = $1`,
      id.kind === "vin" ? [id.value] : [id.value, id.state],
    );
    const vehicle = rows[0];
    if (vehicle) {
      const open = await openForVehicle(pool, vehicle.id);
      return open.length
        ? ok({ outcome: "found", identifier, citations: open.map((c) => toSummary(c, now)) })
        : ok({ outcome: "no_open_citations", identifier });
    }
  }

  const near = await findNearMatch(identifier);
  if (near) return ok({ outcome: "near_match", identifier, ...near });
  return ok({ outcome: "unknown_identifier", identifier });
}

const ok = (body: LookupResponse): LookupResult => ({ status: 200, body });
