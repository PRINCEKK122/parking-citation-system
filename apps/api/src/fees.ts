/**
 * Late fees. A citation costs its base fine, plus each late step it has passed while unpaid:
 * a step adds addCents once the citation is afterDays days old. The amount is always computed
 * from the clock, never stored, so a step that passes between lookup and payment shows up as
 * 409 amount_changed (the server recomputes on every payment).
 */
export interface LateStep {
  afterDays: number;
  addCents: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface FeeQuote {
  baseCents: number;
  lateFeeCents: number;
  amountCents: number;
  /** When the next step lands, or null when every step has passed. */
  nextIncreaseAt: Date | null;
}

export function quoteFee(
  baseCents: number,
  steps: readonly LateStep[],
  issuedAt: Date,
  now: Date,
): FeeQuote {
  let lateFeeCents = 0;
  let nextIncreaseAt: Date | null = null;
  for (const step of [...steps].sort((a, b) => a.afterDays - b.afterDays)) {
    const landsAt = new Date(issuedAt.getTime() + step.afterDays * DAY_MS);
    if (landsAt <= now) {
      lateFeeCents += step.addCents;
    } else {
      nextIncreaseAt = landsAt;
      break;
    }
  }
  return { baseCents, lateFeeCents, amountCents: baseCents + lateFeeCents, nextIncreaseAt };
}
