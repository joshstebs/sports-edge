# Shared Sports Data Engine — architecture

A reusable data-provider and analytics layer that SportsEdge runs today and that
High-Five, HMbet and EdgeBoard can adopt without a rewrite. It is a **library**,
not a service: no new process, no new vendor, no new bill.

Status: implemented in SportsEdge as the reference implementation
(`server/src/lib/dataEngine/`). Not yet wired into any other application.

## 1. Why this exists

Each app currently talks to odds/stats providers itself, which produces three
recurring failures:

1. **Silent failure read as "no data".** A provider returns 503 or an empty body,
   the adapter returns `[]`, and the UI says "no games today". Nothing
   distinguishes an outage from an off-season.
2. **No shared definition of "current".** One app treats a 20-minute-old price as
   live; another fails closed at 15 minutes. A pick verified in one is not the
   same pick in the other.
3. **Unbounded spend.** A retry loop, a cache that stores failures, or a cron that
   re-runs per user can burn a month of credits in an afternoon, with no single
   place that knows the budget.

Everything below is aimed at those three, in that order.

## 2. Layers

```
  adapters/            provider payload → canonical schema
      ↓
  provider.ts          the one call pipeline (guards → cache → fetch → envelope)
      ↓
  cache.ts             TTL + single-flight dedupe + negative-result policy
  rateLimit.ts         token bucket (rate) + QuotaGuard (money)
  health.ts            circuit breaker + health snapshots
  errors.ts            one taxonomy for every failure
  state.ts             valid | stale | unavailable envelopes
      ↓
  analyticsBridge.ts   de-vig, consensus, CLV, correlation, intervals
      ↓
  lib/analytics/*      the existing dependency-free statistics toolkit
```

`types.ts` and `normalize.ts` sit alongside: the canonical schemas and the
conversions (league, team, player, market, stable ids) that make two providers
comparable.

## 3. The contract that matters

Every read returns a `DataEnvelope<T>`:

```ts
{
  status: 'valid' | 'stale' | 'unavailable',
  data: T | null,
  freshness: { ageSeconds, maxAgeSeconds, capturedAt },
  reason: { code, message, providerId?, errorKind?, retryable?, retryAfterMs? } | null,
  provenance: { providerId, source, observedAt, retrievedAt, fixture? } | null,
  degraded: DegradedNote[]
}
```

- **`valid`** — data exists and is inside its window. Safe to price from.
- **`stale`** — data exists but cannot be proven current: expired, **or the
  timestamp is missing, unparseable, or far in the future**. It is *returned*,
  labelled with `freshness.problem` (`missing` / `invalid` / `future` /
  `expired`), and `isUsable(env)` is `false`, so stale data cannot be used
  accidentally by a truthiness check.

Freshness fails closed. A timestamp ahead of now by more than the skew tolerance
(default 120 s) is rejected rather than clamped to age 0, and an absent or
invalid timestamp is never treated as current — both would otherwise let a
provider that stopped sending timestamps, or a clock jump, publish old data as
live.
- **`unavailable`** — no data, with a mandatory reason code. This is a normal
  response: off-season, missing key, exhausted budget and provider outage are all
  expected states that a UI must render honestly.

Freshness is computed from the **provider's observation time**, not the request
time. A cached copy of an old observation is still old data.

Reason codes: `not_configured`, `provider_error`, `no_data`, `quota_exhausted`,
`guard_blocked`, `invalid_payload`, `not_found`.

## 4. The call pipeline

Order is deliberate; each step is cheaper than the next:

1. **Circuit breaker** — an open circuit returns `guard_blocked` without a call.
2. **Cache** — fresh entries return immediately; expired entries inside the stale
   window return labelled `stale`.
3. **Spend guard** — `QuotaGuard` reserves one request against the daily
   request/credit budget. Refusal is `quota_exhausted`, not an exception.
4. **Rate limit** — token bucket; refusal is `guard_blocked` with a retry hint.
5. **Single-flight dedupe** — concurrent identical reads share one load *and one
   quota charge*. Steps 3–5 run inside the single-flight for exactly that reason.
6. **Fetch** — one timeout, one JSON parse guard (`ProviderHttp`).
7. **Map and validate** — unmappable rows are collected in `skipped`, never
   silently dropped.
8. **Cache on success only** — empty results and failures are never cached, so a
   transient outage cannot become a five-minute "no games".
9. **Record health** — success/latency or failure kind, then the envelope.

## 5. Error taxonomy

