import { describe, expect, it } from "vitest";
import { quoteFee } from "./fees.js";

const steps = [
  { afterDays: 60, addCents: 1500 },
  { afterDays: 30, addCents: 1500 },
];
const issued = new Date("2026-10-01T12:00:00Z");
const days = (n: number) => new Date(issued.getTime() + n * 86_400_000);

describe("quoteFee", () => {
  it("charges the base fine before the first step", () => {
    expect(quoteFee(4000, steps, issued, days(29))).toEqual({
      baseCents: 4000,
      lateFeeCents: 0,
      amountCents: 4000,
      nextIncreaseAt: days(30),
    });
  });

  it("adds a step the moment it lands, whatever order steps are given in", () => {
    const q = quoteFee(4000, steps, issued, days(30));
    expect(q.lateFeeCents).toBe(1500);
    expect(q.nextIncreaseAt).toEqual(days(60));
  });

  it("has no next increase once every step has passed", () => {
    const q = quoteFee(4000, steps, issued, days(400));
    expect(q).toMatchObject({ lateFeeCents: 3000, amountCents: 7000, nextIncreaseAt: null });
  });

  it("works with no late steps", () => {
    expect(quoteFee(2500, [], issued, days(100)).nextIncreaseAt).toBeNull();
  });
});
