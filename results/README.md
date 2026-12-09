# Evaluation results

Each evaluation writes a summary JSON, which is committed, and a CSV with one row per query or
run. The CSVs are regenerated on every run and are gitignored. Run the evaluations against the
local Postgres and Redis (`npm run dev:services`). Neither needs the app servers running.

| File              | Command             | What it is                                                  |
| ----------------- | ------------------- | ----------------------------------------------------------- |
| `m1-summary.json` | `npm run eval:m1`   | M1 lookup recovery: the reported numbers                    |
| `m1-queries.csv`  | `npm run eval:m1`   | M1: every query, its outcome, verdict and timings           |
| `m2-summary.json` | `npm run eval:m2`   | M2 payments under faults: per scenario and per run          |
| `m2-runs.csv`     | `npm run eval:m2`   | M2: one row per scenario × seed                             |
| `zap/`            | see `zap/README.md` | S3-06 security scan: ZAP baseline reports and every finding |

## M1: lookup recovery (`apps/api/src/eval/m1.ts`)

A disposable database gets the standard seed (seed 42, 10,000 vehicles, anchor 2026-12-01).
The harness then runs 2,000 lookups through the real lookup service, in-process, using
queries seed 7:

- **500 exact:** identifiers on file (400 plates, 100 VINs). Expected: `found` or
  `no_open_citations`.
- **500 unknown:** valid identifiers not on file (400 plates, 100 VINs). Expected:
  `unknown_identifier`.
- **1,000 typos:** plates on file with one seeded slip, 200 per class. Expected: `near_match`
  suggesting the original plate. The classes are a confusable character (0/O, 8/B, 5/S, …), two
  confusable characters, two adjacent characters swapped, an unrelated wrong character, and a
  dropped character. VIN typos are left out because the VIN check digit already rejects almost
  all of them as `invalid_format`.

Each query is also timed with exact matching only, as the latency baseline.

**False-match rate** = (near matches on unknown queries + wrong suggestions on typos) / 1,500.

Results after the transposition fix described below, which is committed with these numbers.
The "Before" column is the first run, without it.

| Metric                     | Before          | After                     | Target   |
| -------------------------- | --------------- | ------------------------- | -------- |
| False-match rate           | 0.27% (3 + 1)   | **0.20%** (3 unknown + 0) | ≤ 0.5%   |
| Confusable recall          | 100% (×2: 100%) | **100%** (×2: 100%)       | ≥ 90%    |
| Transposition recall       | 58%             | **100%**                  |          |
| Typo recall, all classes   | 91.6%           | **100%**                  |          |
| p95 latency, near matching | 7–10 ms         | **≈ 9 ms** (p99 ≈ 12 ms)  | ≤ 300 ms |
| p95 latency, exact only    | 0.4 ms          | 0.4–0.6 ms                | baseline |
| Exact queries correct      | 100%            | 100%                      |          |
| Unknown queries correct    | 99.4%           | 99.4%                     |          |

Recall for the other classes was already 100%: confusable, confusable ×2, unrelated
substitution and deletion. The remaining 3 false matches are unknown plates that happen to be
one cheap edit from a plate on file. Lookup can't tell those apart from a real typo, which is
why the resident must confirm a suggestion before seeing any citations.

**Finding and fix:** swaps are cheap in the scoring (distance 0.5), yet the first run missed 83
of 200. On short plates, a swap breaks most trigrams, so the plate's `pg_trgm` similarity falls
below the 0.3 threshold. The candidate query then never returned the right plate, and the scorer
never saw it. All 40 missed pairs checked had similarity ≤ 0.273. The fix is in candidate
retrieval. Migration `1796774400000_plate-anagram-index.sql` adds `plate_anagram_key()`: the
plate's characters after folding look-alikes (`canonical_plate`), sorted. It is indexed per
state, and the near-match query also fetches plates with the same key. A swap keeps that key,
and so does a swap combined with a misread. Two lookup tests cover this (`XY7Z89`, `XY7ZB9` →
`XYZ789`); both failed before the fix.

The accuracy numbers are identical on every run with the same seeds. Latency varies by a few
milliseconds between runs. Latency is measured in-process (database plus scoring, no HTTP), so
it is a lower bound on what a browser sees.

## M2: payments under faults (`apps/api/src/eval/m2.ts`)

