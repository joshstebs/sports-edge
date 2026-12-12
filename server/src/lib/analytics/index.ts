/**
 * SportsEdge analytics toolkit — dependency-free statistical modules.
 *
 * Everything under `lib/analytics/` imports only from within this folder, so the
 * whole directory can be copied into another app (EdgeBoard, High-Five, HMbet,
 * the shared Supercenter) without dragging SportsEdge's providers, storage or
 * config with it.
 *
 * Layout:
 *   numeric      - logit/expit, normal distribution, moments, quantiles
 *   intervals    - Wilson, Agresti-Coull, Clopper-Pearson, t intervals
 *   calibration  - Platt, isotonic, Brier, log loss, ECE, calibration slope
 *   shrinkage    - sample weighting, empirical Bayes, James-Stein, regression to mean
 *   outliers     - robust z-scores, Hampel filter, winsorising
 *   opponent     - log5, opponent multipliers, strength of schedule, matchups
 *   correlation  - Frechet bounds, copula joint probability, parlay warnings
 *   market       - de-vig, multi-book consensus, CLV, expected value
 *   tracking     - prediction ledger reports and integrity checks
 *   backtest     - walk-forward engine with leakage/cherry-pick/fake-odds guards
 *   context      - home/rest/availability/playing-time adjustments
 *
 * Rules this package keeps:
 *   - no fabricated numbers: uncalibrated effects are zero and say so;
 *   - every estimate that could be shown to a user carries its sample size;
 *   - research/statistical rows and priced rows are scored separately.
 */

export * from './numeric.js';
export * from './intervals.js';
export * from './calibration.js';
export * from './shrinkage.js';
export * from './outliers.js';
export * from './opponent.js';
export * from './correlation.js';
export * from './market.js';
export * from './tracking.js';
export * from './backtest.js';
export * from './context.js';