| Kind | Meaning | Retryable | Counts toward circuit |
| --- | --- | --- | --- |
| `not_configured` | no credential; provider never called | no | no |
| `auth` | credential rejected | no | yes |
| `quota_exhausted` | plan credits spent (401/402 with a quota body) | no | no |
| `rate_limited` | 429 / short-term cap | yes | yes |
| `timeout` | no response inside the deadline | yes | yes |
| `network` | socket/DNS failure | yes | yes |
| `server_error` | 5xx | yes | yes |
| `invalid_payload` | 2xx body that is not the expected shape | no | yes |
| `not_found` | event/market/player does not exist | no | no |
| `no_data` | valid answer with nothing in it | no | no |
| `guard_blocked` | local budget/circuit refused the call | depends | n/a |

Two distinctions are load-bearing: a **401 with a quota body** is
`quota_exhausted`, not `auth` (a misconfigured key must not look identical to an
empty plan), and **`no_data`/`not_configured` never open the circuit** (an
off-season league must not disable the provider for every other league).

## 6. Caching, rate limits, spend

- `TtlCache` works against a `CacheStore` interface. `MemoryCacheStore` is the
  default for a single process; a Cloudflare KV or Durable Object adapter
  implements the same three methods.
- **Negative caching is opt-in.** `set(..., { allowNegative: true })` records an
  explicit "no rows" answer; anything else that is empty is simply not stored.
- `TokenBucket` caps request *rate* (burst + sustained).
- `QuotaGuard` caps *money*: `dailyRequests`, `dailyCredits`,
  `creditsPerRequest`, and `reserveCredits` so the tail of a budget is never
  spent on routine refreshes. State is per UTC day and persists through a
  `QuotaStore`, so a restart does not refresh the budget.

**Reservation is atomic, and fails closed.** A read → check → write sequence is
not safe: two concurrent requests both read `credits: 9` against a limit of 10
and both proceed. Reservations now run inside a serialized critical section, and
delegate to the store when the store is atomic (`DurableObjectQuotaStore`), which
is what makes the guarantee hold across isolates rather than just within one.
`server/test/dataEngine.regression.test.ts` reproduces the old overspend first,
then proves one winner out of five competing requests.

**The budget belongs to the account, not the league.** `quotaAccount.ts` keeps one
`QuotaGuard` per provider account in a process registry, so every league — and any
second app — draws on one counter and one lock. Per-league limits were a real
over-spend: four leagues at 200/day each permit 800 requests against a shared
500-request key, and each league stays "within budget" while the account drains.
Requests carry a lease label (`nba`, `edgeboard`) for attribution only; leases
never divide the limit. Registering one account twice with different limits, or
with two different stores, throws rather than creating a second budget.

**Repeated empties stop spending.** `EmptyResponseBreaker` pauses a query after
`threshold` (default 3) consecutive empty answers and refuses further calls for
`cooldownMs` (default 60 s) *without contacting the provider*; any real data clears
the streak. Empty answers are deliberately not cached, so without this a polling
client on a quiet slate would spend the day's credits producing nothing.

**Fresh is not the same as sound.** A payload can be one second old and still
carry a market with a missing outcome or a `null` price. `integrity.ts` inspects
every market: a market is quoted only when all of its outcomes map to a side and
carry a plausible American price (|price| ≥ 100). One bad leg excludes the whole
market, `integrity.ok` becomes false, and `isUsable()` returns false — the rows stay
inspectable, but nothing may price a bet from them.

Quota storage has two rules:

1. **Fail closed.** If the store cannot be read or written, the reservation is
   *refused* (`degraded: true`), never allowed. An unreadable budget is not an
   unlimited budget, and a provider call is not made.
2. **Be durable.** `MemoryQuotaStore` resets on every deploy, cold start and
   crash. It is for development only. Production needs a Durable Object (or
   another backend with compare-and-set); **KV alone is not sufficient**, because
   it has no atomic read-modify-write — the regression suite demonstrates two
   guards sharing KV both spending the last credit.

Limits and reservation sizes are validated at construction and per call: any
`NaN`, `Infinity`, negative, fractional or zero limit, and any reservation that
is not a whole number ≥ 1, raises `QuotaConfigurationError`. Unchecked, a `NaN`
limit makes every comparison false — which silently means "always allowed".

## 7. Health and monitoring

`ProviderHealthMonitor` tracks requests, successes, failures, consecutive
failures, average latency, last error kind and circuit state
(`closed → open → half_open`). A half-open state admits exactly **one** trial; a
failed trial re-opens the circuit at once, a successful one closes it.

