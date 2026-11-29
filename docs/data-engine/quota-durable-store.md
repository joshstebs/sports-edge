# Account quota service — implementation and runbook

**Status:** implemented and hardened; tested on local workerd; **not deployed**.
Deployment needs a Cloudflare API token this environment does not have (§9).
**Date:** 29 November 2026 (implementation 28 November)
**Scope:** the The Odds API account budget only. No provider traffic, no paid
plan, no other Cloudflare resource touched, `DATA_ENGINE_SHADOW` unchanged.

## 1. What exists

```
workers/quota/
  src/index.ts        authenticated Worker: HMAC, freshness, body caps, logs
  src/quotaObject.ts  one Durable Object per account: authority, idempotency,
                      read → decide → write
  wrangler.jsonc      SQLite-backed DO, observability, workers.dev staging
  ../test/fixtures/quota.test.wrangler.jsonc
                      test-only config (authoritative limits, seed control)
server/src/lib/dataEngine/
  quotaHttp.ts        HMAC client + store resolution (durable / memory / refusing)
  quotaStore.ts       the pure decision, parsers, atomic store client
  quotaSignature.ts   the signed payload, shared by client and Worker
```

The design decision record is `quota-durable-store-proposal.md` (superseded,
kept for history: why Durable Objects, why $0, which free-tier limits applied).

---

The Durable Object imports `applyReservation`, `parseAccountLimits`,
`effectiveLimits` and `parseStoredUsage` from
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
| `/accounts/:accountId/reserve` | POST | HMAC + request id | reserve requests/credits for the current UTC day |
| `/accounts/:accountId/usage` | GET | HMAC | current day's usage for the account |
| `/test/seed` | POST | HMAC | **test-only**, absent unless `QUOTA_TEST_SEED=true` |

Signature: `HMAC-SHA256(secret, "<unix>\n<METHOD>\n<path>\n<requestId>\n<body>")`
in `x-quota-signature`, with unix seconds in `x-quota-timestamp` and an
idempotency key in `x-quota-request-id`. The request id is **inside** the signed
payload, so it cannot be swapped for a fresh one to evade duplicate detection.
Verification uses `crypto.subtle.verify` (constant-time).

Two different replay defences, on purpose:

| Defence | Where | What it catches |
| --- | --- | --- |
| Freshness: `\|now − timestamp\| > QUOTA_MAX_REPLAY_SKEW_SECONDS` (60 s) | Worker | an old captured request; answered `401 stale` |
| Idempotency: request-id ledger in the object | Durable Object | a **fresh** duplicate — a client retry after a timeout, or a replay inside the window; answered from the cached decision with `replayed: true` and **no second charge** |

The ledger keeps the last 200 request ids per account for 10 minutes (longer
than the freshness window) and is pruned on write. A duplicate after that window
cannot exist, because the signature is stale by then.

**Authoritative limits.** Caps come from the Worker's own
`QUOTA_ACCOUNT_LIMITS` (JSON keyed by account id), not from the request:

```json
{ "the-odds-api": { "dailyRequests": 200, "dailyCredits": 200,
                    "creditsPerRequest": 1, "reserveCredits": 50 } }
```

A caller may ask to be **stricter** (`min` of the two caps) but can never raise
the budget, and its declared cost is a **floor** (`max` of the two
`creditsPerRequest`), so a request cannot declare itself free. An account with no
configured entry is refused (`503 limits_not_configured`) — no configuration
means no budget, never "trust the caller".

The day is computed **inside the object**, never taken from the caller.
`QUOTA_TEST_DAY_OVERRIDE` exists only for the rollover test.

## 3. Persisted state is treated as untrusted

Storage is validated with `parseStoredUsage` every time it is read, and again on
every reservation:

- day must be a real `YYYY-MM-DD` date, and not in the future;
- `requests` must be a whole number ≥ 0;
- `credits` must be a finite number ≥ 0.

Anything else is **refused**, not reset: a stored `requests: -40` would otherwise
raise the remaining budget, and `credits: NaN` makes every comparison false —
i.e. unlimited. The refusal is `degraded: true`, the counters are left untouched,
and `GET usage` answers `500 unusable_state` instead of reporting "0 spent".
Recovery is a deliberate operator action (§8), which is what you want for a
money guard.

The same parser validates the **response** from the durable store, so a malformed
or negative result over the wire is rejected rather than trusted.

## 4. Failure behaviour

| Situation | Result |
| --- | --- |
| Worker unreachable / timeout (3 s) | one retry with the same request id, then refusal (`degraded: true`) |
| Signature wrong, missing, or stale | 401 → refusal |
| Reservation without a request id | 400 `missing_request_id`, nothing booked |
| Duplicate request id | cached decision, `replayed: true`, no extra spend |
| Transport failure after commit | retry with the same id → one charge total |
| Corrupt persisted counters/day | refusal, `degraded: true`; `usage` returns 500; state not reset |
| No authoritative limits for the account | 503 `limits_not_configured`, nothing booked |
| `QUOTA_STORE=durable` without URL or secret | **refusing store**, never memory |
| Shared environment with no `QUOTA_STORE` | **refusing store**, never memory |
| Free-plan daily cap reached | errors → refusal, fail closed |
| Two instances race for the last credit | exactly one `allowed: true` (tested) |

`SPORTSEDGE_SHARED_ENV=true` marks an environment as shared;
`VERCEL_ENV=production` is treated as shared automatically. A refusing store does
not crash the app — it refuses the provider read and shows up as
`storeKind: "refusing"`, `storeReadable: false` in `/api/data-engine`.

## 5. Verification — current evidence (29 November 2026)

