/**
 * Seeded fault injection (evaluation M2). Each charge request draws from one seeded generator,
 * so a run with the same seed and the same request order gets the same faults.
 *
 *   delay                 answer correctly, but late
 *   error_500             answer 500 without charging
 *   error_after_charge    charge, then answer 500 (the client cannot tell it was charged)
 *   timeout               charge, then never answer in time
 *   duplicate_webhook     answer correctly; deliver the webhook twice
 *   out_of_order_webhook  answer correctly; deliver a stale "pending" event after the final one
 */
export const FAULT_KINDS = [
  "delay",
  "error_500",
  "error_after_charge",
  "timeout",
  "duplicate_webhook",
  "out_of_order_webhook",
] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

/** mulberry32: small, fast, and good enough for simulation. */
export class SeededRandom {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

export class FaultInjector {
  private rng: SeededRandom;
  readonly stats = { requests: 0, faults: 0, byKind: {} as Partial<Record<FaultKind, number>> };

  constructor(
    public rate: number,
    seed: number,
    /** Every request gets this fault, for tests and demos. */
    public forced: FaultKind | null = null,
  ) {
    this.rng = new SeededRandom(seed);
  }

  reseed(seed: number) {
    this.rng = new SeededRandom(seed);
    this.stats.requests = 0;
    this.stats.faults = 0;
    this.stats.byKind = {};
  }

  /** Draw the fault (or none) for the next charge request. */
  next(): FaultKind | null {
    this.stats.requests++;
    let kind: FaultKind | null = this.forced;
    if (!kind && this.rng.next() < this.rate) {
      kind = FAULT_KINDS[Math.floor(this.rng.next() * FAULT_KINDS.length)]!;
    }
    if (kind) {
      this.stats.faults++;
      this.stats.byKind[kind] = (this.stats.byKind[kind] ?? 0) + 1;
    }
    return kind;
  }

  /** A delay length in [0, max] from the same generator. */
  delayMs(max: number): number {
    return Math.floor(this.rng.next() * (max + 1));
  }
}
