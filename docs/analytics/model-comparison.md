# Model comparison report

What to use for player-prop prediction in MLB, NFL, NBA and NHL, judged on
evidence rather than novelty. Every recommendation below maps to code in
`server/src/lib/analytics/` or to a specific reason it was not built.

## 1. How these options were judged

Selection metric: **calibration and Brier/log loss first, CLV second, accuracy
last.** This is not a stylistic preference. In a published NBA study (Machine
learning for sports betting: should model selection be based on accuracy or
calibration?, *Machine Learning with Applications*, 2024) models selected on
calibration returned **+34.69% ROI** in the test season versus **-35.17%** for
models selected on accuracy. Accuracy rewards ranking; betting pays for the level
of the probability relative to the price.

Practical hierarchy used here:

1. Does it produce a probability whose level is defensible (Brier, calibration slope)?
2. Does it carry its own uncertainty (interval, sample size)?
3. Can a user be told why it moved (explanation string)?
4. Can it be backtested without leakage (see `backtesting-protocol.md`)?
5. Only then: does it beat the market (CLV over 300+ bets, not 30)?

## 2. The baseline every fancier model must beat

```
expected_stat = playing_time_projection
              × per_minute_rate (shrunk toward positional baseline)
              × opponent_multiplier (shrunk, capped 1.5×)
probability   = P(stat > line | projection, dispersion)
```

Transparent, three parameters of judgement, no training data required, and every
term can be printed in the chat reply. This is what `context.ts`, `opponent.ts`
and `shrinkage.ts` implement. Anything more complex should be measured against
this, not against a coin flip.

## 3. The thirteen approaches

| Approach | What it buys | Evidence / caveat | Status |
| --- | --- | --- | --- |
| **Bayesian estimation** | Correct treatment of small samples; a 6-of-8 stretch stops pretending to be 75% | Beta-binomial posterior is the standard estimator for a hit rate; needs a defensible prior (league/position baseline) | **Implemented** — `shrunkRate`, `empiricalBayesRates` |
| **Regression toward the mean** | Stops last month's outlier becoming next month's projection | Requires a reliability estimate, otherwise it is arbitrary | **Implemented** — `regressionToMean`, `splitHalfReliability`, `jamesStein` |
| **Opponent-adjusted projections** | The single largest legitimate edge in props (matchup quality) | Opponent allowance needs its own denominator and shrinkage; a 3-game sample is noise | **Implemented** — `opponentMultiplier`, `adjustedProjection` (cap 1.5×) |
| **Recent form vs season** | Captures role changes and hot/cold streaks | Recency without shrinkage is noise-chasing; weight must ramp with games played | **Implemented** — rate shrinkage + `projectPlayingTime` weight ramp |
| **Home/away splits** | Small, real, sport-specific | Effect sizes are often smaller than the price move they cause; team-level home edge is estimable, player-level splits usually are not | **Estimator only** — `estimateBinaryEffect`, `homeEdge` (needs 50/50) |
| **Injury and lineup effects** | Prevents recommending a player who will not play | "Questionable" is a distribution, not a status; the discount must be measured | **Partial** — `availabilityAdjustment`: `out` excludes, game-time uses a labelled placeholder |
| **Expected playing time** | Highest-leverage input for NBA/NHL props | Minutes are the dominant driver of points/shots; a role change is real information | **Implemented** — `projectPlayingTime` (recent weight ramps to 0.8) |
| **Rest and schedule** | Back-to-backs, travel, short weeks | Published effects are small and sport-specific; hardcoding one is worse than none | **Calibration required** — `restAdjustment` is zero until a coefficient is supplied |
| **Matchup-specific history** | "He rakes against this team" | Almost always < 15 games; head-to-head splits are the most over-trusted stat in props | **Implemented, hard-shrunk** — `matchupEvidence`, unusable below 10 games |
| **Statistical uncertainty** | Stops 6/8 being displayed as 75% | Wilson/Clopper-Pearson are the correct tools for a small binomial sample | **Implemented** — `intervals.ts` |
| **Market consensus** | A price-free sanity check on the model | Needs complete markets per book to de-vig correctly; a stale book must not dominate | **Implemented** — `consensusProbability` (median of de-vigged books) |
| **Closing line value** | Fastest available signal of whether the process works | Contested: Whelan found only the top CLV decile profitable; an EPL cohort study found positive-CLV ROI +4.4% with a 95% interval of -2.6% to +11.4%. It is a diagnostic, not proof | **Implemented with a 300-bet gate** — `closingLineValue`, `clvSummary` |
| **Parlay-leg correlation** | Prevents displaying an independent product for dependent legs | Correlation is usually unknown; only bounds are rigorous without data. Books already price SGP correlation, so positive dependence is not value | **Implemented** — `jointProbabilityBounds`, `copulaJointProbability`, `parlayCorrelationReport` |

