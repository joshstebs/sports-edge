# Shared Sports Data Engine — integration instructions

How each application adopts the layer, what it costs, and how to roll back.
Ordered by risk, lowest first. Nothing here requires a new service, a database
migration or a paid plan.

## 0. What adopting it looks like

Two shapes, pick per app:

- **Copy the folder** into the app (`src/lib/dataEngine/` + `src/lib/analytics/`).
  It has no dependencies and no SportsEdge imports, so it compiles as-is. This is
  how High-Five, HMbet and EdgeBoard should start: zero coupling, one PR, easy
  revert.
- **Call SportsEdge over HTTP** (`/api/data/health`, `/api/data/schema` today).
  Useful when the consuming app must not hold provider keys at all.

The schemas are the contract in both cases, so switching between them later is a
transport change, not a rewrite.

## 1. SportsEdge (reference implementation — done)

```ts
import { createDataEngine, buildEnvironmentProviders } from './lib/dataEngine/index.js';

const engine = createDataEngine({ providers: buildEnvironmentProviders(process.env) });
const client = engine.provider('the-odds-api:nba');

const envelope = await client.read(
  () => adapter.load(),                 // provider payload → canonical schema
  { key: 'nba:slate', ttlMs: 900_000, staleMs: 3_600_000 },
);

if (envelope.status === 'valid') {
  // safe to price from envelope.data
} else if (envelope.status === 'stale') {
  // show it, labelled with envelope.freshness.ageSeconds
} else {
  // envelope.reason.code explains why: render it, do not invent a pick
}
```

Wiring already in place:

- `server/src/routes/dataEngine.ts` → `GET /api/data/health`, `GET /api/data/schema`
- `server/src/app.ts` → mounted at `/api` next to `monitorRouter`

Not in place yet, on purpose: the existing provider chain in `providers/` is
untouched (a separate PR is repairing it). Replacing it is a follow-up.

**Env:** reuses `THE_ODDS_API_KEY` / `ODDS_API_KEY`. With neither set, every read
returns `unavailable` with `not_configured` — a labelled state, not a crash.

## 2. High-Five (Next.js 16 + vinext / Cloudflare Workers)

Highest-value second consumer: it already targets Workers, so it exercises the
same code on a second runtime.

1. Copy `server/src/lib/analytics/` → `src/lib/analytics/` and
   `server/src/lib/dataEngine/` → `src/lib/dataEngine/`.
2. Create `src/lib/dataEngine/worker.ts`:

```ts
import { createDataEngine, createTheOddsApiAdapter } from './dataEngine/index.js';

export function engineFor(env: { THE_ODDS_API_KEY?: string; CACHE: KVNamespace }) {
  const adapter = createTheOddsApiAdapter({ league: 'nba', apiKey: env.THE_ODDS_API_KEY });
  return createDataEngine({
    providers: [{ descriptor: adapter.descriptor, load: adapter.load }],
    cacheStore: kvCacheStore(env.CACHE),   // implement CacheStore over KV
  });
}
```

3. Implement `CacheStore` in ~17 lines over `KVNamespace`:

```ts
read: (key) => env.CACHE.get(key, 'json') as Promise<CacheEntry | null>
write: (entry) => env.CACHE.put(entry.key, JSON.stringify(entry), { expirationTtl: 600 })
delete: (key) => env.CACHE.delete(key)
```

4. For spend protection across isolates, back `QuotaStore` with KV as well
   (read-modify-write is fine at these volumes; use a Durable Object if two
   isolates must be strictly consistent).

Do **not** keep an in-process cache as the only cache on Workers: isolates are
short-lived, so a `MemoryCacheStore` there re-spends credits on every cold start.

## 3. HMbet (Vite + TanStack Start, Drizzle/Postgres, `server/`)

Same folder copy into `src/lib/`. Its existing Drizzle schema already keeps
graded bets, so:

1. use `evAt` + `consensusForSide` where it prices edges today;
2. persist `QuoteRequest`-keyed snapshots through the existing DB rather than a
   new table, or implement `CacheStore` over the DB if quotes are already stored;
3. adopt `hitRateInterval` on any displayed percentage, so a 6/8 record is not
   rendered as a precise 75%.

No migration is required to adopt the layer; only optional caching persistence
would touch the schema.

## 4. EdgeBoard (Next.js + Cloudflare, vitest — Edison's)

Proposal only; nothing written to that repository.

1. Copy `lib/analytics/` for `intervals`, `calibration` and `backtest` first —
   lowest risk, pure functions, and it already has vitest.
2. Copy `lib/dataEngine/` only when it needs live quotes; its `cloudflare.config.ts`
   means the same KV-backed `CacheStore` pattern as High-Five applies.
3. Reuse `QuoteRequest`/`MarketQuote` verbatim so a price quoted in EdgeBoard and
   SportsEdge is the same object, with the same freshness rule.

## 5. Coordination with the open provider-reliability PR

PR #62 (`fo/odds-pipeline-reliability`) repairs `providers/oddsApi.ts`,
`providers/espn.ts` and adds `test/oddsApiIntegrity.test.ts`. This work touches
**none** of those files:

- new code lives in `server/src/lib/dataEngine/**` and `server/src/routes/dataEngine.ts`;
- the only edit to an existing file is two lines in `server/src/app.ts`
  (import + mount);
- test files are `server/test/dataEngine.*.test.ts`.

Merge order therefore does not matter, and neither change lowers a threshold or
synthesises data. When the layer eventually replaces the legacy chain, PR #62's
fixes are the reference for what "correct" looks like per provider
(NHL sport key, empty-bookmaker handling, unavailable-vs-not-found).

## 6. Operating it

- **Freshness:** `quoteMaxAgeSeconds` per provider descriptor (The Odds API: 900).
  A consumer should show `envelope.freshness.ageSeconds`, and must not treat
  `stale` as `valid`.
- **Budget:** `QuotaGuard` defaults in `buildEnvironmentProviders` are 200
  requests/day with a 50-credit reserve, sized for a free-tier key. Raise
  deliberately, per environment.
- **Monitoring:** poll `GET /api/data/health`. Watch `state === 'open'`,
  `lastErrorKind === 'quota_exhausted'` and rising `failures`.
- **Alerting:** treat `quota_exhausted` as a spend event, not an outage; the
  provider is fine and the app should fall back to labelled research output.

## 7. Rollback

Everything is additive. Removing the import and the two mount lines in `app.ts`
restores the previous behaviour exactly; deleting the two directories removes the
layer. No schema, storage, provider or pick-gating behaviour changes.

## 8. Verification performed for this change

```
npx tsc -p server/tsconfig.json --noEmit     0 errors
node --import tsx --test test/dataEngine.*   43 pass, 0 fail
```

Not verified, and not claimed: live provider responses, real odds, or the effect
of this layer on pick quality. No API calls were made and no credits spent —
every test runs against deterministic fixtures marked `fixture: true`.
