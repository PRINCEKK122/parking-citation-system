/**
 * Evaluation M1: lookup recovery (card S3-07).   npm run eval:m1 [-- --queries-seed 7]
 *
 * Builds a disposable database with the standard seed (seed 42, 10,000 vehicles, fixed anchor),
 * then runs 2,000 lookups through the real lookup service, in-process:
 *   500 exact     identifiers on file (400 plates, 100 VINs)        expect found / no_open_citations
 *   500 unknown   valid identifiers not on file (400 plates, 100 VINs) expect unknown_identifier
 *  1000 typos     plates on file with one seeded slip, 200 per class   expect near_match → original
 *                 confusable (0/O, 8/B, ...), confusable×2, transposition, substitution, deletion
 * Each query is timed twice: with near matching (as deployed) and exact-match only (baseline).
 *
 * Writes results/m1-summary.json (the reported numbers) and results/m1-queries.csv (one row
 * per query). Needs DATABASE_URL pointing at a Postgres the user may create databases on.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { vinCheckDigit, type StateCode } from "@pcs/shared";
import { CONFUSABLE_GROUPS, PLATE_RULE } from "../lookup/distance.js";
import { dbNearMatchFinder } from "../lookup/nearMatch.js";
import { lookup } from "../lookup/service.js";
import { generate } from "../seed/generate.js";
import { loadSeed } from "../seed/load.js";
import { Random } from "../seed/random.js";
import { createTestDatabase } from "../test/db.js";

const { values } = parseArgs({
  options: {
    "queries-seed": { type: "string", default: "7" },
    "data-seed": { type: "string", default: "42" },
    anchor: { type: "string", default: "2026-12-01" },
  },
});
const QUERY_SEED = Number(values["queries-seed"]);
const DATA_SEED = Number(values["data-seed"]);
const ANCHOR = values.anchor;
const VEHICLES = 10_000;
const TARGETS = { falseMatchMax: 0.005, confusableRecallMin: 0.9, p95MaxMs: 300 };

const TYPO_CLASSES = [
  "confusable",
  "confusable_x2",
  "transposition",
  "substitution",
  "deletion",
] as const;
type TypoClass = (typeof TYPO_CLASSES)[number];

interface Query {
  set: "exact" | "unknown" | "typo";
  typoClass: TypoClass | "";
  kind: "plate" | "vin";
  q: string;
  state?: StateCode;
  /** For typos: the plate the user meant. */
  intended: string;
}

// ---------- Query generation ----------

const r = new Random(QUERY_SEED);
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const VIN_CHARS = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";
const groupOf = new Map<string, string>();
for (const g of CONFUSABLE_GROUPS) for (const ch of g) groupOf.set(ch, g);

function confuse(ch: string): string {
  const others = [...groupOf.get(ch)!].filter((c) => c !== ch);
  return r.pick(others);
}

/** Apply one slip of the given class to a plate, or null if this plate cannot take it. */
function typo(plate: string, cls: TypoClass): string | null {
  const chars = [...plate];
  const confusablePositions = chars.flatMap((c, i) => (groupOf.has(c) ? [i] : []));
  switch (cls) {
    case "confusable": {
      if (!confusablePositions.length) return null;
      const i = r.pick(confusablePositions);
      chars[i] = confuse(chars[i]!);
      return chars.join("");
    }
    case "confusable_x2": {
      if (confusablePositions.length < 2) return null;
      const i = r.pick(confusablePositions);
      const j = r.pick(confusablePositions.filter((p) => p !== i));
      chars[i] = confuse(chars[i]!);
      chars[j] = confuse(chars[j]!);
      return chars.join("");
    }
    case "transposition": {
      const swappable = chars.slice(0, -1).flatMap((c, i) => (c !== chars[i + 1] ? [i] : []));
      if (!swappable.length) return null;
      const i = r.pick(swappable);
      [chars[i], chars[i + 1]] = [chars[i + 1]!, chars[i]!];
      return chars.join("");
    }
    case "substitution": {
      const i = r.int(0, chars.length - 1);
      const was = chars[i]!;
      const options = [...ALNUM].filter((c) => c !== was && groupOf.get(c) !== groupOf.get(was));
      chars[i] = r.pick(options.length ? options : [...ALNUM].filter((c) => c !== was));
      return chars.join("");
    }
    case "deletion": {
      if (chars.length <= 2) return null;
      chars.splice(r.int(0, chars.length - 1), 1);
      return chars.join("");
    }
  }
}

