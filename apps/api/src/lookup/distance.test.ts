import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PLATE_RULE, changedPositions, pickNearMatch, weightedDistance } from "./distance.js";

/** Plain Levenshtein, as an upper bound for the weighted distance. */
function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
} // prettier-ignore

// 15 hand-checked cases: [typed, candidate, distance, changed positions in candidate].
const HAND_CASES: Array<[string, string, number, number[]]> = [
  ["ABC1234", "ABC1234", 0, []],
  ["A8C1234", "ABC1234", 0.25, [1]], // 8 misread for B
  ["1HGCM82633A0O4352", "1HGCM82633A004352", 0.25, [12]], // O typed in a VIN
  ["0BC1234", "OBC1234", 0.25, [0]], // zero for O
  ["XYZ789", "XY2789", 0.25, [2]], // Z for 2
  ["ACB1234", "ABC1234", 0.5, [1, 2]], // adjacent swap
  ["ABC1243", "ABC1234", 0.5, [5, 6]], // swap at the end
  ["ABC124", "ABC1234", 1, [5]], // the 3 left out
  ["ABC12345", "ABC1234", 1, [6]], // an extra character typed
  ["ABC1734", "ABC1234", 1, [4]], // an unrelated wrong digit
  ["RACE00I", "RACE001", 0.25, [6]], // I for 1
  ["5BC1Z34", "SBC1234", 0.5, [0, 4]], // two misreads
  ["ABD1234", "ABC1234", 1, [2]], // D and C do not look alike
  ["QBC1234", "OBC1234", 0.25, [0]], // Q and O
  ["ZZZ", "ABC", 3, [0, 1, 2]], // nothing in common
];

describe("weightedDistance and changedPositions", () => {
  it.each(HAND_CASES)("%s → %s costs %s", (typed, candidate, distance, changed) => {
    expect(weightedDistance(typed, candidate)).toBe(distance);
    expect(changedPositions(typed, candidate)).toEqual(changed);
  });

  const plateish = fc.string({
    unit: fc.constantFrom(..."ABC0O1I8B5S2Z".split("")),
    minLength: 0,
    maxLength: 8,
  });

  it("is zero exactly for identical strings", () => {
    fc.assert(fc.property(plateish, plateish, (a, b) => (weightedDistance(a, b) === 0) === (a === b)));
  }); // prettier-ignore

  it("is symmetric", () => {
    fc.assert(fc.property(plateish, plateish, (a, b) => weightedDistance(a, b) === weightedDistance(b, a)));
  }); // prettier-ignore

  it("never exceeds plain Levenshtein distance, and is at least the length difference", () => {
    fc.assert(
      fc.property(plateish, plateish, (a, b) => {
        const d = weightedDistance(a, b);
        return d <= levenshtein(a, b) && d >= Math.abs(a.length - b.length);
      }),
    );
  });

  it("marks only positions inside the candidate, and some position whenever they differ", () => {
    fc.assert(
      fc.property(plateish, plateish.filter((s) => s.length > 0), (a, b) => {
        const p = changedPositions(a, b);
        return p.every((i) => i >= 0 && i < b.length) && (a === b) === (p.length === 0);
      }),
    );
  }); // prettier-ignore
});

describe("pickNearMatch (unique-and-margin rule)", () => {
  it("suggests the one close candidate", () => {
    expect(pickNearMatch("A8C1234", ["ABC1234", "XYZ9999"], PLATE_RULE)).toEqual({
      suggestion: "ABC1234",
      changedPositions: [1],
      distance: 0.25,
    });
  });

  it("suggests nothing when two candidates are about as close", () => {
    expect(pickNearMatch("ABC1234", ["ABC1235", "ABC1236"], PLATE_RULE)).toBeNull();
    expect(pickNearMatch("A8C1234", ["ABC1234", "A8C1Z34"], PLATE_RULE)).toBeNull();
  });

  it("suggests nothing when the closest is too far", () => {
    expect(pickNearMatch("ABC12", ["ABC1234"], PLATE_RULE)).toBeNull();
  });

  it("keeps the margin: a clear winner beats a distant runner-up", () => {
    expect(pickNearMatch("A8C1234", ["ABC1234", "ABC1239"], PLATE_RULE)?.suggestion).toBe(
      "ABC1234",
    );
  });
});
