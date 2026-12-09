import type { Pool } from "../db/pool.js";
import { PLATE_RULE, VIN_RULE, pickNearMatch } from "./distance.js";
import type { NearMatchFinder } from "./service.js";

/** At most this many candidates are scored per lookup. */
const CANDIDATES = 20;

/**
 * Near-match candidates come from Postgres, scoring from TypeScript:
 *   1. pg_trgm: identifiers with trigram similarity ≥ 0.3 (the default threshold of `%`),
 *      best 20, using the GIN index;
 *   2. for plates, also those equal after folding look-alike characters (canonical_plate),
 *      which trigrams can miss on short plates;
 *   3. for plates, also those with the same characters in another order (plate_anagram_key):
 *      a swap breaks most trigrams of a short plate, so (1) misses it (evaluation M1).
 * Then pickNearMatch applies the weighted distance and the unique-and-margin rule.
 * Tickets get no near match: ticket numbers are dense, so a typo is usually someone else's ticket.
 */
export function dbNearMatchFinder(pool: Pool): NearMatchFinder {
  return async (identifier) => {
    if (identifier.kind === "ticket") return null;

    let candidates: string[];
    if (identifier.kind === "plate") {
      const { rows } = await pool.query<{ v: string }>(
        `(SELECT plate_norm AS v FROM vehicles
          WHERE plate_state = $2 AND plate_norm % $1
          ORDER BY similarity(plate_norm, $1) DESC, plate_norm
          LIMIT ${CANDIDATES})
         UNION
         (SELECT plate_norm FROM vehicles
          WHERE plate_state = $2 AND canonical_plate(plate_norm) = canonical_plate($1)
          LIMIT ${CANDIDATES})
         UNION
         (SELECT plate_norm FROM vehicles
          WHERE plate_state = $2 AND plate_anagram_key(plate_norm) = plate_anagram_key($1)
          LIMIT ${CANDIDATES})`,
        [identifier.value, identifier.state],
      );
      candidates = rows.map((r) => r.v);
    } else {
      const { rows } = await pool.query<{ v: string }>(
        `SELECT vin AS v FROM vehicles WHERE vin % $1
         ORDER BY similarity(vin, $1) DESC, vin LIMIT ${CANDIDATES}`,
        [identifier.value],
      );
      candidates = rows.map((r) => r.v);
    }

    const match = pickNearMatch(
      identifier.value,
      candidates,
      identifier.kind === "plate" ? PLATE_RULE : VIN_RULE,
    );
    return match && { suggestion: match.suggestion, changedPositions: match.changedPositions };
  };
}
