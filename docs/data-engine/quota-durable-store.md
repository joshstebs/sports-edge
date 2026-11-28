# Account quota service — implementation and runbook

**Status:** implemented, tested on local workerd, **not deployed**. Deployment is
blocked on a Cloudflare API token, which this environment does not have (§7).
**Date:** 28 November 2026
**Scope:** the The Odds API account budget only. No provider traffic, no paid
plan, no other Cloudflare resource touched.

## 1. What exists

```
workers/quota/
  src/index.ts        authenticated Worker: HMAC, replay window, body caps, logs
  src/quotaObject.ts  one Durable Object per account: read → decide → write
  wrangler.jsonc      SQLite-backed DO, observability, workers.dev staging
server/src/lib/dataEngine/
  quotaHttp.ts        HMAC client + store resolution (durable / memory / refusing)
  quotaStore.ts       the pure decision, shared by the app and the Worker
```

The Durable Object imports `applyReservation` from
`server/src/lib/dataEngine/quotaStore.ts`. There is one implementation of "does
this fit", used on both sides, so the Worker and the app cannot drift apart.

`idFromName(accountId)` means one object per provider account: every league and
every application holding the same Odds API key reserves against the same
counter and the same lock. Leases (`mlb`, `edgeboard`, …) tag who spent what;
they never divide the budget.

## 2. Interface

| Route | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/health` | GET | none | liveness only; no account or budget data |
| `/accounts/:accountId/reserve` | POST | HMAC | reserve requests/credits for the current UTC day |
| `/accounts/:accountId/usage` | GET | HMAC | current day's usage for the account |

Signature: `HMAC-SHA256(secret, "<unix>\n<METHOD>\n<path>\n<body>")` in
`x-quota-signature`, with the unix seconds in `x-quota-timestamp`. Requests more
than 60 s from the Worker's clock are rejected (`QUOTA_MAX_REPLAY_SKEW_SECONDS`).
Verification uses `crypto.subtle.verify`, which is constant-time; the code never
compares digests itself.

The day is computed **inside the object**, never taken from the caller: a client
that could choose the day could reset its own budget.
`QUOTA_TEST_DAY_OVERRIDE` exists only for the rollover test and is absent from
the production config.

## 3. Failure behaviour

| Situation | Result |
| --- | --- |
| Worker unreachable / 5xx / timeout (3 s) | reservation throws → guard refuses that provider read, `degraded: true` |
| Signature wrong, missing, or stale | 401 → same refusal path |
| `QUOTA_STORE=durable` without URL or secret | **refusing store**, never memory |
| Shared environment with no `QUOTA_STORE` | **refusing store**, never memory |
| Free-plan daily cap reached | Worker returns errors → refusal, fail closed |
| Two instances race for the last credit | exactly one `allowed: true` (tested) |

`SPORTSEDGE_SHARED_ENV=true` marks an environment as shared; `VERCEL_ENV=production`
is treated as shared automatically. A refusing store does not crash the app — it
refuses the provider read and shows up as `storeKind: "refusing"`,
`storeReadable: false` in `/api/data-engine`, so the failure is visible rather
than silent.

## 4. Verification performed (local, no Cloudflare account)

`cd workers && npm ci && npm test` — 8 tests on real workerd:

| Test | Result |
| --- | --- |
| health is public and carries no budget | pass |
| unsigned / wrong secret / stale / tampered body rejected | pass |
| reservation recorded, usage endpoint agrees | pass |
| **10 concurrent reservations for the last credit → exactly 1 winner** | pass |
| limits refuse with `quota_exhausted` and a reason | pass |
| new UTC day starts a new count | pass |
| malformed body rejected without being booked | pass |
| **counter survives a runtime restart** (same `--persist-to`) | pass |

`cd server && node --import tsx --test test/dataEngine.quotaStore.test.ts` — 10
tests: store resolution rules, signature parity, replay rejection, unreachable
store refusal, and parity between the HTTP store and the pure decision.

Full regression after wiring: 415 tests (405 server + 10 new), 35 frontend, both
typechecks, both builds.

## 5. Resource consumption

| Measure | Value | Basis |
| --- | --- | --- |
| Worker bundle | see §9 measurement | `wrangler deploy --dry-run` |
| DO storage per account | one key, ~120 bytes/day of history | one `usage` object per account |
| DO requests | ~2 per provider call (reserve + occasional usage) | 200 provider calls/day → ~500/day |
| Free-plan share | ~0.5% of 100k DO requests/day, ~0.4% of 100k rows written/day | Cloudflare pricing docs, 28 Nov 2026 |
| CPU per request | microseconds-scale JSON + one KV read/write | well inside the Free 10 ms/request |

Storage is a single key per account namespace; there is no table to migrate and
no growth path that reaches the 5 GB free allowance.

## 6. Monitoring

- **Per decision:** one JSON log line, `event: "quota.decision"` with account,
  action, status, allowed, day, requests, credits, durationMs. No secrets, no
  provider payloads. `npx wrangler tail --config quota/wrangler.jsonc`.
- **Workers Logs:** enabled in `wrangler.jsonc` at 100% sampling; the free plan
  keeps 200k events/day for 3 days — far more than 500 lines/day.
- **Budget visibility:** `/api/data-engine` already reports `storeKind`,
  `storeReadable`, usage, remaining credits and per-lease counts.
- **Suggested alerts:** any `status >= 500` (store unavailable), any
  `allowed: false` with `day` unchanged (a budget that stopped moving), and
  DO request volume above 5k/day (10× projection).

## 7. What blocks deployment

This environment has **no Cloudflare credentials**: no `CLOUDFLARE_API_TOKEN`,
no `wrangler` OAuth config, no account id anywhere in the repo or the shell.
`wrangler whoami` cannot authenticate. The task's first condition — verify
account usage and free-tier eligibility *before* provisioning — therefore cannot
be satisfied here, and provisioning cannot start.

To unblock, in an environment with an account-scoped token
(`Workers Scripts:Edit`, `Account Settings:Read`, `Workers KV:Edit` not needed):

```sh
npx wrangler whoami                       # which account, which plan
npx wrangler deployments list --config quota/wrangler.jsonc   # existing scripts
curl -s -H "Authorization: Bearer $CF_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/scripts" \
  | jq '.result[].id'                     # script count vs 100 free
