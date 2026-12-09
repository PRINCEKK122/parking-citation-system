import { vinCheckDigit, type StateCode } from "@pcs/shared";
import { quoteFee, type LateStep } from "../fees.js";
import { Random } from "./random.js";

/**
 * Synthetic data for evaluation M1 and local development. generate() is a pure function of
 * (seed, anchor): the same pair always gives the same records, ids included. The demo
 * records from the mock API (README table) are always present with the same ids and inputs,
 * so the frontend behaves the same against the real backend.
 */

export interface SeedOptions {
  seed: number;
  /** "Today" for the data: issue dates and payments are placed relative to it (YYYY-MM-DD). */
  anchor: string;
  vehicles: number;
}

export interface SeedUser {
  id: string;
  email: string;
  password: string;
  role: "resident" | "staff";
}
export interface SeedFeeRule {
  code: string;
  description: string;
  baseCents: number;
  steps: LateStep[];
}
export interface SeedVehicle {
  id: string;
  plateNorm: string | null;
  plateState: StateCode | null;
  vin: string | null;
  make: string | null;
}
export interface SeedCitation {
  id: string;
  ticketNo: string;
  vehicleId: string;
  violationCode: string;
  issuedAt: string;
  location: string;
  baseCents: number;
  status: "open" | "paid" | "voided";
}
export interface SeedPayment {
  id: string;
  citationId: string;
  userId: string | null;
  channel: "online" | "mail" | "walk_in";
  state: "succeeded" | "failed";
  amountCents: number;
  idempotencyKey: string | null;
  requestHash: string | null;
  failureReason: "card_declined" | null;
  reference: string | null;
  createdAt: string;
  paidAt: string | null;
}
export interface SeedSavedVehicle {
  id: string;
  userId: string;
  nickname: string;
  kind: "plate" | "vin";
  value: string;
  state: StateCode | null;
}

export interface SeedData {
  users: SeedUser[];
  feeRules: SeedFeeRule[];
  vehicles: SeedVehicle[];
  citations: SeedCitation[];
  payments: SeedPayment[];
  savedVehicles: SeedSavedVehicle[];
}

const DAY = 86_400_000;

export const FEE_RULES: SeedFeeRule[] = [
  { code: "P10", description: "Expired meter", baseCents: 2500, steps: [{ afterDays: 30, addCents: 1000 }, { afterDays: 60, addCents: 1000 }] },
  { code: "P20", description: "No parking zone", baseCents: 4000, steps: [{ afterDays: 30, addCents: 1500 }, { afterDays: 60, addCents: 1500 }] },
  { code: "P30", description: "Parked at fire hydrant", baseCents: 7500, steps: [{ afterDays: 30, addCents: 2500 }] },
  { code: "P40", description: "Overtime parking", baseCents: 3000, steps: [{ afterDays: 30, addCents: 1000 }] },
  { code: "P50", description: "Blocking a driveway", baseCents: 6000, steps: [{ afterDays: 30, addCents: 2000 }, { afterDays: 90, addCents: 2000 }] },
  { code: "P60", description: "Expired registration", baseCents: 5000, steps: [] },
]; // prettier-ignore

/** Demo accounts, shown in the README. */
export const DEMO_USERS: SeedUser[] = [
  { id: "9e4a1c2b-7d3f-4b5e-a6c8-000000000001", email: "resident@example.com", password: "resident-pass-123", role: "resident" },
  { id: "9e4a1c2b-7d3f-4b5e-a6c8-000000000002", email: "staff@example.com", password: "staff-pass-1234", role: "staff" },
]; // prettier-ignore

const V = (n: number) => `0b6f6a52-1f6e-4c1e-9a43-00000000000${n}`;
const C = (n: number) => `5c0d7e1a-3b2f-4d6a-8e90-00000000000${n}`;

/** Demo vehicles: the same identifiers as the mock API (MOCK_INPUTS in apps/web). */
const DEMO_VEHICLES: SeedVehicle[] = [
  { id: V(1), plateNorm: "ABC1234", plateState: "MO", vin: null, make: "Honda" },
  { id: V(2), plateNorm: null, plateState: null, vin: "1HGCM82633A004352", make: "Honda" },
  { id: V(3), plateNorm: "XYZ789", plateState: "IL", vin: null, make: "Ford" },
  { id: V(4), plateNorm: null, plateState: null, vin: "1M8GDM9AXKP042788", make: "Motor Coach" },
  { id: V(5), plateNorm: "FEE2026", plateState: "MO", vin: null, make: "Toyota" },
  { id: V(6), plateNorm: "RACE001", plateState: "MO", vin: null, make: "Subaru" },
];

const STATE_WEIGHTS: ReadonlyArray<readonly [StateCode, number]> = [
  ["MO", 62], ["IL", 24], ["KS", 3], ["AR", 2], ["IA", 2], ["TN", 2], ["KY", 1], ["TX", 1], ["CA", 1], ["IN", 1], ["OK", 1],
]; // prettier-ignore