## 4. Per-league priorities

**MLB.** Counting stats per plate appearance are noisy: a hitter gets ~4 PA per
game, so 14 games is ~56 PA, not 14 independent trials. Priorities in order:
(1) batting-order position and confirmed lineup (a pre-lineup row is a different
bet), (2) opponent starter handedness and quality, (3) shrunk per-PA rates,
(4) park. Use a binomial/Poisson likelihood for hits and total bases rather than
the normal approximation in `projectionProbability`; the normal is acceptable for
totals ≥ 2 but overstates the tails for a 0.5 line.

**NBA.** Minutes are the model. Order: (1) projected minutes and role,
(2) pace and opponent defensive rating, (3) rest/back-to-back (small, calibrate
before applying), (4) blowout risk for fourth-quarter-dependent stats. Rebounds
and assists are more stable than points; points carry the most public money and
therefore the tightest prices.

**NHL.** Shots on goal are the stable, predictable stat; goals are a low-probability
conversion of shots and should be modelled as such, never as an independent
"will he score" judgement. Goalie confirmation matters more than any skater split
for goals-against markets. Power-play role changes are the main fast-moving input.

**NFL.** Volume, not efficiency, drives props: attempts, carries, targets. Game
script (implied total, spread) is the strongest public signal and is already in
the market. Touchdown props are the noisiest market in the four leagues — a
"high-confidence" anytime-TD call is not credibly confidence-based. Use opponent
pass-rate/rush-rate allowed with shrinkage; expect small edges.

## 5. Model families compared

| Tier | Family | Data needed | Risk | Verdict |
| --- | --- | --- | --- | --- |
| 1 | Transparent rate × minutes × opponent, shrunk, with intervals | Game logs + schedules | Low; explainable; needs calibration of the dispersion term | **Use now.** This is the package |
| 2 | Regularised logistic regression on engineered features, then Platt/isotonic | 1–2 seasons of settled props | Medium; leakage-prone; needs the backtest harness | **Use next**, per market, only after Tier 1 is calibrated |
| 3 | Gradient boosting (XGBoost/LightGBM) + calibration layer | Thousands of settled props per market, rich features | High; opaque; overfits player-season noise | **Not yet.** Only with ≥1000 settled rows per market, walk-forward, and a calibration layer that is scored separately |
| — | Deep sequence models on play-by-play | Vendor tracking data | Very high; no interpretability | **Out of scope** |

The same 2024 NBA result argues against skipping the calibration layer: a GBM
without one is an accuracy machine that loses money.

## 6. What would falsify these choices

- If a Tier 2 model's Brier score does not beat the Tier 1 baseline by more than
  the window-to-window spread (`selectionBias.brierSpread`), it is not better.
- If calibration slope stays outside 1 ± 2 SE after 300 settled rows, the
  probability layer is broken regardless of win rate.
- If CLV's 95% interval includes zero after 300 bets, there is no demonstrated
  edge, whatever the ROI graph shows.
- If opponent adjustment improves Brier in backtest but not CLV, it is fitting
  the model to itself, not to the market.

## 7. Known limits of this package

- `projectionProbability` uses a normal approximation; exact for none of these
  sports, acceptable for mid-range lines, wrong for 0.5 lines in low-count markets.
- No Shin de-vig (documented in `devig.ts`); power de-vig is the best available
  favourite-longshot correction here.
- No hierarchical player model. `empiricalBayesRates` is a one-level empirical
  Bayes; a full hierarchical model would be Tier 3 work.
- Correlation estimates need ≥ 50 shared settled legs before they are usable;
  below that the package reports bounds and refuses to price.
