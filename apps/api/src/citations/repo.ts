import type { CitationSummary } from "@pcs/shared";
import type { Pool, PoolClient } from "../db/pool.js";
import { quoteFee, type LateStep } from "../fees.js";

type Db = Pool | PoolClient;

/** A citation row with its violation's late steps, enough to price it at any moment. */
export interface CitationRow {
  id: string;
  ticket_no: string;
  vehicle_id: string;
  issued_at: Date;
  base_cents: number;
  status: "open" | "paid" | "voided";
  steps: LateStep[];
}

/** Columns plus the late steps as JSON; alias the citations table as c. */
export const CITATION_COLUMNS = `
  c.id, c.ticket_no, c.vehicle_id, c.issued_at, c.base_cents, c.status,
  coalesce((SELECT json_agg(json_build_object('afterDays', s.after_days, 'addCents', s.add_cents))
            FROM fee_late_steps s WHERE s.violation_code = c.violation_code), '[]') AS steps`;

/** The resident-facing summary with the fee as of now. */
export function toSummary(c: CitationRow, now: Date): CitationSummary {
  const q = quoteFee(c.base_cents, c.steps, c.issued_at, now);
  return {
    id: c.id,
    ticketNo: c.ticket_no,
    issuedAt: c.issued_at.toISOString(),
    baseCents: q.baseCents,
    lateFeeCents: q.lateFeeCents,
    amountCents: q.amountCents,
    nextIncreaseAt: q.nextIncreaseAt?.toISOString() ?? null,
  };
}

export async function findByTicket(db: Db, ticketNo: string): Promise<CitationRow | null> {
  const { rows } = await db.query<CitationRow>(
    `SELECT ${CITATION_COLUMNS} FROM citations c WHERE c.ticket_no = $1`,
    [ticketNo],
  );
  return rows[0] ?? null;
}

export async function findById(db: Db, id: string): Promise<CitationRow | null> {
  const { rows } = await db.query<CitationRow>(
    `SELECT ${CITATION_COLUMNS} FROM citations c WHERE c.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function openForVehicle(db: Db, vehicleId: string): Promise<CitationRow[]> {
  const { rows } = await db.query<CitationRow>(
    `SELECT ${CITATION_COLUMNS} FROM citations c
     WHERE c.vehicle_id = $1 AND c.status = 'open'
     ORDER BY c.issued_at, c.ticket_no`,
    [vehicleId],
  );
  return rows;
}