Each run starts the real API, gateway and worker as local processes on a fresh database
seeded the standard way. It then pays 500 open citations. For each citation, it sends at the
same moment:

- **5 submissions with one Idempotency-Key and body:** a double-click or client retries.
- **2 competing submissions, each with its own key and card:** two people paying the same
  ticket.

Cards are 85% succeed, 10% declined and 5% "slow", which settles by webhook after 8 s. The
gateway injects faults from its seed: delay, 500 error, 500 after charging, timeout, a duplicate
webhook, and an out-of-order webhook. When every payment is final, the invariants are checked
against the gateway's ledger:

- **I1, no double charge:** at most one succeeded payment and one succeeded charge per
  citation, no charge without a payment, and every same-key submission got the same payment.
- **I2, agreement:** a payment succeeded ⇔ the gateway holds a succeeded charge for the same
  amount, and a citation is paid ⇔ it has a succeeded payment.
- **I3, finality:** every payment ends `succeeded` or `failed` within 10 minutes.

There are 4 scenarios × 3 gateway seeds (1, 2, 3). In "10% + kills", the worker gets SIGKILL
every 2.5 s, 8 times per run, during the load and while charges are in flight. The services run
with their default settings, as deployed: worker concurrency 20, gateway timeout 5 s, and
5 attempts with 1/2/4/8 s backoff. k6 is not used because the harness has to kill the worker and
read the database and ledger.

| Scenario           | Payments | Succeeded | Failed (all `card_declined`) |  I1 |  I2 |  I3 | p95 time to final, per seed | Same, without slow card (worst) |
| ------------------ | -------: | --------: | ---------------------------: | --: | --: | --: | --------------------------- | ------------------------------: |
| 0% faults          |    1,746 |     1,478 |                          268 |   0 |   0 |   0 | 8.0 / 0.3 / 8.0 s           |                          0.25 s |
| 10% faults         |    1,738 |     1,476 |                          262 |   0 |   0 |   0 | 8.0 / 3.7 / 4.0 s           |                          0.29 s |
| 30% faults         |    1,641 |     1,391 |                          250 |   0 |   0 |   0 | 8.1 / 6.2 / 4.8 s           |                           4.7 s |
| 10% faults + kills |    1,689 |     1,431 |                          258 |   0 |   0 |   0 | 8.1 / 3.9 / 8.0 s           |                           1.0 s |

All 12 runs together: 6,814 payments, 42,000 submissions, 876 injected gateway faults and 24
worker kills. **There were 0 invariant violations.** No payment failed because of a fault: every
failure is a declined card. Every same-key group got one payment back.

| Target                               | Result                         | Met |
| ------------------------------------ | ------------------------------ | --- |
| Zero invariant violations            | 0 across all 12 runs           | yes |
| p95 time to final ≤ 10 s, 10% faults | 8.0 s, 3.7 s and 4.0 s by seed | yes |

Where a p95 reads 8.0 s, it is the slow card: 5% of payments are designed to settle by webhook
after 8 s, so the 95th percentile lands on that boundary in some seeds. Without the slow card,
10% faults has a p95 under 0.3 s.

**Finding: worker concurrency, not retries, decided the p95.** The first M2 run used a
concurrency of 5. The harness submits all 500 citations in about 6 s, and each `timeout` fault
holds a worker slot for the full 5 s gateway timeout before the retry, so a queue built up
behind the timeouts. Invariants held, but at 10% faults the p95 was 12.1 / 5.6 / 5.0 s by seed
(seed 1 drew the most timeouts, 17), missing the target in one seed, and 30% faults reached
26–39 s. The default was raised to 20 (`apps/worker/src/config.ts`), and all 12 runs were
repeated; the table above is that rerun.

| p95 time to final, worst seed | Concurrency 5 | Concurrency 20 |
| ----------------------------- | ------------: | -------------: |
| 10% faults                    |        12.1 s |          8.0 s |
| 30% faults                    |        38.6 s |          8.1 s |
| 10% faults + kills            |         8.1 s |          8.1 s |
| Median, 10% faults, seed 1    |         2.6 s |         0.15 s |

The cost is up to 22 database connections from the worker (20 jobs plus 2), well under
Postgres's default limit of 100.

In the kills scenario, the slowest payment took 31 s. Its job was running when the worker was
killed, so it waited for BullMQ's stalled-job check before another worker picked it up. That
affects only jobs in flight at a kill, so it does not move the p95.
