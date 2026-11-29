# Quota service — isolated staging and acceptance

**Status:** staging is configured and the acceptance suite passes 18/18 against
the real runtime locally. **Not deployed** — no Cloudflare credential exists in
the agent environment, by design (see
[`docs/platform/quota-deployment-access.md`](../platform/quota-deployment-access.md)).
Production is unchanged and `DATA_ENGINE_SHADOW` remains disabled.

## 1. What "isolated" means here

`workers/quota/wrangler.staging.jsonc` deploys a **separate Worker**
(`sportsedge-quota-staging`) with its **own Durable Object namespace**. Staging
and production share code, not state, and not secrets.

Three properties make a staging run harmless to the real budget:

| Guard | How |
| --- | --- |
| The real account is not configured | `QUOTA_ACCOUNT_LIMITS` in the staging config lists `synthetic-*` accounts only. A reservation against `the-odds-api` gets **503 `limits_not_configured`** — the object will not spend without authoritative limits. |
| Seeding cannot reach a real account | `QUOTA_TEST_SEED_PREFIX=synthetic-`; the `/test/seed` route answers **403 `forbidden_account`** for anything else. |
| The secret is staging-only | A different `QUOTA_SHARED_SECRET` from production, so a leaked staging secret cannot sign a production request. |

The staging config sets `QUOTA_TEST_SEED=true` because acceptance runs must start
from a known state. The production config (`quota/wrangler.jsonc`) sets **no**
test variable, and the seed route answers 404 there.

## 2. Deploy staging (owner, ~2 minutes)

Run from `sports-edge/workers`, with the scoped token exported as in the access
document:

```sh
npm ci
npx wrangler deploy --config quota/wrangler.staging.jsonc
npx wrangler secret put QUOTA_SHARED_SECRET --config quota/wrangler.staging.jsonc
npx wrangler tail --config quota/wrangler.staging.jsonc   # leave running for the acceptance run
```

The deploy prints the URL: `https://sportsedge-quota-staging.<subdomain>.workers.dev`.
Record it. No route, no DNS record, no cron trigger is created.

## 3. Run acceptance

```sh
cd sports-edge/workers
QUOTA_BASE_URL=https://sportsedge-quota-staging.<subdomain>.workers.dev \
QUOTA_SHARED_SECRET=<the staging secret> \
node scripts/quota-acceptance.mjs --allow-seed
```

Expected last two lines:

```
18/18 checks passed
ACCEPTED
```

Exit code 0 means every check passed; any failure is printed with the response
body and the suite exits 1. The suite refuses to run without `--allow-seed`
(so a partial run cannot be mistaken for a pass) and refuses to run without an
`https?://` base URL.

## 4. What each check proves

The numbers map to the pre-merge review list.

| Check | Proves | Item |
| --- | --- | --- |
| health is public and carries no budget data | liveness leaks nothing | 6 |
| unauthenticated callers are rejected before anything else | auth precedes shape; no usage oracle | 2 |
| stale requests are rejected as stale, not mistaken for duplicates | freshness ≠ idempotency | 2 |
| a tampered body is rejected by the signature | the signature covers the body | 2 |
| a reservation without a request id is refused | the id is mandatory, and checked *after* auth | 2 |
| staging cannot reserve against the real provider account | real budget unreachable from staging | 2 |
| an unconfigured synthetic account cannot be spent from | fail closed, never trust the caller | 6 |
| the test seed route refuses non-synthetic accounts | test controls are bounded | 3 |
| one reservation is charged exactly once and is readable | the counter is real and durable | 5 |
| a duplicate request id is answered from the ledger | exact-request replay prevention | 4 |
| **a lost response never becomes a second charge** | commit-then-lost-response, the double-spend case | 4 |
| a different request id is a different reservation | idempotency is per id, not per body | 4 |
| the Worker limits cannot be raised by the caller | provider account limits are authoritative | 5 |
| the per-call cost cannot be declared free | `creditsPerRequest` is floored | 5 |
| two application instances share one account budget | one account-level counter across instances | 5 |
| corrupt persisted state refuses to spend and is reported as unreadable | malformed state is never reset to zero | 6 |
| UTC rollover starts a new day without resetting early | the day comes from the server clock | 6 |
| oversized and malformed input is refused without being booked | input bounds hold before spend | 2 |

The lost-response check is the important one. It does not simulate a lost
response — it creates one: a local proxy forwards the reservation to the Worker,
**waits for the Worker's answer** (so the object has certainly committed), then
destroys the client socket. The retried request uses the same id and comes back
`replayed: true` with the counter at 1.

## 5. Evidence

### 5.1 Local, real workerd runtime — 2026-11-29

Run against `quota/wrangler.staging.jsonc` under `wrangler dev --local`
(workerd, SQLite-backed Durable Object, no Cloudflare account):

| Suite | Command | Result |
| --- | --- | --- |
| Staging acceptance (18 checks) | `QUOTA_BASE_URL=http://127.0.0.1:8793 … node scripts/quota-acceptance.mjs --allow-seed` | **18/18 passed, ACCEPTED** |
| End-to-end client | `cd server && npm run test:quota-e2e` | **4/4 passed** |
| Worker integration | `cd workers && npm test` | 14/14 passed |
| Client unit | `node --import tsx --test server/test/dataEngine.quotaStore.test.ts` | 16/16 passed |

The end-to-end suite drives the **application's own classes**
(`HttpQuotaStub` + `DurableObjectQuotaStore`) against workerd and adds four
properties the raw HTTP suite cannot: the store's single retry after a lost
response, two independent stores meeting at one counter, a corrupt state surfacing
as `QuotaStoreError` from `read()`, and a dead store failing the reservation
closed.

### 5.2 Deployed staging — **not yet run**

| Field | Value |
| --- | --- |
| Date / operator | *(owner to fill)* |
| Staging URL | *(owner to fill)* |
| Commit deployed | *(owner to fill — expect the PR #65 head)* |
| Acceptance output | *(paste the 18 lines)* |
| Pre-flight numbers | plan / DO namespaces / cron / requests today |
| Audit-log lines | token created, deploy, secret set |
| `wrangler tail` line for the replayed request | `"replayed":true` |

Until this table is filled, the service is verified locally and **unverified on
Cloudflare**. PR #65 stays unmerged on that basis.

## 6. Zero-cost footprint, verified rather than assumed

After the acceptance run:

```sh
npx wrangler deployments list --config quota/wrangler.staging.jsonc
npx wrangler tail --config quota/wrangler.staging.jsonc --format json
```

- `wrangler tail` shows one `quota.decision` line per reservation with account,
  day, counters and duration — and no secrets or provider payloads.
- A single acceptance run is ~40 Worker requests and ~25 Durable Object writes,
  against a 100k/day free allowance.
- There is no cron trigger: `grep -c cron workers/quota/wrangler*.jsonc` is `0`
  for both configs, so the account's 5-trigger allowance is untouched.
- No KV, D1, R2 or DNS resource is referenced by either config.

## 7. Tear-down

```sh
npx wrangler delete --config quota/wrangler.staging.jsonc
```

Deletes the staging Worker and its Durable Object storage. Production is a
different Worker and is untouched. The app fails closed if it is still pointed at
the deleted URL (`degraded: true`, provider reads refused) rather than silently
falling back to an in-process counter.
