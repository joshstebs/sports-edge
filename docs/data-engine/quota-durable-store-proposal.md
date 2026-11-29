# Durable account-level quota on existing Cloudflare infrastructure — zero-cost proposal

**Status:** **superseded** by the implementation in
`docs/data-engine/quota-durable-store.md` (PR #65). Kept for the decision
record: it explains why Durable Objects, why $0, and which free-tier limits were
checked. Do not read it as the shipped interface — the implementation adds
authoritative per-account limits, request-id idempotency and persisted-state
validation, which this proposal does not describe.
**Date:** 28 November 2026 (superseded 29 November 2026)
**Scope:** replacing the in-process quota registry with a durable, cross-isolate
store for the The Odds API account budget, at **$0/month** on infrastructure
already in the Cloudflare account.

## 1. The problem this closes

`QuotaAccountRegistry` (`server/src/lib/dataEngine/quotaAccount.ts`) guarantees
**one guard per account per process**. That is correct for a single long-lived
server and wrong for a fleet: each Vercel instance (and each worker thread,
after a cold start) has its own registry and its own counter, so N instances
each spend up to the full daily limit. The account-level fix is only truly an
account-level fix when the counter lives outside the process.

`QuotaStore` already anticipates this — `rateLimit.ts` reserves through
`store.reserve()` when the store is atomic, falls back to a serialized
read/check/write when it is not, and **fails closed** on any store error.
`DurableObjectQuotaStore` (`quotaStore.ts`) is written and unit-tested against a
stub, but the Worker-side object it talks to does not exist yet. That is the
only missing piece.

## 2. Why Cloudflare, and why it costs nothing

The account already runs a production Worker: `joshbox-studio`
(`joshbox/wrangler.jsonc`, `workers_dev: false`) with a D1 database
`joshbox-media-budget` and an R2 bucket. So the plan, the account and the
deployment path exist today; this adds one Worker inside the same account.

Cloudflare's own documentation (checked 28 Nov 2026, `workers/platform/pricing`,
`workers/platform/limits`, `durable-objects/platform/limits`):

| | Workers Free |
| --- | --- |
| Durable Objects | **Available**, SQLite storage backend only |
| Durable Object requests | 100,000 / day |
| Durable Object SQLite rows read | 5,000,000 / day |
| Durable Object SQLite rows written | 100,000 / day |
| Durable Object stored data | 5 GB / account |
| Worker requests | 100,000 / day |
| Worker CPU time | 10 ms / request |

A Durable Object is the right primitive because it is **single-threaded per
object**: two concurrent `reserve()` calls for one account are serialized by
the platform, not by `async` luck. D1 would need the same atomicity won by hand
in SQL; Workers KV has no compare-and-set at all and is disqualified for
quota — it stays correct only for the idempotent cache, which is what the code
already says (`quotaStore.ts` header).

### Projected usage against the free limits

The Odds API budget is 200 requests/day. One provider call = one `reserve`, plus
one `usage` read when a dashboard or `/api/data-engine` snapshot is taken.

| Metric | Projected | Free limit | Share |
| --- | --- | --- | --- |
| DO requests | ~500 / day | 100,000 / day | 0.5% |
| Rows written | ~400 / day | 100,000 / day | 0.4% |
| Rows read | ~1,000 / day | 5,000,000 / day | 0.02% |
| Storage | < 1 MB | 5 GB | ~0% |

Even a 10× increase in traffic stays under 5% of the free request allowance.
The quota Worker is not on the site's request path — it is touched once per
provider fetch, not once per page view — so it does not compete with JoshBox's
Worker allowance in any meaningful way.

## 3. Design

One Worker, one Durable Object class, one object per provider account.

```
sportsedge-quota (Worker route, HTTPS)
  POST /accounts/:accountId/reserve   -> ReservationResult
  GET  /accounts/:accountId/usage     -> QuotaUsage | null
  class QuotaAccount (Durable Object, SQLite-backed)
    idFromName(accountId)             -> one object per account budget
```

Inside the object:

1. `blockConcurrencyWhile` is not needed for correctness — a DO handles one
   request at a time — but the storage write and the response are one unit, so
   a crash mid-reservation cannot record spend that was never returned.
2. The object imports the **same** `applyReservation()` from `quotaStore.ts`.
   Client and server therefore cannot disagree about the arithmetic, which is
   the failure mode that makes two quota implementations worse than one.
3. Usage is stored per UTC day under a key like `usage:2026-11-28`, with the
   previous day's row kept for audit; a new day starts from zero without a
   migration.
4. `limits` travel with the request and are validated on the object side too,
   so a stale client cannot widen a budget.

### How the app talks to it

The app does not run on Cloudflare, so `DurableObjectQuotaStore` needs an HTTP
stub rather than a Workers binding:

```ts
// server/src/lib/dataEngine/quotaStore.ts (additive, ~40 lines)
export class HttpQuotaStub implements QuotaObjectStub {
  constructor(private baseUrl: string, private sign: (body: string) => Promise<Record<string, string>>) {}
  async fetch(input: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) {
    const url = new URL(input);
    const body = init?.body ?? '';
    return fetch(`${this.baseUrl}${url.pathname}`, {
      method: init?.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...(await this.sign(body)) },
      ...(body ? { body } : {}),
    });
  }
}
```

