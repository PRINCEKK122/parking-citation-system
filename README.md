# Parking Citation System

An error-tolerant, failure-resilient web system for looking up and paying municipal parking
citations. CSCI 5360 Web Technologies, Fall 2026, Red Track project by Prince Karikari.

It fixes two problems found in a heuristic evaluation of the City of St. Louis portal:

- **Lookup:** a typo, an unknown identifier and a vehicle with no open tickets all returned
  "No Tickets Found". This system returns five distinct outcomes and recovers likely typos.
- **Payment:** one card error cleared the whole form, and retries were not safe. This system keeps
  the form and charges each citation exactly once, even with retries, double-clicks and gateway faults.

All data is synthetic and all cards are test cards. Not affiliated with any city.

## For graders

**Commit to grade:** the commit tagged `v1.0`. It is also the version the live site reports at
<https://parking-citation-pcs.northcentralus.cloudapp.azure.com/health> (`"version"`).

**Install and verify** (Node.js 22 or 24, Docker running; about 10 minutes the first time):

```bash
git clone https://github.com/PRINCEKK122/parking-citation-system.git
cd parking-citation-system && git checkout v1.0
cp .env.example .env
npm ci
npm run dev:services              # Postgres 17 + Redis 7 in Docker, waits until healthy
npm run check                     # format, lint, typecheck, unit + integration tests
npx playwright install chromium   # once
npm run e2e                       # browser tests T3, T4 and accessibility, phone + desktop
npm run e2e:full                  # T1 on the full stack: real API, gateway and worker
```

**What you should see**

- `npm run check` ends with every workspace passing: 364 tests in total (187 API, 15 gateway,
  119 web, 43 shared). The API tests use real Postgres and Redis, in throwaway databases that
  never touch development data.
- `npm run e2e` reports `20 passed`; `npm run e2e:full` reports `2 passed`.
- Tests T1–T9 from the report are in the files listed under
  [Where each planned test lives](#where-each-planned-test-lives).

**Reproduce the two Red Track metrics** (each takes a few minutes; services must be running):

```bash
npm run eval:m1    # M1 lookup recovery → results/m1-summary.json
npm run eval:m2    # M2 payments under faults → results/m2-summary.json
```

Expect M1: false-match rate 0.20%, 100% recall on every typo class, p95 about 9 ms. Expect M2:
0 invariant violations in all 12 runs and a worst p95 time to final of about 8 s at 10% faults.
Accuracy numbers are identical on every run with the same seeds; timings vary slightly by
machine. [`results/README.md`](results/README.md) explains every number.

**Try it by hand:** run the whole system (next sections), or use the live site. On the lookup page
enter plate `A8C1234` with state `MO` to get "Did you mean ABC1234?". Pay ticket `T00012345` with
card `4000 0000 0000 0002` to see a decline that keeps the form, then with `4242 4242 4242 4242`
to get a receipt.

## Repository layout

| Path                | What it is                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/web`          | React + TypeScript frontend (Vite)                                                                |
| `apps/api`          | REST API (Express): lookup, payments, auth, staff                                                 |
| `apps/worker`       | BullMQ charge worker and reconciler                                                               |
| `apps/gateway`      | Simulated payment gateway with fault injection                                                    |
| `packages/shared`   | Zod schemas and types shared by web and API (one source of validation)                            |
| `packages/payments` | Server-side payment pipeline: gateway client, the processing → terminal transition, charge worker |

## Requirements

- Node.js 24 LTS (see `.nvmrc`; 22 also works)
- Docker, for Postgres 17 and Redis 7. If a local Postgres already uses port 5432, set
  `POSTGRES_PORT` (for example 5433) in `.env` and use the same port in `DATABASE_URL`.

## Getting started

```bash
cp .env.example .env
npm install
npm run dev:services   # starts Postgres and Redis, waits until healthy
npm run migrate        # creates the tables
npm run seed           # loads synthetic data: 10k vehicles plus the demo records below
npm run dev            # web app at http://localhost:5173
npm run dev:api        # API at http://localhost:4000/health; API docs (Swagger) at http://localhost:4000/docs
npm run dev:gateway    # simulated card gateway at http://localhost:4100/health
npm run dev:worker     # charge worker and reconciler
```

## Running the whole system locally

With `VITE_USE_MOCKS=false` (the default in `.env.example`), the web app talks to the real
services. Start Postgres and Redis, migrate and seed, then run the API, gateway, worker and web
app (one terminal each, or with your process manager of choice):

```bash
npm run dev:services && npm run seed
npm run dev:api
npm run dev:gateway
npm run dev:worker
npm run dev            # http://localhost:5173; /api is proxied to the API
```

The seed contains the same demo records as the mocks (table below), except the mock-only
triggers `RATELIM`, `ERROR500` and the two simulated races; real rate limits and races apply
instead. If port 5173 is taken, run `npm run dev -- --port 5175` and set
`WEB_ORIGIN=http://localhost:5175` for the API and gateway.

## Production images

`Dockerfile` has one target per service (`api`, `worker`, `gateway`, `web`), on pinned
Node 24 LTS and Caddy Alpine images. The Node services run as the `node` user and Caddy
runs as `caddy`. `compose.prod.yml` runs the whole system: Postgres, Redis, a one-shot
`migrate` step, the API, worker and gateway, and Caddy as the only public entry point. Caddy
serves the built web app and proxies `/api`, `/docs` and `/health` to the API. The only gateway
route it exposes is `/gateway/v1/tokens`, which the browser uses to turn a card into a token.

```bash
cp .env.prod.example .env.prod   # then fill in the secrets
docker compose -f compose.prod.yml --env-file .env.prod up -d --build --wait
docker compose -f compose.prod.yml --env-file .env.prod run --rm api node dist/seed/cli.js
```

`PUBLIC_URL=https://<host>` gets a Let's Encrypt certificate automatically (ports 80 and 443
must be open). For a local run, use `PUBLIC_URL=http://localhost:8088` and `HTTP_PORT=8088`.
Secrets live only in `.env.prod` on the server, created there with `openssl rand -hex 32`,
and are never committed. Two guards stop a bad config: compose refuses to start if a required
variable is unset, and with `NODE_ENV=production` the API, worker and gateway refuse to start if
a required variable is missing, a dev default or an `.env.example` placeholder. `/health`
reports the deployed version.

