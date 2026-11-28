# Analytics toolkit (`server/src/lib/analytics`)

Eleven dependency-free TypeScript modules for probability, uncertainty, adjustment
and evaluation work across the sports apps. They import nothing from SportsEdge,
so the folder can be copied into EdgeBoard, High-Five, HMbet or the shared Sports
Odds Supercenter without dragging providers, storage or config along.

```
server/src/lib/analytics/
  numeric.ts      logit/expit, normal CDF and quantile, moments, quantiles
  intervals.ts    Wilson, Agresti-Coull, Clopper-Pearson, t intervals, beta quantiles
  calibration.ts  Platt, isotonic (PAV), Brier, log loss, ECE/MCE, calibration slope
  shrinkage.ts    sample weights, beta-binomial, empirical Bayes, James-Stein
  outliers.ts     robust z, Hampel filter, Tukey fences, winsorising
  opponent.ts     log5, opponent multipliers, strength of schedule, matchup evidence
  correlation.ts  Frechet bounds, Gaussian copula, parlay dependency rules
  market.ts       de-vig (3 methods), multi-book consensus, CLV, EV
  tracking.ts     prediction ledger reports, integrity checks, settlement guards
  backtest.ts     walk-forward engine with leakage/cherry-pick/fake-odds guards
  context.ts      availability, playing time, rest, home edge, projection probability
  index.ts        barrel export
```

Tests: `server/test/analytics.*.test.ts` (56 tests, run by `npm test`).

## Design rules

1. **No invented numbers.** Anything that would require an assumption the app has
   not measured defaults to zero and says so in an `explanation` string. Rest
   effects, home edge and game-time-decision discounts must be calibrated from the
   app's own history before they move a probability.
2. **Uncertainty travels with the estimate.** A hit rate is returned next to a
   Clopper-Pearson interval; a slope next to its standard error.
3. **Statistical and priced candidates are separate.** Only a row with a price
   *and* provenance (source + timestamp) counts as "priced". Everything else is a
   statistical candidate and never produces ROI.
4. **Parlays are never called favourable because legs correlate.** Correlation
   changes the true probability; books price it; a warning is not a green light.

## Quick start

```ts
import {
  clopperPearsonInterval, shrunkRate, opponentMultiplier, adjustedProjection,
  calibrationReport, accuracyReport, parlayCorrelationReport, clvSummary,
  walkForwardWindows, runBacktest,
} from '../lib/analytics/index.js';

// 1. A hit rate with honest uncertainty.
const interval = clopperPearsonInterval(9, 14);        // low 0.35, high 0.87
const rate = shrunkRate({ successes: 9, n: 14, priorProbability: 0.55, priorWeight: 10 });
// rate.observed 0.643 -> rate.posterior ~0.60; the pull is reported, not hidden.

// 2. An opponent-adjusted projection.
const projection = adjustedProjection({
  baseProjection: 1.8,
  opponentAllowedRate: 1.25,
  leagueRate: 1.0,
  opponentGames: 18,          // shrinks the multiplier toward 1
});

// 3. Is the model calibrated yet?
const calibration = calibrationReport(samples, { minSample: 100 });
// calibration.verdict: 'insufficient-sample' | 'overconfident' | 'underconfident' | 'calibrated'

// 4. A parlay warning that is not a recommendation.
const report = parlayCorrelationReport(legs);
if (report.level === 'blocking') { /* duplicate or opposing legs: refuse the slip */ }

// 5. Backtest with every guard on.
const windows = walkForwardWindows({ startDate: '2026-04-01', endDate: '2026-09-30', trainDays: 30, testDays: 7 });
const backtest = runBacktest({ rows, windows, predict: (row, history, window) => model(row, history) });
```

## Interface notes

- **`LabeledPrediction`** (`{ probability, outcome: 0 | 1 }`) is the universal
  currency for calibration work. Pushes are excluded upstream; they are neither a
  win nor a loss.
- **`Interval`** (`{ low, high, estimate, n, method }`) is returned by every
  interval helper, so a UI can render a range and a sample size without knowing
  which method produced it.
- **`explanation` strings** are written for end users: "Opponent allows 25% more
  than league average; applied at 69% weight after shrinkage." Show them as-is.
- **`classifyCandidate(row)`** decides `'priced'` vs `'statistical'` and is the
  only place that decision should be made.
- **`runBacktest`** takes `predict(row, history, window)`. `history` is guaranteed
  to contain only rows settled before `window.testStart`; the window is passed so
  callers and tests can verify that boundary independently.

## Copying into another app

The folder is self-contained. To move it:

```bash
cp -r server/src/lib/analytics <other-app>/src/lib/analytics
cp server/test/analytics.*.test.ts <other-app>/test/
```

The only requirement is TypeScript with `strict: true` and NodeNext-style `.js`
import specifiers (or adjust them). No runtime dependency, no environment
variable, no global state, no `Date.now()` in any scoring path.

## What is deliberately missing

- **No Shin de-vig.** A naive two-way port collapses to z = 0 and would look like
  a favourite-longshot correction while changing nothing. `lib/devig.ts` documents
  the same decision.
- **No fitted constants.** There is no built-in home-field advantage, no rest
  penalty and no injury multiplier. Those are estimated per app from its own
  settled history (`estimateBinaryEffect`) and only applied once usable.
- **No player-level ML model.** A gradient-boosted model without a calibrated
  probability layer is worse than a transparent model with one; see
  `model-comparison.md`.
- **No storage.** `tracking.ts` works on arrays. Persistence stays in each app.