Wiring stays where it is today — `index.ts` passes a store into
`resolveQuotaAccount()`; no call site changes:

```ts
const store = process.env.QUOTA_STORE === 'durable'
  ? new DurableObjectQuotaStore(new HttpQuotaStub(process.env.QUOTA_WORKER_URL!, sign), THE_ODDS_API_ACCOUNT_ID)
  : undefined;                       // in-process, dev only
```

**Authentication:** HMAC-SHA256 over `timestamp + path + body` with a shared
secret held as a Worker secret and a host env var. Replay window 60 s. No
Cloudflare API token is needed at runtime and none is stored in the app.

## 4. Failure behaviour (the part that decides whether this is safe)

| Situation | Behaviour | Why acceptable |
| --- | --- | --- |
| Worker returns 5xx / times out | `reserve` throws → `QuotaGuard` returns `allowed:false`, `degraded:true` | Unreadable budget is not an unlimited budget; optional data goes stale, research output is labelled |
| Free-plan daily cap reached (100k) | Requests fail → same refusal path | Fails closed; the app still serves cached/last-good data |
| Object cold start | One extra ~50–200 ms on that provider call | Quota is checked once per provider fetch, not per user request |
| Two instances race for the last credit | Exactly one `allowed:true` | The DO serializes; this is the property being bought |
| Secret rotated incorrectly | All reservations refused (401 → throw) | Fails closed, visibly, not silently permissive |

The guard's existing contract already covers these: refuse, mark `degraded`,
never guess.

## 5. Verification plan (all local, $0, no deployment)

`wrangler dev` with `--local` and isolated storage:

1. **Atomicity** — fire 10 concurrent `reserve` calls at a budget with 1 credit
   left; assert exactly one `allowed:true` and `credits === limit`.
2. **Durability** — reserve, terminate and restart the dev Worker; assert the
   counter survives (`wrangler dev` persists to `.wrangler/state`).
3. **Cross-instance** — run two app processes against one Worker; assert the sum
   of their reservations never exceeds the limit (replaces the in-process-only
   test in `dataEngine.integration.test.ts` case 3a with a real cross-process one).
4. **Day rollover** — inject the clock; assert usage resets on a new UTC day and
   yesterday's row is retained.
5. **Outage** — point the store at a closed port; assert `allowed:false`,
   `degraded:true`, and that the pipeline degrades instead of spending.
6. **Replay/forgery** — assert a stale timestamp and a wrong signature are
   rejected with 401 and produce a refusal, not an allow.
7. **Same maths** — property test that the object's decision equals
   `applyReservation()` for the same inputs (it imports the function, so this
   guards against drift if it is ever inlined).

## 6. What it costs to build

Roughly one focused session: ~150 lines of Worker + DO, ~40 lines of stub, one
schema-free storage layout (no migrations), the seven tests above, and a short
`docs/data-engine/quota-durable-store.md` runbook. No dependency changes on
either side (`wrangler` is a dev tool for the Worker only; the server keeps
`fetch`).

## 7. Decision and what is being asked

**Recommendation:** do it, on the existing Cloudflare account, before a second
consumer application is allowed to draw on the Odds API key. Until then the
account budget is enforced per process, which is correct for one instance and
over-permissive for a fleet — the blocker recorded in `merge-plan.md`.

This proposal deliberately does **not** ask for:

- a Workers Paid plan — Durable Objects with SQLite storage are on Workers Free;
- a new vendor — the account, Worker deployment path and D1 already exist;
- a deployment — nothing is created, published or enabled by this document;
- live provider traffic — every check above runs on fixtures and a local Worker.

**Approval needed for exactly one thing:** permission to create the
`sportsedge-quota` Worker and its Durable Object namespace in the existing
Cloudflare account, then deploy it to a staging URL and flip
`QUOTA_STORE=durable` in a preview environment only. Rollback is a single env
var (`QUOTA_STORE=memory`) — no data migration, no schema change, no spent
credit.

## 8. Risks, stated plainly

- **New runtime surface.** A Worker the app now depends on for spend control is
  a new thing that can page you. Mitigated by fail-closed behaviour and by the
  env-var rollback, but it is real: today, an outage in the app's own process
  cannot block spend, and after this it can.
- **Free-plan caps are per account, shared with JoshBox.** 0.5% projected usage
  leaves headroom, but a runaway loop would hit 100k DO requests before the
  quota itself stops it. A per-object request counter and an alert at 70% is
  cheap insurance.
- **Latency on the provider path.** ~100 ms per provider call at 200 calls/day is
  irrelevant to correctness and slightly slow to first data; it does not affect
  page TTFB.
- **Two implementations of "does it fit".** Avoided by importing
  `applyReservation()` in the Worker, but only if the Worker lives in this repo
  (`workers/quota/`) and is tested by the same suite. A separate repo would
  reintroduce the risk.