## Deploys

The live site is https://parking-citation-pcs.northcentralus.cloudapp.azure.com, an Azure VM
running `compose.prod.yml` from `/opt/pcs`. Every push to `main` that passes CI deploys itself
(`.github/workflows/deploy.yml`):

1. Build the `api`, `worker`, `gateway` and `web` images and push them to
   `ghcr.io/princekk122/parking-citation-system/<service>`, tagged with the commit.
2. SSH to the server with a key that may run only `deploy/pcs-deploy.sh`, installed there as
   `/usr/local/bin/pcs-deploy`. The script checks out the commit, pulls its images, runs
   migrations and restarts the services.
3. Wait until `/health` reports the new commit.

To redeploy by hand, use "Run workflow" on the Deploy workflow in the Actions tab. The workflow
uses the repository secrets `DEPLOY_SSH_KEY` (private key) and `DEPLOY_KNOWN_HOSTS` (the server's
host key), and the variable `DEPLOY_HOST`. After changing `deploy/pcs-deploy.sh`, install the new
copy on the server: `sudo install -m 755 deploy/pcs-deploy.sh /usr/local/bin/pcs-deploy`.

## Backups and recovery

- **Restarts:** every service has `restart: unless-stopped` and a health check, so a crashed
  service comes back on its own. Container logs rotate at 3 × 10 MB per service.
- **Backups:** the `backup` service (`deploy/backup.sh`) runs `pg_dump` when it starts and then
  daily at 03:00 UTC. Dumps go into the `pcs_backups` volume, and the newest 7 are kept.

On the server, from `/opt/pcs`:

```bash
C="docker compose -f compose.prod.yml --env-file .env.prod"
$C run --rm --no-deps --entrypoint ls backup -l /backups          # list backups
$C up -d --force-recreate backup                                  # take one now
# Restore the newest backup over the live database (stop writers first):
$C stop api worker
$C run --rm --no-deps --entrypoint sh backup -c \
  'pg_restore --host postgres --username pcs --dbname pcs --clean --if-exists --no-owner "$(ls -1t /backups/pcs-*.dump | head -1)"'
$C start api worker
```

## Running the frontend without a backend

With `VITE_USE_MOCKS=true` (used by the preview deploy and the e2e tests), a service worker in the browser
answers every `/api` and gateway call from synthetic data, so the whole UI works with no API,
database or gateway running. The footer says when mocks are on. The handlers live in
`apps/web/src/mocks/` and the tests check every mocked response against the shared schemas.

| To see                          | Enter                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `found`                         | `ABC1234` + MO (2 citations), VIN `1HGCM82633A004352`, or `T00012345`        |
| `near_match`                    | `A8C1234` + MO (suggests ABC1234)                                            |
| `no_open_citations`             | `XYZ789` + IL, or VIN `1M8GDM9AXKP042788`                                    |
| `unknown_identifier`            | any other valid input, e.g. `QQQ999` + MO                                    |
| `invalid_format`                | `1HGCM82643A004352` (check digit), a 16-character VIN, a plate with no state |
| 429 / 500                       | `RATELIM` + MO / `ERROR500` + MO                                             |
| 409 `amount_changed` at payment | `FEE2026` + MO (a late fee lands between lookup and payment)                 |