The earlier "8 Worker tests" figure described the first implementation. The
service now has **14** runtime tests, plus **16** client/parser tests, plus the
**5** migration-spike tests that live in the separate spike PR (#66):

| Command | Result |
| --- | --- |
| `cd workers && node --test test/quota.test.mjs` | **14 / 14 pass** (real workerd, SQLite DO) |
| `cd workers && npm test` (quota + migration spike) | **19 / 19 pass** |
| `node --import tsx --test server/test/dataEngine.quotaStore.test.ts` | **16 / 16 pass** |
| `npm test` at the repo root (frontend + server) | **421 pass**, 0 fail |
| `npx tsc -p server/tsconfig.json --noEmit` | pass |
| `npx tsc --noEmit -p tsconfig.json` (frontend) | pass |
| `cd workers && npx tsc -p quota/tsconfig.json --noEmit` | pass |
| `npm run build:server`, `npm run build` | pass |

Runtime tests, each pinning one property:

| Test | Property proven |
| --- | --- |
| health is public, carries no budget | no information leak on the unauthenticated route |
| unsigned / bad secret / stale / tampered body / swapped id | authentication covers body **and** request id |
| valid reservation recorded; usage agrees | the happy path and the read model |
| 10 concurrent reservations for the last credit | **exactly one winner** (DO atomicity) |
| limits refuse with `quota_exhausted` and a reason | a refusal is a decision, not a transport error |
| new UTC day starts a new count | rollover |
| malformed body rejected, nothing booked | parse failure cannot spend |
| counter survives a runtime restart | durability across the same `--persist-to` |
| **greedy limits cannot raise the account cap** | authority (`min` of caps) |
| **a reservation cannot declare itself free** | cost floor (`max` of `creditsPerRequest`) |
| **unconfigured account refuses (503)** | no silent "trust the caller" |
| **same request id charged once; different id charged** | idempotency, not body de-duplication |
| **corrupt state refused; recovery after repair** | negatives, strings, `Infinity`, future day, missing day |
| **two independent clients share one budget** | account-wide counter, not per instance |

Client/parser tests additionally cover: store-resolution rules (durable /
memory / refusing), signature parity with the Worker, an unreachable store, a
5xx, an invalid durable response (`allowed: true` with `requests: -10` or
`Infinity`), an unreadable `usage`, and **a retry after a committed write being
answered from the ledger with one charge**.

## 6. Resource consumption

| Measure | Value | Basis |
| --- | --- | --- |
| Worker bundle | **21.75 KiB / 5.55 KiB gzip** | `wrangler deploy --dry-run` |
| DO storage per account | one `usage` key (~120 B) + idempotency ledger (≤ 200 entries, ~40 KB) | bounded, pruned every write |
| DO requests | ~2 per provider call | 200 calls/day → ~400/day |
| DO rows written | 1–2 per reservation | ~400/day (free: 100k/day) |
| Free-plan share | ~0.4% of requests, ~0.4% of rows | Cloudflare free-tier limits |
| CPU per request | JSON + one key read/write | microseconds, inside the 10 ms free limit |

## 7. Monitoring

- **Per decision:** one JSON log line, `event: "quota.decision"` with account,
  action, status, allowed, **replayed**, day, requests, credits, durationMs.
  No secrets, no provider payloads. `npx wrangler tail --config quota/wrangler.jsonc`.
- **Corruption:** `event: "quota.state_unusable"` and
  `event: "quota.limits_unconfigured"` lines are the two that need a human.
- **Workers Logs:** enabled at 100% sampling; free plan keeps 3 days.
- **Budget visibility:** `/api/data-engine` reports `storeKind`, `storeReadable`,
  usage, remaining credits and per-lease counts.
- **Suggested alerts:** any `status >= 500`, any `replayed` spike above ~5% (a
  retry loop), `state_unusable` (page), and DO requests > 5k/day.

## 8. Rollback and repair

| Situation | Action |
| --- | --- |
| Bad Worker release | `npx wrangler rollback --config quota/wrangler.jsonc` (DO storage untouched) |
| Worker healthy, app wiring wrong | unset `QUOTA_STORE` → the app refuses provider reads (fail closed); it does **not** revert to a per-process counter |
| Secret compromised | `wrangler secret put QUOTA_SHARED_SECRET` with a new value, deploy, update the app env; old signatures fail immediately |
| Persisted state corrupt | deploy a temporary build with `QUOTA_TEST_SEED=true`, `POST /test/seed` with `{"account":"the-odds-api","usage":{"day":"<today>","requests":0,"credits":0}}`, then redeploy **without** the flag. Deliberate, audited, and the only way to reset a blocked account |
| Abandon the service | delete the Worker; the app refuses provider reads until reconfigured — deliberate, because the alternative is silent per-instance spend |

Rolling back to an in-process counter is **not** an available option in a shared
environment, by design.

## 9. Deployment

See `docs/data-engine/quota-deployment-checklist.md` for the smallest complete
path (one token, two secrets, three app variables, six commands). This
environment has **no Cloudflare credentials**: no `CLOUDFLARE_API_TOKEN`, no
`wrangler` OAuth config, no account id. `wrangler whoami` cannot authenticate, so
the required pre-flight — verify account usage and free-tier eligibility before
provisioning — cannot be satisfied here and nothing has been deployed.

Two facts to confirm during that pre-flight, because they are account-wide:
Durable Object namespaces in use, and **Cron Triggers in use** (5 per account,
shared with the `joshbox-studio` Worker) if the migration spike's schedules ever
move.

## 10. Measured footprint

`npx wrangler deploy --config quota/wrangler.jsonc --dry-run --outdir /tmp/qout2`:

```
Total Upload: 21.75 KiB / gzip: 5.55 KiB
```

One module plus the shared quota modules, zero runtime dependencies. The free
plan's Worker size limit is 64 MiB — this uses 0.03% of it.