/** Plate shapes: L = letter, # = digit. Real states vary; these give a realistic mix. */
const PLATE_SHAPES: Record<string, ReadonlyArray<readonly [string, number]>> = {
  MO: [["LL#L#L", 5], ["LLL###", 3], ["LLL####", 2]],
  IL: [["LL#####", 5], ["L######", 2], ["LLL####", 3]],
  default: [["LLL####", 5], ["###LLL", 3], ["LLL###", 2]],
}; // prettier-ignore

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const VIN_CHARS = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";
const WMIS: ReadonlyArray<readonly [string, string]> = [
  ["1HG", "Honda"], ["1FT", "Ford"], ["1G1", "Chevrolet"], ["2T1", "Toyota"], ["3VW", "Volkswagen"],
  ["5YJ", "Tesla"], ["JHM", "Honda"], ["WBA", "BMW"], ["KMH", "Hyundai"], ["4S3", "Subaru"],
]; // prettier-ignore
const YEAR_CODES = "ABCDEFGHJKLMNPRST123456789";
const STREETS = ["Market St", "Olive St", "Washington Ave", "Grand Blvd", "Kingshighway Blvd", "Delmar Blvd", "Lindell Blvd", "S Broadway", "Chouteau Ave", "Gravois Ave"]; // prettier-ignore

function plate(r: Random, state: StateCode): string {
  const shape = r.weighted(PLATE_SHAPES[state] ?? PLATE_SHAPES.default!);
  return [...shape].map((c) => (c === "L" ? r.pick([...LETTERS]) : String(r.int(0, 9)))).join("");
}

function vin(r: Random): { vin: string; make: string } {
  const [wmi, make] = r.pick(WMIS);
  const vds = Array.from({ length: 5 }, () => r.pick([...VIN_CHARS])).join("");
  const tail =
    r.pick([...YEAR_CODES]) + r.pick([...VIN_CHARS]) + String(r.int(0, 999999)).padStart(6, "0");
  const draft = `${wmi}${vds}0${tail}`;
  const check = vinCheckDigit(draft)!;
  return { vin: draft.slice(0, 8) + check + draft.slice(9), make };
}

