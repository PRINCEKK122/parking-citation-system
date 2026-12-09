/**
 * Confusion-weighted Damerau–Levenshtein distance (optimal string alignment), for ranking
 * near-match candidates (F1). Plain edits cost 1. Swapping two adjacent characters costs 0.5,
 * because it is the most common typing slip. Substituting characters that look alike on a
 * plate or a ticket (0/O, 1/I, 8/B, ...) costs 0.25, because people misread them.
 *
 * Costs are kept as integers (quarters) inside, so there is no floating-point drift.
 */

/** Characters that are easily read as each other. Keep in step with canonical_plate() in SQL. */
export const CONFUSABLE_GROUPS = ["0OQD", "1IL", "5S", "8B", "2Z", "6G", "UV"] as const;

const Q_EDIT = 4; // insert, delete, or substitute unrelated characters
const Q_TRANSPOSE = 2;
const Q_CONFUSE = 1;

const groupOf = new Map<string, number>();
CONFUSABLE_GROUPS.forEach((g, i) => [...g].forEach((ch) => groupOf.set(ch, i)));

export function confusable(a: string, b: string): boolean {
  const ga = groupOf.get(a);
  return a !== b && ga !== undefined && ga === groupOf.get(b);
}

function subCost(a: string, b: string): number {
  if (a === b) return 0;
  return confusable(a, b) ? Q_CONFUSE : Q_EDIT;
}

function table(a: string, b: string): number[][] {
  const d = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) d[i]![0] = i * Q_EDIT;
  for (let j = 0; j <= b.length; j++) d[0]![j] = j * Q_EDIT;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(
        d[i - 1]![j]! + Q_EDIT,
        d[i]![j - 1]! + Q_EDIT,
        d[i - 1]![j - 1]! + subCost(a[i - 1]!, b[j - 1]!),
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1] &&
        a[i - 1] !== a[i - 2]
      ) {
        best = Math.min(best, d[i - 2]![j - 2]! + Q_TRANSPOSE);
      }
      d[i]![j] = best;
    }
  }
  return d;
}

/** Distance from what was typed (a) to a candidate (b). Symmetric. */
export function weightedDistance(a: string, b: string): number {
  return table(a, b)[a.length]![b.length]! / 4;
}

/**
 * Zero-based positions in b that differ from a under the cheapest alignment, for highlighting
 * the suggestion. A character missing from b marks the position where it would have been.
 */
export function changedPositions(a: string, b: string): number[] {
  const d = table(a, b);
  const marked = new Set<number>();
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    const here = d[i]![j]!;
    if (i > 0 && j > 0 && here === d[i - 1]![j - 1]! + subCost(a[i - 1]!, b[j - 1]!)) {
      if (a[i - 1] !== b[j - 1]) marked.add(j - 1);
      i--;
      j--;
    } else if (
      i > 1 &&
      j > 1 &&
      a[i - 1] === b[j - 2] &&
      a[i - 2] === b[j - 1] &&
      a[i - 1] !== a[i - 2] &&
      here === d[i - 2]![j - 2]! + Q_TRANSPOSE
    ) {
      marked.add(j - 1).add(j - 2);
      i -= 2;
      j -= 2;
    } else if (j > 0 && here === d[i]![j - 1]! + Q_EDIT) {
      marked.add(j - 1); // b has a character a lacks
      j--;
    } else {
      marked.add(Math.min(j, b.length - 1)); // a has a character b lacks
      i--;
    }
  }
  return [...marked].filter((p) => p >= 0).sort((x, y) => x - y);
}

export interface NearMatchRule {
  /** The best candidate must be at most this far from the input. */
  maxDistance: number;
  /** ...and at least this much closer than the runner-up, or the match is ambiguous. */
  margin: number;
}

/** Plates: one plain typo, one swap plus a misread, or up to four misread characters. */
export const PLATE_RULE: NearMatchRule = { maxDistance: 1, margin: 0.5 };
export const VIN_RULE: NearMatchRule = { maxDistance: 1.5, margin: 0.5 };

/**
 * The unique-and-margin rule: suggest a candidate only when it is close and clearly the
 * closest. Two equally plausible candidates give no suggestion, so a near match never
 * guesses between two people's vehicles.
 */
export function pickNearMatch(
  typed: string,
  candidates: readonly string[],
  rule: NearMatchRule,
): { suggestion: string; changedPositions: number[]; distance: number } | null {
  const scored = [...new Set(candidates)]
    .filter((c) => c !== typed)
    .map((c) => ({ c, d: weightedDistance(typed, c) }))
    .sort((x, y) => x.d - y.d || x.c.localeCompare(y.c));
  const best = scored[0];
  if (!best || best.d > rule.maxDistance) return null;
  const second = scored[1];
  if (second && second.d - best.d < rule.margin) return null;
  return {
    suggestion: best.c,
    changedPositions: changedPositions(typed, best.c),
    distance: best.d,
  };
}