```

Confirm on the dashboard, in the same session: Workers plan = **Free**,
Durable Object namespaces = 0 (or note the count; free allows 100 classes),
Cron Triggers used (free allows 5 per account — the migration needs 3), and
today's Workers request volume. Only then:

```sh
cd workers
npm ci
npx wrangler deploy --config quota/wrangler.jsonc          # creates the DO namespace
npx wrangler secret put QUOTA_SHARED_SECRET --config quota/wrangler.jsonc
curl -s https://sportsedge-quota.<subdomain>.workers.dev/health
```

Then set in the preview environment only:
`QUOTA_STORE=durable`, `QUOTA_WORKER_URL=https://sportsedge-quota.<subdomain>.workers.dev`,
`QUOTA_SHARED_SECRET=<same secret>`, `SPORTSEDGE_SHARED_ENV=true`.

## 8. Rollback

| Situation | Action |
| --- | --- |
| Bad Worker release | `npx wrangler rollback --config quota/wrangler.jsonc` (previous version, DO storage untouched) |
| Worker healthy, app wiring wrong | set `QUOTA_STORE` back to unset → the app refuses provider reads (fail closed), it does **not** revert to a per-process counter |
| Secret compromised | `wrangler secret put QUOTA_SHARED_SECRET` with a new value, deploy, update the app env; old signatures fail immediately |
| Abandon the service | delete the Worker; the app then refuses provider reads until reconfigured — deliberate, because the alternative is silent per-instance spend |

Rolling back to an in-process counter is **not** an available option in a shared
environment, by design. That is the condition this service exists to remove.

## 9. Measured footprint

`wrangler deploy --dry-run --outdir /tmp/qout` on the committed tree:

```
Total Upload: 11.51 KiB / gzip: 3.35 KiB
```

One module plus the shared quota module, zero dependencies. For scale, the free
plan's Worker size limit is 64 MiB — this uses 0.018% of it.
