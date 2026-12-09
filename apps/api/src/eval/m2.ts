/**
 * Evaluation M2: payments under faults (card S3-08).   npm run eval:m2 [-- --seeds 1,2,3]
 *
 * For each scenario and seed, starts the real API, gateway and worker as child processes on a
 * fresh seeded database, then for each of 500 open citations fires at once:
 *   - 5 submissions with the same Idempotency-Key and body (a user double-clicking, retries), and
 *   - 2 competing submissions with their own keys and cards (two people paying one ticket).
 * Cards: 85% succeed, 10% decline, 5% "slow" (settles by webhook after SLOW_SETTLE_MS).
 * It waits until every payment is final, then checks the invariants against the gateway ledger:
 *   I1  no double charge: per citation at most one succeeded payment and one succeeded charge,
 *       no charge without a payment, and every same-key submission got the same payment
 *   I2  agreement: succeeded payment ⇔ succeeded charge for the same amount; a citation is paid
 *       ⇔ it has a succeeded payment
 *   I3  every payment final (succeeded/failed) within 10 minutes of creation
 * Scenarios: gateway fault rate 0, 10% and 30%, and 10% while the worker is killed (SIGKILL)
 * every 2.5 s, at least 8 times, through the load and into the settle phase. k6 is not used: the harness must kill the worker and read
 * the database and ledger, so the load is generated here with fetch.
 *
 * Writes results/m2-summary.json and results/m2-runs.csv. Needs DATABASE_URL and REDIS_URL.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { generate } from "../seed/generate.js";
import { loadSeed } from "../seed/load.js";
import { Random } from "../seed/random.js";
import { createTestDatabase } from "../test/db.js";

const { values } = parseArgs({
  options: {
    seeds: { type: "string", default: "1,2,3" },
    citations: { type: "string", default: "500" },
    scenarios: { type: "string", default: "faults-0,faults-10,faults-30,faults-10-kills" },
  },
});
const SEEDS = values.seeds.split(",").map(Number);
const CITATIONS = Number(values.citations);
const SAME_KEY = 5;
const COMPETING = 2;
const IN_FLIGHT = 25; // citations submitted at once
const MIN_KILLS = 8; // worker kills per run in the "kills" scenario
const SETTLE_LIMIT_MS = 11 * 60_000; // I3 allows 10 minutes; the reconciler runs every minute
const SCENARIOS = [
  { name: "faults-0", faultRate: 0, kills: false },
  { name: "faults-10", faultRate: 0.1, kills: false },
  { name: "faults-30", faultRate: 0.3, kills: false },
  { name: "faults-10-kills", faultRate: 0.1, kills: true },
].filter((s) => values.scenarios.split(",").includes(s.name));

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const PORTS = { api: 4031, gateway: 4131, worker: 4231 };
const API = `http://127.0.0.1:${PORTS.api}`;
const GATEWAY = `http://127.0.0.1:${PORTS.gateway}`;
const ORIGIN = "http://localhost:5199";
const GATEWAY_KEY = "m2-eval-gateway-key";
const LOG_DIR = join(tmpdir(), "pcs-m2-logs");
mkdirSync(LOG_DIR, { recursive: true });

const CARDS = [
  { number: "4242424242424242", kind: "succeeds", weight: 85 },
  { number: "4000000000000002", kind: "declined", weight: 10 },
  { number: "4000000000000077", kind: "slow", weight: 5 },
] as const;
type CardKind = (typeof CARDS)[number]["kind"];

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// ---------- Child processes ----------

function start(app: "api" | "gateway" | "worker", env: NodeJS.ProcessEnv, log: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: join(REPO, "apps", app),
    env: { ...process.env, ...env, NODE_ENV: "development", LOG_LEVEL: "warn" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = createWriteStream(log, { flags: "a" });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);
  return child;
}

async function waitHealthy(url: string, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`not healthy: ${url}`);
}

async function stop(child: ChildProcess | null) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((res) => child.once("exit", res));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(15_000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

// ---------- One run ----------

interface Submission {
  citationId: string;
  group: "same_key" | "competing";
  card: CardKind;
  status: number;
  paymentId: string | null;
}

function percentile(sorted: number[], p: number) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : NaN; // prettier-ignore
}

async function runOnce(scenario: (typeof SCENARIOS)[number], seed: number) {
  const runId = `${scenario.name}-s${seed}`;
  const db = await createTestDatabase();
  const children: { api: ChildProcess | null; gateway: ChildProcess | null; worker: ChildProcess | null } = { api: null, gateway: null, worker: null }; // prettier-ignore
  const shared = {
    DATABASE_URL: db.url,
    GATEWAY_API_KEY: GATEWAY_KEY,
    WEBHOOK_HMAC_SECRET: "m2-eval-webhook-secret",
    WEB_ORIGIN: ORIGIN,
    QUEUE_PREFIX: `pcs-m2-${runId}-${Date.now()}`,
    GATEWAY_URL: GATEWAY,
  };
  const log = (svc: string) => join(LOG_DIR, `${runId}-${svc}.log`);
  const startWorker = () => start("worker", { ...shared, WORKER_HEALTH_PORT: String(PORTS.worker) }, log("worker")); // prettier-ignore
  let kills = 0;
  try {
    const anchor = new Date().toISOString().slice(0, 10);
    const data = generate({ seed: 42, anchor, vehicles: 10_000 });
    await loadSeed(db.pool, data, 42);

    children.gateway = start("gateway", { ...shared, GATEWAY_PORT: String(PORTS.gateway), GATEWAY_FAULT_RATE: String(scenario.faultRate), GATEWAY_SEED: String(seed), WEBHOOK_URL: `${API}/api/webhooks/gateway` }, log("gateway")); // prettier-ignore
    children.api = start("api", { ...shared, API_PORT: String(PORTS.api), LOOKUP_LIMIT_PER_MINUTE: "100000", LOOKUP_LIMIT_PER_DAY: "1000000" }, log("api")); // prettier-ignore
    children.worker = startWorker();
    await Promise.all([
      waitHealthy(`${GATEWAY}/health`),
      waitHealthy(`${API}/health`),
      waitHealthy(`http://127.0.0.1:${PORTS.worker}/health`),
    ]);

    // Pick the citations and the cards from the run seed.
    const r = new Random(seed * 7919);
    const open = data.citations.filter((c) => c.status === "open");
    for (let i = open.length - 1; i > 0; i--) {
      const j = r.int(0, i);
      [open[i], open[j]] = [open[j]!, open[i]!];
    }
    const chosen = open.slice(0, CITATIONS);
    const pickCard = () => r.weighted(CARDS.map((c) => [c, c.weight] as const));

    // CSRF: one token for the whole run, sent as cookie and header with the web origin.
    const csrfRes = await fetch(`${API}/api/auth/csrf`);
    const csrf = /pcs_csrf=([^;]+)/.exec(csrfRes.headers.get("set-cookie") ?? "")?.[1];
    if (!csrf) throw new Error("no CSRF cookie");

    const tokenize = async (card: string) => {
      const res = await fetch(`${GATEWAY}/v1/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number: card, expMonth: 12, expYear: 2030, cvc: "123" }),
      });
      return ((await res.json()) as { token: string }).token;
    };
    const submit = async (
      body: object,
      key: string,
    ): Promise<{ status: number; paymentId: string | null }> => {
      try {
        const res = await fetch(`${API}/api/payments`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-CSRF-Token": csrf, Cookie: `pcs_csrf=${csrf}`, Origin: ORIGIN }, // prettier-ignore
          body: JSON.stringify(body),
        });
        const json = (await res.json().catch(() => ({}))) as { paymentId?: string };
        return { status: res.status, paymentId: json.paymentId ?? null };
      } catch {
        return { status: 0, paymentId: null };
      }
    };
    const payer = { name: "Eval Payer", email: "eval@example.com", address: { line1: "1 Test St", city: "St. Louis", state: "MO", postalCode: "63103" } }; // prettier-ignore

    // Worker kills (scenario "kills"): every 2.5 s, SIGKILL the worker mid-job and restart it
    // half a second later. Kills start with the load and go on into the settle phase until
    // there have been at least MIN_KILLS, so jobs are interrupted while charges are in flight.
    let loading = true;
    const killer = scenario.kills
      ? (async () => {
          while (loading || kills < MIN_KILLS) {
            await sleep(2_000);
            children.worker?.kill("SIGKILL");
            kills++;
            await sleep(500);
            children.worker = startWorker();
          }
        })()
      : Promise.resolve();

    const submissions: Submission[] = [];
    const t0 = Date.now();
    for (let i = 0; i < chosen.length; i += IN_FLIGHT) {
      await Promise.all(
        chosen.slice(i, i + IN_FLIGHT).map(async (c) => {
          const due = (await (await fetch(`${API}/api/citations/${c.id}`)).json()) as { citation: { amountCents: number } }; // prettier-ignore
          const amountCents = due.citation.amountCents;
          const mainCard = pickCard();
          const others = Array.from({ length: COMPETING }, () => pickCard());
          const [mainToken, ...otherTokens] = await Promise.all([mainCard, ...others].map((k) => tokenize(k.number))); // prettier-ignore
          const key = crypto.randomUUID();
          const body = { citationId: c.id, amountCents, token: mainToken, payer };
          const sends = [
            ...Array.from({ length: SAME_KEY }, () => submit(body, key).then((x) => ({ ...x, group: "same_key" as const, card: mainCard.kind }))), // prettier-ignore
            ...others.map((k, n) => submit({ ...body, token: otherTokens[n] }, crypto.randomUUID()).then((x) => ({ ...x, group: "competing" as const, card: k.kind }))), // prettier-ignore
          ];
          for (const s of await Promise.all(sends)) submissions.push({ citationId: c.id, ...s });
        }),
      );
    }
    const loadMs = Date.now() - t0;
    loading = false;
    await killer;
    if (children.worker?.exitCode !== null || children.worker?.signalCode !== null) children.worker = startWorker(); // prettier-ignore

    // Wait until every payment for these citations is final (or the I3 limit passes).
    const ids = chosen.map((c) => c.id);
    let open_ = -1;
    const settleStart = Date.now();
    while (Date.now() - settleStart < SETTLE_LIMIT_MS) {
      const { rows } = await db.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM payments WHERE citation_id = ANY($1) AND state IN ('created','processing')`,
        [ids],
      );
      open_ = Number(rows[0]!.n);
      if (open_ === 0) break;
      await sleep(1_000);
    }
    const settleMs = Date.now() - settleStart;
    await sleep(2_000); // let late webhooks (duplicate / out-of-order faults) land before checking

    // ---------- Invariants ----------
    const ledger = (await (await fetch(`${GATEWAY}/v1/ledger`, { headers: { Authorization: `Bearer ${GATEWAY_KEY}` } })).json()) as Array<{ idempotencyKey: string; amountCents: number; status: string }>; // prettier-ignore
    const stats = (await (await fetch(`${GATEWAY}/v1/admin/stats`, { headers: { Authorization: `Bearer ${GATEWAY_KEY}` } })).json()) as Record<string, unknown>; // prettier-ignore
    const { rows: payments } =
      await db.pool.query<{ id: string; citation_id: string; state: string; amount_cents: number; failure_reason: string | null; ms: number }>( // prettier-ignore
        `SELECT id, citation_id, state, amount_cents, failure_reason,
              EXTRACT(EPOCH FROM (updated_at - created_at)) * 1000 AS ms
         FROM payments WHERE channel = 'online' AND citation_id = ANY($1)`,
        [ids],
      );
    const { rows: cits } = await db.pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM citations WHERE id = ANY($1)`,
      [ids],
    );

    const byKey = new Map(ledger.map((ch) => [ch.idempotencyKey, ch]));
    const paymentIds = new Set(payments.map((p) => p.id));
    const violations = { I1: [] as string[], I2: [] as string[], I3: [] as string[] };
    for (const id of ids) {
      const ps = payments.filter((p) => p.citation_id === id);
      const succeeded = ps.filter((p) => p.state === "succeeded");
      const charged = ps.filter((p) => byKey.get(p.id)?.status === "succeeded");
      if (succeeded.length > 1) violations.I1.push(`${id}: ${succeeded.length} succeeded payments`);
      if (charged.length > 1) violations.I1.push(`${id}: ${charged.length} succeeded charges`);
      const paid = cits.find((c) => c.id === id)?.status === "paid";
      if (paid !== succeeded.length > 0) violations.I2.push(`${id}: citation ${paid ? "paid" : "not paid"} but ${succeeded.length} succeeded payments`); // prettier-ignore
    }
    for (const ch of ledger) {
      if (!paymentIds.has(ch.idempotencyKey)) violations.I1.push(`charge for unknown payment ${ch.idempotencyKey}`); // prettier-ignore
    }
    const sameKeyGroups = new Map<string, Set<string | null>>();
    for (const s of submissions.filter((x) => x.group === "same_key")) {
      const set = sameKeyGroups.get(s.citationId) ?? new Set();
      if (s.status === 202 || s.status === 200) set.add(s.paymentId);
      sameKeyGroups.set(s.citationId, set);
    }
    for (const [cid, set] of sameKeyGroups) {
      if (set.size > 1)
        violations.I1.push(`${cid}: same key returned ${set.size} different payments`);
    }
    for (const p of payments) {
      const ch = byKey.get(p.id);
      if (p.state === "succeeded" && (ch?.status !== "succeeded" || ch.amountCents !== p.amount_cents)) violations.I2.push(`${p.id}: succeeded but charge is ${ch ? `${ch.status} ${ch.amountCents}` : "missing"}`); // prettier-ignore
      if (p.state === "failed" && ch?.status === "succeeded") violations.I2.push(`${p.id}: failed (${p.failure_reason}) but charged`); // prettier-ignore
      if (p.state !== "succeeded" && p.state !== "failed") violations.I3.push(`${p.id}: still ${p.state}`);
      else if (Number(p.ms) > 10 * 60_000) violations.I3.push(`${p.id}: final after ${Math.round(Number(p.ms) / 1000)} s`); // prettier-ignore
    }

    const cardOf = new Map(
      submissions.filter((s) => s.paymentId).map((s) => [s.paymentId!, s.card]),
    );
    const final = payments.filter((p) => p.state === "succeeded" || p.state === "failed");
    const times = final.map((p) => Number(p.ms)).sort((a, b) => a - b);
    const timesNoSlow = final.filter((p) => cardOf.get(p.id) !== "slow").map((p) => Number(p.ms)).sort((a, b) => a - b); // prettier-ignore
    const statusCounts: Record<string, number> = {};
    for (const s of submissions) statusCounts[`${s.group}:${s.status}`] = (statusCounts[`${s.group}:${s.status}`] ?? 0) + 1; // prettier-ignore

    return {
      run: runId,
      scenario: scenario.name,
      faultRate: scenario.faultRate,
      seed,
      citations: ids.length,
      submissions: submissions.length,
      statusCounts,
      payments: payments.length,
      succeeded: payments.filter((p) => p.state === "succeeded").length,
      failed: payments.filter((p) => p.state === "failed").length,
      failureReasons: Object.fromEntries([...new Set(payments.map((p) => p.failure_reason).filter(Boolean))].map((r) => [r, payments.filter((p) => p.failure_reason === r).length])), // prettier-ignore
      stillOpen: open_,
      ledgerCharges: ledger.length,
      gatewayFaults: stats,
      workerKills: kills,
      loadSeconds: Math.round(loadMs / 100) / 10,
      settleSeconds: Math.round(settleMs / 100) / 10,
      timeToFinalMs: { p50: Math.round(percentile(times, 50)), p95: Math.round(percentile(times, 95)), max: Math.round(times.at(-1) ?? NaN) }, // prettier-ignore
      timeToFinalMsExcludingSlowCard: { p50: Math.round(percentile(timesNoSlow, 50)), p95: Math.round(percentile(timesNoSlow, 95)) }, // prettier-ignore
      violations: { I1: violations.I1.length, I2: violations.I2.length, I3: violations.I3.length },
      violationExamples: [...violations.I1, ...violations.I2, ...violations.I3].slice(0, 10),
    };
  } finally {
    await Promise.all([stop(children.worker), stop(children.api), stop(children.gateway)]);
    await db.drop();
  }
}

// ---------- All runs ----------

const runs: Awaited<ReturnType<typeof runOnce>>[] = [];
for (const scenario of SCENARIOS) {
  for (const seed of SEEDS) {
    process.stdout.write(`${scenario.name} seed ${seed} ... `);
    const res = await runOnce(scenario, seed);
    runs.push(res);
    console.info(
      `I1=${res.violations.I1} I2=${res.violations.I2} I3=${res.violations.I3} ` +
        `p95=${res.timeToFinalMs.p95}ms settle=${res.settleSeconds}s kills=${res.workerKills}`,
    );
  }
}

const byScenario = SCENARIOS.map((s) => {
  const rs = runs.filter((x) => x.scenario === s.name);
  const sum = (f: (x: (typeof rs)[number]) => number) => rs.reduce((a, x) => a + f(x), 0);
  return {
    scenario: s.name,
    faultRate: s.faultRate,
    workerKills: s.kills,
    seeds: rs.map((x) => x.seed),
    violations: { I1: sum((x) => x.violations.I1), I2: sum((x) => x.violations.I2), I3: sum((x) => x.violations.I3) }, // prettier-ignore
    payments: sum((x) => x.payments),
    succeeded: sum((x) => x.succeeded),
    failed: sum((x) => x.failed),
    worstP95TimeToFinalMs: Math.max(...rs.map((x) => x.timeToFinalMs.p95)),
    worstP95ExcludingSlowCardMs: Math.max(...rs.map((x) => x.timeToFinalMsExcludingSlowCard.p95)),
  };
});
const totalViolations = byScenario.reduce((a, s) => a + s.violations.I1 + s.violations.I2 + s.violations.I3, 0); // prettier-ignore
const tenPct = byScenario.find((s) => s.scenario === "faults-10");
const summary = {
  evaluation: "M2 payments under faults",
  generatedAt: new Date().toISOString(),
  setup: {
    citationsPerRun: CITATIONS, sameKeySubmissions: SAME_KEY, competingSubmissions: COMPETING, inFlightCitations: IN_FLIGHT,
    cards: CARDS.map(({ kind, weight }) => ({ kind, percent: weight })),
    seeds: SEEDS, node: process.version,
    mode: "API, gateway and worker as local processes (development NODE_ENV), shared Postgres and Redis",
  },
  targets: {
    invariantViolations: { target: 0, actual: totalViolations, met: totalViolations === 0 },
    p95TimeToFinalAt10PercentFaultsMs: { target: "<= 10000", actual: tenPct?.worstP95TimeToFinalMs ?? null, met: tenPct ? tenPct.worstP95TimeToFinalMs <= 10_000 : null }, // prettier-ignore
  },
  byScenario,
  runs,
}; // prettier-ignore

const dir = join(REPO, "results");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "m2-summary.json"), JSON.stringify(summary, null, 2) + "\n");
const header =
  "run,scenario,fault_rate,seed,payments,succeeded,failed,i1,i2,i3,p50_ms,p95_ms,max_ms,p95_no_slow_ms,settle_s,worker_kills";
const lines = runs.map((x) => [x.run, x.scenario, x.faultRate, x.seed, x.payments, x.succeeded, x.failed, x.violations.I1, x.violations.I2, x.violations.I3, x.timeToFinalMs.p50, x.timeToFinalMs.p95, x.timeToFinalMs.max, x.timeToFinalMsExcludingSlowCard.p95, x.settleSeconds, x.workerKills].join(",")); // prettier-ignore
writeFileSync(join(dir, "m2-runs.csv"), [header, ...lines].join("\n") + "\n");
console.info(JSON.stringify({ targets: summary.targets, byScenario }, null, 2));
console.info(`Service logs: ${LOG_DIR}`);
