import test from 'node:test';
import assert from 'node:assert/strict';
import {
  empiricalBayesRates,
  jamesStein,
  regressionToMean,
  sampleReliability,
  sampleWeight,
  shrunkRate,
  spearmanBrown,
  splitHalfReliability,
} from '../src/lib/analytics/shrinkage.js';
import {
  describeSeries,
  flagOutliers,
  hampelFilter,
  iqrFences,
  medianAbsoluteDeviation,
  modifiedZScores,
  winsorize,
} from '../src/lib/analytics/outliers.js';
import {
  adjustedProjection,
  log5,
  matchupEvidence,
  opponentMultiplier,
  scheduleAdjustedRate,
  strengthOfSchedule,
} from '../src/lib/analytics/opponent.js';
import {
  applyLogOddsDeltas,
  availabilityAdjustment,
  estimateBinaryEffect,
  homeEdge,
  projectPlayingTime,
  projectionProbability,
  restAdjustment,
} from '../src/lib/analytics/context.js';

const close = (actual: number, expected: number, tolerance: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} expected ${expected} +/- ${tolerance}, got ${actual}`);

test('sample weight is 0.5 at n = k and 0 with no data', () => {
  assert.equal(sampleWeight(10, 10), 0.5);
  assert.equal(sampleWeight(0, 10), 0);
  close(sampleWeight(30, 10), 0.75, 1e-12);
});

test('beta-binomial posterior pulls a hot 6-of-8 sample back toward average', () => {
  const result = shrunkRate({ successes: 6, n: 8, priorProbability: 0.5, priorWeight: 10 });
  close(result.observed, 0.75, 1e-12);
  close(result.posterior, 11 / 18, 1e-12, 'posterior mean of Beta(11, 7)');
  assert.ok(result.posterior < result.observed);
});

test('empirical Bayes collapses homogeneous rates and preserves real spread', () => {
  const homogeneous = empiricalBayesRates([
    { key: 'a', successes: 5, n: 10 },
    { key: 'b', successes: 20, n: 40 },
    { key: 'c', successes: 50, n: 100 },
  ]);
  close(homogeneous.baseline, 0.5, 1e-12);
  assert.ok(homogeneous.trueVariance < 1e-6, 'identical rates carry no real between-player variation');
  for (const row of homogeneous.rows) close(row.shrunk, 0.5, 0.01, 'homogeneous rows collapse to the baseline');

  const dispersed = empiricalBayesRates([
    { key: 'hot', successes: 16, n: 20 },
    { key: 'cold', successes: 4, n: 20 },
    { key: 'mid', successes: 10, n: 20 },
  ]);
  assert.ok(dispersed.trueVariance > 0, 'real spread must be detected');
  const hot = dispersed.rows.find((row) => row.key === 'hot');
  assert.ok(hot && hot.shrunk < hot.observed, 'the hot player must be pulled down');
  assert.ok(hot && hot.shrunk > dispersed.baseline, 'but not all the way to average');
});

test('James-Stein shrinks toward the grand mean and skips tiny groups', () => {
  const few = jamesStein([{ key: 'a', value: 1 }, { key: 'b', value: 2 }]);
  assert.equal(few.shrinkFactor, 1, 'k < 4 must not be shrunk');

  const many = Array.from({ length: 10 }, (_, index) => ({ key: `p${index}`, value: index }));
  const result = jamesStein(many);
  assert.ok(result.shrinkFactor >= 0 && result.shrinkFactor <= 1);
  for (const estimate of result.estimates) {
    assert.ok(Math.abs(estimate.shrunk - result.grandMean) <= Math.abs(estimate.raw - result.grandMean) + 1e-9);
  }
});

test('regression to mean respects reliability bounds', () => {
  assert.equal(regressionToMean({ observed: 0.9, mean: 0.5, reliability: 0 }), 0.5);
  assert.equal(regressionToMean({ observed: 0.9, mean: 0.5, reliability: 1 }), 0.9);
  close(regressionToMean({ observed: 0.9, mean: 0.5, reliability: 0.5 }), 0.7, 1e-12);
});

test('split-half reliability and Spearman-Brown behave as expected', () => {
  close(spearmanBrown(0.4, 2), 0.8 / 1.4, 1e-12);
  const perfect = splitHalfReliability([1, 2, 3, 4, 5], [2, 4, 6, 8, 10]);
  close(perfect, 1, 1e-3, 'perfectly correlated halves are fully reliable');
  assert.ok(Number.isNaN(splitHalfReliability([1], [2])), 'too few points cannot be reliable');
  assert.ok(sampleReliability(20, 0.5) > sampleReliability(5, 0.5));
});

test('robust outlier detection catches a spike without being fooled by it', () => {
  const series = [10, 11, 10, 9, 10, 11, 40];
  const flags = flagOutliers(series);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].index, 6);
  assert.equal(flags[0].direction, 'high');

  const scores = modifiedZScores(series);
  assert.equal(scores[6], Math.max(...scores), 'the spike must have the largest robust score');
  assert.ok(medianAbsoluteDeviation([1, 2, 3, 4]) > 0);
  assert.deepEqual(modifiedZScores([5, 5, 5]), [0, 0, 0], 'a flat series has no outliers');
});

test('Hampel filter replaces the spike with the local median and reports it', () => {
  const { cleaned, replaced } = hampelFilter([10, 10, 10, 60, 10, 10, 10], { window: 2, threshold: 3 });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].index, 3);
  assert.equal(cleaned[3], 10);
  assert.deepEqual(cleaned.filter((value) => value === 60), []);
});

test('IQR fences and winsorising clamp extremes', () => {
  const fences = iqrFences([1, 2, 3, 4, 5, 6, 7, 8, 9, 100]);
  const { values, changed } = winsorize([1, 2, 3, 4, 5, 6, 7, 8, 9, 100]);
  assert.ok(changed >= 1);
  assert.ok(Math.max(...values) <= fences.high);
  const summary = describeSeries([1, 2, 3, 100]);
  assert.equal(summary.n, 4);
  assert.ok(summary.median === 2.5);
});

test('log5 returns 0.5 for equal teams and shifts for a mismatch', () => {
  close(log5(0.6, 0.6), 0.5, 1e-12, 'equal strength means a coin flip');
  assert.ok(log5(0.7, 0.4) > 0.7);
  assert.ok(log5(0.4, 0.7) < 0.3);
});

test('opponent multiplier shrinks toward 1 when the opponent sample is thin', () => {
  const thin = opponentMultiplier({ opponentAllowedRate: 1.4, leagueRate: 1, opponentGames: 1 });
  const thick = opponentMultiplier({ opponentAllowedRate: 1.4, leagueRate: 1, opponentGames: 60 });
  assert.ok(thin.multiplier < thick.multiplier, 'one game must not produce a full adjustment');
  assert.ok(thin.multiplier > 1);
  const none = opponentMultiplier({ opponentAllowedRate: 1.4, leagueRate: 1, opponentGames: 0 });
  assert.equal(none.multiplier, 1, 'no opponent data means no adjustment');
  const capped = opponentMultiplier({ opponentAllowedRate: 5, leagueRate: 1, opponentGames: 500 });
  assert.ok(capped.multiplier <= 1.5, 'the cap must bound a single extreme matchup');
});

test('adjusted projection multiplies through and cannot go negative', () => {
  const result = adjustedProjection({ baseProjection: 2, opponentAllowedRate: 1.2, leagueRate: 1, opponentGames: 40 });
  close(result.projection, 2 * result.multiplier, 1e-12);
  assert.ok(result.multiplier > 1 && result.multiplier < 1.2);
  const negative = adjustedProjection({ baseProjection: 0, opponentAllowedRate: 0.1, leagueRate: 1, opponentGames: 40 });
  assert.equal(negative.projection, 0);
});

test('strength of schedule rescales a raw rate', () => {
  close(strengthOfSchedule([1.2, 1.4], 1), 1.3, 1e-12);
  close(scheduleAdjustedRate(0.6, [1.2, 1.4], 1), 0.6 / 1.3, 1e-12);
  assert.equal(strengthOfSchedule([], 1), 1);
});

test('matchup evidence refuses to act on a handful of games', () => {
  const thin = matchupEvidence({ successes: 3, n: 4, baseline: 0.3 });
  assert.equal(thin.usable, false);
  assert.ok(Math.abs(thin.shrunk - 0.3) < 0.1, 'a 4-game split must stay near the baseline');
  const thick = matchupEvidence({ successes: 30, n: 60, baseline: 0.3 });
  assert.equal(thick.usable, true);
  assert.ok(thick.shrunk > 0.3);
});

test('log-odds deltas are capped and reversible', () => {
  const result = applyLogOddsDeltas(0.5, [0.4, 0.4, 0.4], 0.5);
  assert.equal(result.capped, true);
  assert.equal(result.appliedDelta, 0.5);
  assert.ok(result.probability > 0.5 && result.probability < 0.65);
  const identity = applyLogOddsDeltas(0.6, [0]);
  close(identity.probability, 0.6, 1e-9);
});

test('unmeasured context effects contribute nothing and say so', () => {
  const effect = estimateBinaryEffect([{ present: true, outcome: 1 }, { present: false, outcome: 0 }]);
  assert.equal(effect.usable, false);
  assert.ok(effect.explanation.includes('at least 50'));

  const rest = restAdjustment({ daysRest: 3 });
  assert.equal(rest.delta, 0);
  assert.equal(rest.applied, false);
  assert.match(rest.explanation, /not applied/);

  const unknown = availabilityAdjustment('unknown');
  assert.equal(unknown.delta, 0);
  const out = availabilityAdjustment('out');
  assert.equal(out.exclude, true);
});

test('a well-sampled home edge is estimated with an interval', () => {
  const effect = homeEdge({ homeWins: 60, homeGames: 100, awayWins: 45, awayGames: 100 });
  assert.equal(effect.usable, true);
  assert.ok(effect.coefficient > 0);
  assert.ok(effect.standardError > 0);
});

test('playing time blends recent and season minutes and distrusts tiny recent samples', () => {
  const twoGames = projectPlayingTime({ seasonAverage: 30, recentAverage: 38, recentGames: 2 });
  const tenGames = projectPlayingTime({ seasonAverage: 30, recentAverage: 38, recentGames: 10 });
  assert.ok(twoGames.weight < tenGames.weight, 'two recent games must carry less weight');
  assert.ok(twoGames.expected < tenGames.expected);
  assert.ok(tenGames.expected > 30 && tenGames.expected < 38);
  const roleChange = projectPlayingTime({ seasonAverage: 30, recentAverage: 30, recentGames: 10, expectedChange: 4 });
  close(roleChange.expected, 34, 1e-9);
  assert.ok(twoGames.expected >= 30 && twoGames.expected <= 38, 'projection stays inside its inputs');
});

test('projection probability is a sane normal approximation', () => {
  const over = projectionProbability({ projection: 2.5, dispersion: 1, line: 1.5, side: 'over' });
  const under = projectionProbability({ projection: 2.5, dispersion: 1, line: 1.5, side: 'under' });
  assert.ok(over != null && over > 0.7);
  assert.ok(under != null && under < 0.3);
  close((over ?? 0) + (under ?? 0), 1, 1e-9, 'complementary sides sum to one');
  assert.equal(projectionProbability({ projection: 2, dispersion: 0, line: 1, side: 'over' }), null);
});