/** Plain edit distance, used only to keep random plates away from the demo plates. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return d[a.length]![b.length]!;
}

export function generate({ seed, anchor, vehicles: vehicleCount }: SeedOptions): SeedData {
  const r = new Random(seed);
  const now = new Date(`${anchor}T00:00:00Z`).getTime();
  if (Number.isNaN(now)) throw new Error(`Invalid anchor date: ${anchor}`);
  const iso = (ms: number) => new Date(ms).toISOString();
  const rule = (code: string) => FEE_RULES.find((f) => f.code === code)!;

  const users = [...DEMO_USERS];
  const resident = DEMO_USERS[0]!;
  const vehicles: SeedVehicle[] = [...DEMO_VEHICLES];

  // Demo citations, placed relative to the anchor so their fee state is the same on any day.
  const demo = (
    n: number,
    ticketNo: string,
    vehicle: number,
    code: string,
    daysAgo: number,
    status: SeedCitation["status"] = "open",
  ): SeedCitation => ({
    id: C(n),
    ticketNo,
    vehicleId: V(vehicle),
    violationCode: code,
    issuedAt: iso(now - daysAgo * DAY + 15 * 3_600_000),
    location: "1200 Market St",
    baseCents: rule(code).baseCents,
    status,
  });
  const citations: SeedCitation[] = [
    demo(1, "T00012345", 1, "P20", 55), // one late step passed, the next in 5 days
    demo(2, "T00012346", 1, "P10", 16),
    demo(3, "T00020001", 2, "P30", 11),
    demo(4, "T00030001", 3, "P20", 66, "paid"),
    demo(5, "T00040001", 5, "P10", 29), // a late step lands within a day
    demo(6, "T00050001", 6, "P20", 23), // for the staff-versus-online race (US3, T6)
  ];
  const payments: SeedPayment[] = [
    {
      id: "7f3b9d2e-4a1c-4e8f-b2d6-000000000001",
      citationId: C(4),
      userId: resident.id,
      channel: "online",
      state: "succeeded",
      amountCents: 4000,
      idempotencyKey: "7f3b9d2e-4a1c-4e8f-b2d6-0000000000a1",
      requestHash: "0".repeat(64),
      failureReason: null,
      reference: null,
      createdAt: iso(now - 64 * DAY),
      paidAt: iso(now - 64 * DAY + 4_000),
    },
  ];
  const savedVehicles: SeedSavedVehicle[] = [
    {
      id: "2d8c4f6a-9b1e-4a3d-8c5f-000000000001",
      userId: resident.id,
      nickname: "My car",
      kind: "plate",
      value: "ABC1234",
      state: "MO",
    },
  ];

  // Random vehicles. Plates are unique per state and kept at least 3 edits from any demo plate
  // in the same state, so the demo near match (A8C1234 → ABC1234) always has one candidate.
  const usedPlates = new Set(DEMO_VEHICLES.map((v) => `${v.plateState}:${v.plateNorm}`));
  const usedVins = new Set(DEMO_VEHICLES.map((v) => v.vin));
  const demoPlates = DEMO_VEHICLES.filter((v) => v.plateNorm);
  while (vehicles.length < DEMO_VEHICLES.length + vehicleCount) {
    const state = r.weighted(STATE_WEIGHTS);
    const p = plate(r, state);
    const { vin: v, make } = vin(r);
    const key = `${state}:${p}`;
    if (usedPlates.has(key) || usedVins.has(v)) continue;
    if (demoPlates.some((d) => d.plateState === state && distance(d.plateNorm!, p) < 3)) continue;
    usedPlates.add(key);
    usedVins.add(v);
    // Most vehicles are on file by both plate and VIN; a few by only one.
    const shape = r.weighted([
      ["both", 90],
      ["plate", 6],
      ["vin", 4],
    ] as const);
    vehicles.push({
      id: r.uuid(),
      plateNorm: shape === "vin" ? null : p,
      plateState: shape === "vin" ? null : state,
      vin: shape === "plate" ? null : v,
      make,
    });
  }

  // Citations: about 45% of vehicles have one or more, issued over the last 14 months.
  let ticket = 10_000_000;
  for (const v of vehicles.slice(DEMO_VEHICLES.length)) {
    if (!r.chance(0.45)) continue;
    const count = r.weighted([
      [1, 70],
      [2, 20],
      [3, 7],
      [4, 3],
    ] as const);
    for (let i = 0; i < count; i++) {
      const f = r.weighted(FEE_RULES.map((x, k) => [x, [30, 25, 8, 20, 7, 10][k]!] as const));
      const issuedAt = now - r.int(0, 420) * DAY - r.int(7, 19) * 3_600_000 - r.int(0, 59) * 60_000;
      const age = (now - issuedAt) / DAY;
      // Older tickets are more likely settled.
      const status = r.weighted<SeedCitation["status"]>([
        ["open", age < 30 ? 75 : age < 120 ? 45 : 25],
        ["paid", age < 30 ? 22 : age < 120 ? 47 : 63],
        ["voided", age < 30 ? 3 : 8],
      ]);
      const c: SeedCitation = {
        id: r.uuid(),
        ticketNo: `T${ticket++}`,
        vehicleId: v.id,
        violationCode: f.code,
        issuedAt: iso(issuedAt),
        location: `${r.int(1, 49) * 100} ${r.pick(STREETS)}`,
        baseCents: f.baseCents,
        status,
      };
      citations.push(c);

      const online = (state: "succeeded" | "failed", at: number): SeedPayment => ({
        id: r.uuid(),
        citationId: c.id,
        userId: null,
        channel: "online",
        state,
        amountCents: quoteFee(f.baseCents, f.steps, new Date(issuedAt), new Date(at)).amountCents,
        idempotencyKey: r.uuid(),
        requestHash: r.hex(32),
        failureReason: state === "failed" ? "card_declined" : null,
        reference: null,
        createdAt: iso(at),
        paidAt: state === "succeeded" ? iso(at + r.int(2, 9) * 1000) : null,
      });

      // Some residents had a card declined first, on paid and open tickets alike.
      const declineAt = issuedAt + r.int(1, Math.max(1, Math.floor(age))) * DAY * 0.5;
      if (c.status !== "voided" && r.chance(0.06) && declineAt < now) {
        payments.push(online("failed", declineAt));
      }
      if (c.status === "paid") {
        const paidAt = Math.min(
          now - 60_000,
          issuedAt + r.int(1, Math.max(1, Math.floor(age))) * DAY,
        );
        const channel = r.weighted([
          ["online", 72],
          ["mail", 20],
          ["walk_in", 8],
        ] as const);
        if (channel === "online") {
          payments.push(online("succeeded", paidAt));
        } else {
          payments.push({
            id: r.uuid(),
            citationId: c.id,
            userId: null,
            channel,
            state: "succeeded",
            amountCents: quoteFee(f.baseCents, f.steps, new Date(issuedAt), new Date(paidAt))
              .amountCents,
            idempotencyKey: null,
            requestHash: null,
            failureReason: null,
            reference:
              channel === "mail" ? `CHK-${r.int(1000, 99999)}` : `RCPT-${r.int(100000, 999999)}`,
            createdAt: iso(paidAt),
            paidAt: iso(paidAt),
          });
        }
      }
    }
  }

  return { users, feeRules: FEE_RULES, vehicles, citations, payments, savedVehicles };
}