function randomPlate(state: StateCode): string {
  const shapes =
    state === "MO" ? ["LL#L#L", "LLL###", "LLL####"] : ["LL#####", "LLL####", "###LLL"];
  return [...r.pick(shapes)]
    .map((c) => (c === "L" ? r.pick([..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"]) : String(r.int(0, 9))))
    .join("");
}

function randomVin(): string {
  const draft =
    r.pick(["1HG", "1FT", "2T1", "5YJ", "WBA"]) +
    Array.from({ length: 5 }, () => r.pick([...VIN_CHARS])).join("") +
    "0" +
    Array.from({ length: 8 }, () => r.pick([...VIN_CHARS])).join("");
  return draft.slice(0, 8) + vinCheckDigit(draft)! + draft.slice(9);
}

// ---------- Run ----------

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
function stats(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: s.length,
    p50: round(percentile(s, 50)),
    p95: round(percentile(s, 95)),
    p99: round(percentile(s, 99)),
    max: round(s.at(-1) ?? NaN),
  };
}
const rate = (num: number, den: number) => (den ? Math.round((num / den) * 10_000) / 10_000 : null);

const db = await createTestDatabase();
try {
  const data = generate({ seed: DATA_SEED, anchor: ANCHOR, vehicles: VEHICLES });
  await loadSeed(db.pool, data, DATA_SEED);

  const plates = data.vehicles.filter((v) => v.plateNorm && v.plateState);
  const vins = data.vehicles.filter((v) => v.vin);
  const plateKeys = new Set(plates.map((v) => `${v.plateState}:${v.plateNorm}`));
  const vinKeys = new Set(vins.map((v) => v.vin));

  const queries: Query[] = [];
  for (let i = 0; i < 400; i++) {
    const v = r.pick(plates);
    queries.push({ set: "exact", typoClass: "", kind: "plate", q: v.plateNorm!, state: v.plateState!, intended: v.plateNorm! }); // prettier-ignore
  }
  for (let i = 0; i < 100; i++) {
    const v = r.pick(vins);
    queries.push({ set: "exact", typoClass: "", kind: "vin", q: v.vin!, intended: v.vin! });
  }
  while (queries.filter((q) => q.set === "unknown").length < 400) {
    const state = r.weighted<StateCode>([["MO", 62], ["IL", 24], ["KS", 3], ["AR", 2]]); // prettier-ignore
    const p = randomPlate(state);
    if (!plateKeys.has(`${state}:${p}`)) queries.push({ set: "unknown", typoClass: "", kind: "plate", q: p, state, intended: "" }); // prettier-ignore
  }
  while (queries.filter((q) => q.set === "unknown").length < 500) {
    const v = randomVin();
    if (!vinKeys.has(v)) queries.push({ set: "unknown", typoClass: "", kind: "vin", q: v, intended: "" }); // prettier-ignore
  }
  // Typos that land exactly on another plate on file cannot be caught by any lookup (they find
  // that other car); they are counted and resampled.
  const collisions: Record<TypoClass, number> = Object.fromEntries(TYPO_CLASSES.map((c) => [c, 0])) as Record<TypoClass, number>; // prettier-ignore
  for (const cls of TYPO_CLASSES) {
    let made = 0;
    while (made < 200) {
      const v = r.pick(plates);
      const t = typo(v.plateNorm!, cls);
      if (!t || t === v.plateNorm || t.length < 2) continue;
      if (plateKeys.has(`${v.plateState}:${t}`)) {
        collisions[cls]++;
        continue;
      }
      queries.push({ set: "typo", typoClass: cls, kind: "plate", q: t, state: v.plateState!, intended: v.plateNorm! }); // prettier-ignore
      made++;
    }
  }

  // Shuffle so neither mode always runs on a cold cache for one set, then warm up.
  for (let i = queries.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [queries[i], queries[j]] = [queries[j]!, queries[i]!];
  }
  const finder = dbNearMatchFinder(db.pool);
  const now = new Date(`${ANCHOR}T12:00:00Z`);
  for (const q of queries.slice(0, 50)) await lookup(db.pool, q, now, finder);

  interface Row extends Query {
    outcome: string;
    suggestion: string;
    verdict: string;
    msFull: number;
    msExact: number;
  }
  const rows: Row[] = [];
  for (const q of queries) {
    let t = performance.now();
    const full = await lookup(db.pool, q, now, finder);
    const msFull = performance.now() - t;
    t = performance.now();
    await lookup(db.pool, q, now); // exact-match only
    const msExact = performance.now() - t;

    const body = full.body;
    const suggestion = body.outcome === "near_match" ? body.suggestion : "";
    let verdict: string;
    if (q.set === "exact") {
      verdict =
        body.outcome === "found" || body.outcome === "no_open_citations" ? "correct" : "wrong";
    } else if (q.set === "unknown") {
      verdict = body.outcome === "near_match" ? "false_match" : body.outcome === "unknown_identifier" ? "correct" : "wrong"; // prettier-ignore
    } else {
      verdict = body.outcome !== "near_match" ? "missed" : suggestion === q.intended ? "correct" : "false_match"; // prettier-ignore
    }
    rows.push({ ...q, outcome: body.outcome, suggestion, verdict, msFull, msExact });
  }

  // ---------- Summarize ----------
  const count = (pred: (x: (typeof rows)[number]) => boolean) => rows.filter(pred).length;
  const typoRows = rows.filter((x) => x.set === "typo");
  const recallByClass = Object.fromEntries(
    TYPO_CLASSES.map((cls) => {
      const rs = typoRows.filter((x) => x.typoClass === cls);
      return [cls, {
        n: rs.length,
        recall: rate(rs.filter((x) => x.verdict === "correct").length, rs.length),
        missed: rs.filter((x) => x.verdict === "missed").length,
        wrongSuggestion: rs.filter((x) => x.verdict === "false_match").length,
        collisionsResampled: collisions[cls],
      }];
    }),
  ); // prettier-ignore
  const falseOnUnknown = count((x) => x.set === "unknown" && x.verdict === "false_match");
  const wrongOnTypo = count((x) => x.set === "typo" && x.verdict === "false_match");
  const falseMatchRate = rate(falseOnUnknown + wrongOnTypo, 1500);
  const latency = {
    withNearMatch: { all: stats(rows.map((x) => x.msFull)), ...Object.fromEntries(["exact", "unknown", "typo"].map((s) => [s, stats(rows.filter((x) => x.set === s).map((x) => x.msFull))])) },
    exactOnlyBaseline: { all: stats(rows.map((x) => x.msExact)), ...Object.fromEntries(["exact", "unknown", "typo"].map((s) => [s, stats(rows.filter((x) => x.set === s).map((x) => x.msExact))])) },
  }; // prettier-ignore
  const confusableRecall = recallByClass.confusable!.recall!;
  const p95 = latency.withNearMatch.all.p95;

  const summary = {
    evaluation: "M1 lookup recovery",
    generatedAt: new Date().toISOString(),
    setup: {
      dataSeed: DATA_SEED, queriesSeed: QUERY_SEED, anchor: ANCHOR, vehicles: data.vehicles.length,
      plateRule: PLATE_RULE, mode: "in-process lookup service against Postgres (no HTTP)",
      node: process.version,
    },
    queries: { exact: 500, unknown: 500, typo: 1000 },
    exactCorrect: rate(count((x) => x.set === "exact" && x.verdict === "correct"), 500),
    unknownCorrect: rate(count((x) => x.set === "unknown" && x.verdict === "correct"), 500),
    typoRecall: rate(typoRows.filter((x) => x.verdict === "correct").length, 1000),
    recallByClass,
    falseMatches: { onUnknown: falseOnUnknown, wrongSuggestionOnTypo: wrongOnTypo, rate: falseMatchRate, denominator: 1500 },
    latencyMs: latency,
    targets: {
      falseMatchRate: { target: `<= ${TARGETS.falseMatchMax}`, actual: falseMatchRate, met: falseMatchRate! <= TARGETS.falseMatchMax },
      confusableRecall: { target: `>= ${TARGETS.confusableRecallMin}`, actual: confusableRecall, met: confusableRecall >= TARGETS.confusableRecallMin },
      p95LatencyMs: { target: `<= ${TARGETS.p95MaxMs}`, actual: p95, met: p95 <= TARGETS.p95MaxMs },
    },
  }; // prettier-ignore

  const dir = fileURLToPath(new URL("../../../../results/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}m1-summary.json`, JSON.stringify(summary, null, 2) + "\n");
  const header =
    "set,typo_class,kind,query,state,intended,outcome,suggestion,verdict,ms_near_match,ms_exact_only";
  const csv = rows.map((x) =>
    [x.set, x.typoClass, x.kind, x.q, x.state ?? "", x.intended, x.outcome, x.suggestion, x.verdict, x.msFull.toFixed(3), x.msExact.toFixed(3)].join(","),
  ); // prettier-ignore
  writeFileSync(`${dir}m1-queries.csv`, [header, ...csv].join("\n") + "\n");

  console.info(JSON.stringify({ recallByClass, falseMatches: summary.falseMatches, p95: { withNearMatch: p95, exactOnly: latency.exactOnlyBaseline.all.p95 }, targets: summary.targets }, null, 2)); // prettier-ignore
} finally {
  await db.drop();
}
