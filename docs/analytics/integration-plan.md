# Integration plan by application

Prioritised, lowest-risk-first. Nothing here needs a paid API, a new service, a
database migration or private repository access. Effort is rough engineering time
for one person who knows the codebase.

## 0. One finding that should change a current behaviour

`server/src/lib/sgpCorrelation.ts` (SportsEdge) computes a joint probability with
the Bernoulli covariance identity using **hand-set "strengths" up to 0.85**, and
then labels the result:

```
recommendation: 'favorable' | 'caution' | 'avoid'
```

Strongly positively correlated parlays are returned as **favorable** ("legs
compound value in same-game parlay"). That is backwards for the user: sportsbooks
price same-game correlation into the SGP odds, so the independent-multiplication
advantage disappears at the counter, and the module's own `clvAdjustment`
(`strength * 0.15`) is an invented number presented as an estimate.

`lib/analytics/correlation.ts` replaces it with:

- **Frechet-Hoeffding bounds** — rigorous without any assumption;
- **structural rules** that only claim what is logically true (a home run implies a
  hit; opposite sides of one market cannot both win; the same leg twice is a
  duplicate);
- **a copula estimate** only when a `rho` is supplied from data, and the `rho` is
  always reported;
- **no "favorable" verdict** — `requiresCorrelationPricing: true` instead.

**Status: implemented.** `lib/sgpLegGuard.ts` is now the single guard shared by the
renderer, `finalizeStructuredParlay` and the LLM SGP validator. Duplicate legs and
opposite sides of one market block the slip with an explanation; correlated legs
render as `Correlated`, with the bounds stated and an explicit note that the book
prices the correlation. Tests: `server/test/sgpCorrelationGuard.test.ts`.

## 1. SportsEdge (highest value, lowest risk)

| Pri | Change | Module | Wiring point | Effort | Risk | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| ~~P0~~ **done** | Replace parlay joint maths and "favorable" verdict | `correlation.ts` | `lib/sgpLegGuard.ts` → renderer, finalizer, validator | 0.5 d | Low | 11 tests: duplicate/opposing slips refuse to render; correlated legs never labelled favourable |
| P0 | Show an interval beside every displayed hit rate | `intervals.ts` | `llm/screenerRenderer.ts` research + verified rows (`hit 9/14 (64%)`) | 0.5 d | Low | 9/14 renders as "64%, 95% CI 35–87%" |
| P0 | Calibration report in the accuracy dashboard | `calibration.ts`, `tracking.ts` | `lib/performance.ts` bands | 1 d | Low | Brier, slope ± SE, verdict per sport/market |
| P1 | CLV summary with the 300-bet gate | `market.ts` | `lib/clvTracker.ts` | 0.5 d | Low | Small samples say "insufficient", not a percentage |
| P1 | Opponent-adjusted research projections | `opponent.ts` | screener projection step | 1 d | Medium | Backtest Brier must improve without CLV getting worse |
| P1 | Shrink displayed research rates | `shrinkage.ts` | screener projection | 0.5 d | Low | 6/8 no longer renders as 75% |
| P2 | Playing-time blend for NBA/NHL | `context.ts` | NBA/NHL screener | 1 d | Medium | Minutes-first projection vs current baseline, walk-forward |
| P2 | Rest/home effects, only after calibration | `context.ts` | pre-projection context | 1 d | Medium | Coefficient must be `usable` (50/50) before it applies |

Do the two P0 statistics items first: they change what users see without touching
which picks exist.

## 2. EdgeBoard

Owned by Edison; **no code changes made or proposed here.** Read-only
recommendations for that owner:

- Adopt `tracking.ts` `ledgerIntegrity` before any accuracy figure — duplicate and
  pre-outcome settlements are the most common silent corruption.
- Adopt `backtest.ts` for any ROI claim. Its priced-vs-statistical split maps
  directly onto EdgeBoard's grading tables.
- Adopt `intervals.ts` anywhere a hit rate is displayed with n < 100.

The package has no SportsEdge imports, so integration is a folder copy.

## 3. High-Five

Suggested order:

1. `market.ts` `closingLineValue` + `clvSummary` for its pick grading — CLV is the
   metric that stabilises fastest and the 300-bet gate stops early overclaims.
2. `tracking.ts` for ledger integrity and per-segment reports.
3. `correlation.ts` for multi-leg slips, if High-Five combines legs.

Effort: ~1–2 days. Risk: low; the modules are pure functions.

## 4. HMbet

Suggested order: `tracking.ts` (ledger report + integrity), then `intervals.ts` on
any displayed rate, then `backtest.ts` for its model evaluation. Same folder copy.

## 5. Sports Odds Supercenter

The Supercenter should own the analytics package rather than reimplement it:

1. Now: treat `lib/analytics` as the contract. Each consumer copies the folder;
   the shared HTTP provider contract (see `docs/sports-odds-supercenter.md`) stays
   separate.
2. Later, if a workspace is introduced: publish it as an internal package
   (`@hm/analytics`) with no dependencies, semver, and the same tests. No new
   infrastructure required either way.
3. The calibration and backtest modules should run **inside** the Supercenter,
   because that is where settled history and prices will be centrally available.

## 6. Sequencing and dependencies

```
Week 1  SportsEdge P0 statistics (correlation, intervals, calibration report)
Week 2  SportsEdge P1 (CLV gate, shrinkage, opponent adjustment) + High-Five CLV
Week 3  HMbet ledger/grading reuse; EdgeBoard handover notes
Week 4  Supercenter package decision; NBA/NHL playing-time model
```

The only hard dependency is that calibration reporting (P0) lands before any
opponent or playing-time change, otherwise there is no measurement to judge the
change by.

## 7. What still needs private access or live data

- Wiring into `High-Five`, `HMbet`, `sportsplse`, `SportsPulse-Alt`: those repos
  were not accessible here, so the integration above is a proposal with a tested
  module behind it, not a merged change.
- Live verification of CLV and opponent adjustment needs captured odds and settled
  props. No API key or historical odds exist in this environment, so nothing here
  claims a measured accuracy improvement — only that the machinery is tested.
- Any claim of "better picks" requires running §1 P1/P2 through the backtester on
  the app's own persisted history, then reading `brierSkillScore` and `clvSummary`.

## 8. Rollback

Every change is additive and pure. Removing an import and deleting the folder
restores prior behaviour exactly; no schema, storage or provider change is
involved. The one behaviour change to watch is the SGP "favorable" removal, which
is intended to stop a misleading recommendation.
