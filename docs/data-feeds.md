# Data feeds and provider extraction

This document records the current provider layout, the diagnostics that expose
it, and the extraction that the Supercenter workspace needs. It is grounded in
the code as it exists; anything not implemented is listed as a blocker rather
than described as finished.

## What the diagnostics dashboard reports

`GET /api/predictions/diagnostics/feeds` (session-authenticated, read-only) and
the **Data Feeds** view in the app answer:

| Question | Field |
|---|---|
| Available games | `games[]` — per league, with `gameCount` and each fixture |
| Available player statistics | `playerStats[]` — roster size read from a real roster |
| Odds provider availability | `oddsProviders[]` — configured + observed health |
| Missing or stale odds | `odds` — `missing`, `stale`, `reportingProviders` |
| Candidates evaluated | `candidates.evaluated` |
| Rejection reasons | `rejectionReasons` |
| Verified recommendations | `candidates.verifiedRecommendations` |
| Research-only candidates | `candidates.researchCandidates` |
| Provider errors and quota | `providerErrors[]`, `quota[]` |

Every value is observed. A league with no scheduled games reports `gameCount: 0`
and an empty list; it never invents fixtures, statistics, prices or picks.

### Telemetry sources

- `server/src/lib/providerTelemetry.ts` — per-provider success/failure counters,
  last success/failure timestamps, redacted error text, optional quota. Health is
  derived by `classifyObservation` (`ready` / `degraded` / `stale` / `failing` /
  `unconfigured` / `never-queried`).
- `server/src/lib/screenRunTelemetry.ts` — the most recent screener funnel per
  league (`modelEvaluations`, `qualifiedCandidates`, `verifiedCandidates`,
  `researchCandidates`, gates). Dependency-free by design: the screener imports
  it, so it must not pull in the LLM client.
- `server/src/lib/feedDiagnostics.ts` — composes the snapshot. It reads live
  slates and one real roster per league, then merges telemetry.

`getConsensusSlatePrices` (`server/src/providers/slateDiscovery.ts`) records
which tier actually answered (SportsGameOdds → PropLine → SharpAPI), so the
dashboard reports the provider that supplied prices rather than assuming one.

## Prediction containment

A candidate is a **verified recommendation** only when it has a current,
verified sportsbook quote *and* a positive modeled edge. Everything else is a
**research candidate**: it carries no odds, no implied probability, no EV, and
cannot reach a slip, a verified prediction log, a performance ledger or stake
sizing.

- `server/src/models/propLineEvaluation.ts` — `evaluatePropLine` never selects a
  priced side at zero/negative edge. Unpriced sides remain selectable for
  research only.
- `server/src/llm/fastSlateScreenerTool.ts` — `researchOnly = !verified` in every
  league (previously NBA/NFL only, which let an MLB/NHL row keep a live negative
  edge price and enter the verified pool).
- `server/src/llm/screenerRenderer.ts` — partitions research candidates out of
  the `sgp` and `[PREDICTION_LOG]` paths in every league.
- `server/src/lib/parlayQuality.ts` — `hasCurrentMarketLine` rejects legs without
  a fresh, sourced, non-zero price regardless of classification.

## Shared provider extraction (prepared, not merged)

The Supercenter layout on `origin/deploy/render-sportsedge` (`docs/super-app.md`,
`src/components/Supercenter.tsx`) needs odds normalization and availability
status that currently live inside provider modules. The extraction boundary is:

1. **Status surface** — `sources` in `server/src/routes/health.ts` and the new
   `feedDiagnostics` snapshot are the two places provider availability is
   described. Both should read from one registry so a provider cannot be
   "configured" in one place and absent in the other. Today `health.ts` omits
   PropLine, StatsHawk, ESPN odds and the OddsTrader scraper.
2. **Price normalization** — `oddsBoard.ts` (deploy branch) re-implements
   event/market/selection normalization that `slateDiscovery.ts` and
   `oddsAggregator.ts` already perform. A shared `server/src/providers/normalize.ts`
   should own `canonicalPropMarket` bridging, American-odds validation and the
   event/market/selection/point comparison key.
3. **Telemetry** — `providerTelemetry.ts` is already provider-agnostic. The
   extraction should route every provider's outcome through it rather than
   adding per-provider counters.

This is deliberately scoped to a preparation note. The extraction touches every
provider and would need its own reviewed change; shipping it alongside the
containment fix would make the security-relevant diff unreviewable.

## Blockers

- Odds coverage depends on which keys are configured. With no odds key, only
  research candidates are possible by design.
- MLB was out of season during verification (2026-11-28); the MLB path was
  verified against 2026-09-15 instead.
- `docs/sports-odds-supercenter.md` does not exist in this repository. The
  equivalent document is `docs/super-app.md` on `origin/deploy/render-sportsedge`.