| Test card          | Result                          |
| ------------------ | ------------------------------- |
| `4242424242424242` | Succeeds after two status polls |
| `4000000000000002` | Declined                        |
| `4000000000000119` | Gateway error                   |
| `4000000000000077` | Succeeds after six polls        |

Any future expiry date and any 3-digit CVC work. Accounts: `resident@example.com` /
`resident-pass-123` and `staff@example.com` / `staff-pass-1234`. Ticket `T00030001` is already
paid online, so the staff console won't offer to record a payment for it. To see the 409 from user
story US3, search `T00050001` in the staff console and record a check: the mock pays it online at
that moment, as if a resident beat the clerk to it.

## Simulated gateway

`apps/gateway` stands in for a card processor. The browser turns a test card into a token at
`POST /v1/tokens`; the server charges the token at `POST /v1/charges` with the payment id as
`Idempotency-Key`, so retrying a charge never charges twice. Charges, the ledger and the admin
endpoints need `Authorization: Bearer $GATEWAY_API_KEY`. Results arrive as signed webhooks
(`Gateway-Signature: t=…,v1=…`, HMAC-SHA256 with `WEBHOOK_HMAC_SECRET`).

For evaluation M2, `GATEWAY_FAULT_RATE` (0 to 1) and `GATEWAY_SEED` inject seeded faults into
charge requests: delays, 500s with and without a charge behind them, timeouts, and duplicate or
out-of-order webhooks. `POST /v1/admin/config` changes the rate, seed or a forced fault at run
time; `GET /v1/admin/stats` counts faults by kind; `GET /v1/ledger` lists every charge.

## Preview deploy (frontend with mock data)

`netlify.toml` builds `apps/web` with the mock API on, so the whole UI runs as a static site with
no backend. To set it up once: in Netlify, choose **Add new site → Import an existing project**,
pick this GitHub repository, and keep the settings it reads from `netlify.toml`. Every push to
`main` then redeploys. The end-to-end tests run against the same build settings.

## Where each planned test lives

| Test | What it checks                                                        | File                                                       |
| ---- | --------------------------------------------------------------------- | ---------------------------------------------------------- |
| T1   | Lookup to receipt on the full stack (real API, gateway, worker)       | `apps/web/e2e-full/t1-lookup-to-receipt.spec.ts`           |
| T2   | Five lookup outcomes, near match, rate limits                         | `apps/api/src/lookup/lookup.test.ts`, `distance.test.ts`   |
| T3   | State picker matches abbreviations first                              | `apps/web/e2e/t3-state-picker.spec.ts`                     |
| T4   | A declined card keeps the form                                        | `apps/web/e2e/t4-declined-card.spec.ts`                    |
| T5   | 10 concurrent same-key payments: one payment, one charge              | `apps/api/src/payments/payments.test.ts`, `worker.test.ts` |
| T6   | Online and staff payment race: one 2xx, one 409                       | `apps/api/src/staff/staff.test.ts`                         |
| T7   | Worker dies after charging: payment succeeds, one charge              | `apps/api/src/payments/reconciler.test.ts`                 |
| T8   | Every route against every role, generated from the policy table       | `apps/api/src/auth/policy.test.ts`                         |
| T9   | Bad webhook signature: 401, no change; replayed event: 200, no change | `apps/api/src/webhooks/webhooks.test.ts`                   |

API integration tests each create a throwaway Postgres database and a Redis key prefix, so
they run in parallel and never touch development data. They need `npm run dev:services`; without
`DATABASE_URL` they are skipped. `npm run e2e:full` runs T1 on its own ports and its own
`pcs_e2e` database.

## Scripts

| Command                     | Does                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`             | Format check, lint, typecheck and tests (as CI)                                                                                       |
| `npm run build`             | Builds every workspace                                                                                                                |
| `npm test`                  | Unit tests in every workspace                                                                                                         |
| `npm run e2e`               | Playwright end-to-end tests (T3, T4) on a production build with mocks; first run `npx playwright install chromium`                    |
| `npm run format`            | Rewrites files with Prettier                                                                                                          |
| `npm run seed -- --seed 42` | Migrates, then replaces all data with a seeded synthetic set. Same seed and `--anchor` date (default: today, UTC) give identical data |
| `npm run migrate`           | Applies database migrations (`apps/api/migrations`); `npm run migrate:down` rolls back the last one                                   |
| `npm run stop:services`     | Stops Postgres and Redis (data volumes are kept)                                                                                      |

CI runs the same checks plus the build on every push to `main` and on pull requests.