`GET /api/data/health` (SportsEdge) reports that per provider, plus quota usage,
limiter state and cache occupancy. It performs no provider calls, so it is free
to poll. `GET /api/data/schema` publishes the schema version and the contract
rules, so a consumer can detect a breaking change.

## 8. Analytics reuse

`analyticsBridge.ts` is a thin adapter over `server/src/lib/analytics/*`: no
statistics are reimplemented. It provides `devigByBook`, `consensusForSide`,
`clvBetween`, `evAt`, `hitRateInterval` and `correlationReport`.

Two deliberate limits, because guessing would be worse than refusing:

- de-vig requires a complete market per book; a single-sided price is skipped
  rather than completed with an invented complement;
- `legsFromQuotes` only converts `over`/`under` quotes into parlay legs, because
  `ParlayLeg.side` has no home/away concept. Pretending a moneyline price is an
  over would corrupt the opposing-leg detection it feeds.

## 9. Cloudflare compatibility

The layer uses only `fetch`, `AbortSignal.timeout`, `Promise` and timers — no
`node:` imports, no filesystem, no `process` in library code (only
`buildEnvironmentProviders`, which the Worker build does not call). To run it in
a Worker:

1. pass `fetchImpl` if the runtime needs a binding-specific fetch;
2. implement `CacheStore` over KV — cache entries are idempotent and getting one
   wrong costs a request, not money;
3. back `QuotaStore` with a **Durable Object**, not KV. The object serializes
   reservations for one provider id, so two isolates cannot both spend the last
   credit. `DurableObjectQuotaStore` is the client; the object calls
   `applyReservation` and persists the returned usage, so client and server share
   one definition of "does this fit" (see `docs/data-engine/integration.md`);
4. construct one engine per isolate and reuse the clients.

Nothing needs a long-lived process, a socket or a background timer, so cold
starts are cheap and behaviour is identical on Vercel and Workers.

## 10. What is implemented, and what is not

Implemented and tested here: schemas, normalisation, state semantics, cache and
dedupe, rate limiting, quota/spend protection, health and circuit breaking, error
classification, HTTP layer, The Odds API adapter with a deterministic fixture
adapter, analytics bridge, health/schema routes.

Not implemented, deliberately:

- **Live verification.** No provider keys and no paid calls exist in this
  environment, so no claim is made that a live payload maps correctly — only
  that the mapping is exercised against recorded-shape fixtures.
- **Other providers.** SportsGameOdds, SharpApi, PropLine and ESPN adapters are
  the next step, one file each, same interfaces.
- **Migration of SportsEdge's existing provider chain.** That path
  (`providers/oddsApi.ts` et al.) is being repaired in a separate PR; replacing it
  is a follow-up with its own testing, not part of introducing the layer.
- **Line-movement history.** Needs one writer and a shared store; out of scope
  until the layer is consumed by a second app.

## 11. Tests

`server/test/dataEngine.*.test.ts` — 84 cases, deterministic, no network, no keys:

| File | Covers |
| --- | --- |
| `dataEngine.contract.test.ts` | freshness boundaries, fail-closed timestamps, stale/unavailable semantics, league/team/market canonicalisation, stable ids |
| `dataEngine.cache.test.ts` | TTL, stale window, negative-result policy, dedupe, retry-after-failure, bounded store |
| `dataEngine.guards.test.ts` | token bucket, request/credit budgets, UTC rollover, circuit open/half-open/close, error classification |
| `dataEngine.adapter.test.ts` | full mapping, skipped-row reporting, timestamp fallbacks, cache hit, stale labelling, no-data, circuit trip, spend refusal, dedupe, HTTP classification, health report |
| `dataEngine.regression.test.ts` | the independent-review findings: quota races, fail-closed freshness, durable quota, config validation, storage-failure refusal, cache isolation, oversized payloads, credential redaction, retry accounting, shadow path |
| `dataEngine.integration.test.ts` | account quota shared across leagues and across two apps (plus the refusals for a second budget or a second store), market integrity for missing outcomes and invalid prices, empty-response pausing, and the shadow endpoint over real HTTP with mocked providers |

Merged with PR #62, the whole server suite is **405 pass / 0 fail** (frontend 35
pass), both typechecks 0 errors, both builds exit 0. Merge order, verification
after each merge and the rollback plan are in [`merge-plan.md`](./merge-plan.md);
per-app sequencing for EdgeBoard, High Five and HMbet is in
[`integration-roadmap.md`](./integration-roadmap.md).

Two bugs were found by these tests and fixed: a half-open circuit allowed a
burst instead of one probe, and concurrent reads charged quota once per caller
instead of once per call.
