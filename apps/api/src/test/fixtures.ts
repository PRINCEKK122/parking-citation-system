import type { Payer } from "@pcs/shared";

/** Demo citation ids from the seed (same as the mock API). */
export const CITATION = {
  /** ABC1234 MO, $40 + $15 late = $55, open. */
  abc: "5c0d7e1a-3b2f-4d6a-8e90-000000000001",
  /** ABC1234 MO, $25, open. */
  abc2: "5c0d7e1a-3b2f-4d6a-8e90-000000000002",
  /** VIN 1HGCM82633A004352, $75, open. */
  vin: "5c0d7e1a-3b2f-4d6a-8e90-000000000003",
  /** XYZ789 IL, already paid online. */
  paid: "5c0d7e1a-3b2f-4d6a-8e90-000000000004",
  /** FEE2026 MO, $25 until a $10 late step lands 1 day 3 hours after TEST_NOW. */
  fee: "5c0d7e1a-3b2f-4d6a-8e90-000000000005",
  /** RACE001 MO, $40, open: for the staff-versus-online race. */
  race: "5c0d7e1a-3b2f-4d6a-8e90-000000000006",
} as const;

export const PAYER: Payer = {
  name: "Pat Resident",
  email: "pat@example.com",
  address: { line1: "1200 Market St", city: "St. Louis", state: "MO", postalCode: "63103" },
};
