# Sports Odds Supercenter — value assessment and proposed architecture

Status: **assessment only. Nothing in this document is implemented.** It exists so a
consolidation decision is made on evidence rather than enthusiasm, as required
before any major cross-app refactor.

## 1. The question

Should Harbour & Main run one shared service ("Sports Odds Supercenter") that
supplies odds, props, injuries, schedules and model inputs to SportsEdge,
High-Five, HMbet and SportsPulse, instead of each app calling providers itself?

## 2. What already exists per app

| App | Repo | Stack | Data + odds today | Overlap |
|---|---|---|---|---|
| SportsEdge | `joshstebs/sports-edge` | Express + React/Vite, Vercel | MLB Stats API, ESPN, Savant, The Odds API, SportsGameOdds, SharpApi, PropLine, Open-Meteo, nflverse | Highest — already a multi-provider aggregator with caching, freshness gates and provenance labels |
| High-Five | `joshstebs/High-Five` | Next.js + vinext, Cloudflare Workers target, Neon | Provider keys via env, Workers R2/SQLite bindings | Prop research, projections, chat |
| HMbet | `joshstebs/HMbet` | TypeScript, "V2 based off Edgeboard" | Own odds path | Betting UI + odds |
| SportsPulse | `joshstebs/sportsplse` | TypeScript | Own feeds | Scores/pulse |
| SportsPulse-Alt | `joshstebs/SportsPulse-Alt` | TypeScript | Own feeds | Duplicate of the above |

SportsEdge is by a wide margin the most mature data layer: provider adapters,
`cacheGet`/`cacheSet` TTL caching, 800 ms paced fetches, a 15-minute quote
freshness rule, per-source provenance, and an explicit "unavailable" contract
instead of fabricated values. Any shared service would mostly be **SportsEdge's
provider layer, extracted**.

## 3. Does consolidation create genuine value?

Yes, but not yet, and not as a new app.

**Real value it would create**

- One cache and one rate-limit budget across four apps, instead of each app
  paying for the same The Odds API / SportsGameOdds / SharpApi calls.
- One definition of "current price" (age, source, book, consensus) so a pick in
  one app can never be verified by a looser rule than another.
- One injury/lineup truth source, which is the highest-risk data class: a stale
  "active" status is how a bad pick gets published.
- Lower maintenance: adding a provider or fixing a parser happens once.

**Costs and risks that argue against doing it now**

- A shared service is a single point of failure for four products; today one
  provider outage degrades one app.
- SportsEdge deliberately fails closed on stale prices. Sharing that policy
  forces HMbet, High-Five and SportsPulse to adopt it, which is a product change
  in each, not a refactor.
- The apps do not share runtime: SportsEdge runs on Vercel (Node/Express),
  High-Five targets Cloudflare Workers. A shared service must therefore be
  HTTP-only — no shared in-process cache, no shared module imports.
- Quota accounting: one shared key across four apps makes per-app attribution
  and abuse control harder without a gateway layer.
- The free tiers that make this affordable are per-key, so centralisation does
  not by itself reduce cost unless the cache hit rate is high. SportsEdge's own
  cache already covers repeat reads within a single app.

**Recommendation: do not build a new app. Extract, don't consolidate.**

Phase 1 (cheap, reversible, high value): make SportsEdge's provider layer
callable as an internal HTTP contract — `GET /api/market/quote`, `GET
/api/market/slate`, `GET /api/availability/player` — reusing the existing
adapters, cache and provenance fields. High-Five consumes it first because it
already deploys to Workers and can call an external origin.

Phase 2: only if two apps are genuinely consuming Phase 1, move the adapters to
a standalone Worker (static + fetch handler, Cloudflare-compatible, no Node
APIs) and point SportsEdge at it. Keep the response schema identical so the
cutover is a base URL change.

Phase 3: add line-movement history (a time series of quote snapshots) once there
is one writer. This is the only feature that strictly requires centralisation:
movement data is only meaningful if every app records into the same store.

## 4. Proposed contract (if Phase 1 proceeds)

```json
GET /api/market/quote?sport=nba&event=<id>&market=points&player=<name>
{
  "available": true,
  "source": "api.sportsgameodds.com",
  "book": "consensus",
  "line": 24.5,
  "over": -110,
  "under": -112,
  "checkedAt": "2026-11-28T14:02:11Z",
  "bookCount": 5,
  "isAlternate": false,
  "freshness": { "maxAgeSeconds": 900, "verified": true },
  "devig": { "method": "proportional", "overPct": 51.2, "underPct": 48.8, "vigPct": 4.7 }
}
```

Rules the contract must keep, copied from SportsEdge because they are the reason
its output is trustworthy:

1. `available: false` plus a `reason` is a valid, expected response.
2. `checkedAt` is the provider's observation time, never the request time.
3. No default line, price, probability or injury status is ever synthesized.
4. `devig.method` is reported so a consumer can explain the number it shows.
5. Caching is server-side and keyed by sport + event + market; consumers never
   receive a cached value labelled as live.

## 5. Infrastructure fit

- Cloudflare Workers: the contract is stateless JSON over HTTP, so it is Workers
  compatible. Avoid Node-only APIs in the extracted adapters; SportsEdge's
  adapters use `fetch` and timers only.
- Oracle Free Tier: a single small container running the same Express provider
  layer is sufficient for Phase 1/2 at these request volumes.
- No paid infrastructure is required for any phase. The Odds API, SportsGameOdds,
  SharpApi and PropLine keys already in use are the only cost centres, and a
  shared cache reduces rather than increases their call volume.
- Cross-app caching requires a shared store. Upstash Redis is already a
  SportsEdge dependency for durable state; it is the natural Phase 2 cache. Do
  not add a second cache vendor.

## 6. Reuse map from the recently forked repositories

| Source | License | What is worth taking | Taken? |
|---|---|---|---|
| `joshstebs/BetIQ` | MIT | Two-way no-vig estimation (`backend/devig.py`); fractional Kelly sizing (`backend/kelly.py`); calibration-drift thresholds (10 pp warn / 20 pp critical); CLV tracking | Devig and Kelly **implemented** in SportsEdge (`server/src/lib/devig.ts`, `server/src/lib/stakeSizing.ts`) with tests. Drift thresholds already existed in SportsEdge's diagnostics. |
| `joshstebs/BetTrack` | MIT | Best-price shopping across books; line-movement history; Postgres/Prisma schema for settled bets | **Not taken.** Requires a new datastore (Postgres/Prisma) that does not fit Vercel + Workers without new paid infrastructure. Line movement is deferred to Supercenter Phase 3. |
| `joshstebs/High-Five` | private | Workers/vinext build target; Neon persistence pattern | **Not taken yet.** Relevant to Supercenter Phase 2 Workers packaging, not to a pick-generation fix. |
| `joshstebs/HMbet`, `sportsplse`, `SportsPulse-Alt` | private | UI/odds surface only | **Not reviewed for code reuse** — no unique data layer beyond what SportsEdge already has, and no clone credentials were available in this environment. |

Deliberately **not** reused: BetIQ's ML stack (scikit-learn GBM). SportsEdge's
model is a transparent empirical Beta-binomial estimator whose inputs are
official game logs; swapping in an opaque model would remove the auditability
that every pick currently depends on, and is a separate decision with its own
backtesting requirement.

## 7. Explicit non-goals

- No new application, service or vendor in this change.
- No change to how picks are gated, ranked or verified.
- No deployment, and no production cutover.
