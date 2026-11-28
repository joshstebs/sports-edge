/**
 * Shrinkage: how much to trust a small sample.
 *
 * The core problem in player props is that a hot 6-of-8 stretch is mostly noise.
 * Every function here pulls an estimate toward a prior by an amount justified by
 * the sample size, and reports how much pull was applied so the UI can say
 * "adjusted from 75% to 58% because 8 games is not enough evidence".
 *
 * Methods:
 *   sampleWeight     - n / (n + k), the simplest defensible weight.
 *   shrunkRate       - beta-binomial posterior mean.
 *   empiricalBayes   - estimate the beta prior from the data itself (MoM).
 *   jamesStein       - positive-part James-Stein across many player estimates.
 *   regressionToMean - explicit reliability-based pull for split-half evidence.
 */

import { clamp, clampProbability, mean, variance } from './numeric.js';
import { pearsonCorrelation } from './correlation.js';

/**
 * Weight in [0, 1) applied to an observed rate with n observations, given a
 * prior worth `priorWeight` pseudo-observations. n = k gives 0.5.
 */
export function sampleWeight(n: number, priorWeight: number): number {
  if (!(n > 0)) return 0;
  if (!(priorWeight >= 0)) return 1;
  return n / (n + priorWeight);
}

export interface ShrunkRate {
  observed: number;
  posterior: number;
  weight: number;
  prior: number;
  /** Beta posterior parameters, exposed so the interval can be recomputed. */
  alpha: number;
  beta: number;
  n: number;
}

/**
 * Beta-binomial posterior mean for a hit rate. `priorProbability` is the
 * league/position baseline; `priorWeight` is how many pseudo-games that prior is
 * worth. Default 10 means "a 10-game sample and the prior get equal say".
 */
export function shrunkRate(options: {
  successes: number;
  n: number;
  priorProbability: number;
  priorWeight?: number;
}): ShrunkRate {
  const { successes, n } = options;
  const prior = clampProbability(options.priorProbability);
  const priorWeight = Math.max(0, options.priorWeight ?? 10);
  if (!(n > 0)) {
    return { observed: NaN, posterior: prior, weight: 0, prior, alpha: prior * priorWeight, beta: (1 - prior) * priorWeight, n: 0 };
  }
  const alpha = prior * priorWeight + Math.max(0, Math.min(n, successes));
  const beta = (1 - prior) * priorWeight + Math.max(0, Math.min(n, successes) === n ? 0 : n - successes);
  const total = alpha + beta;
  return {
    observed: successes / n,
    posterior: total > 0 ? alpha / total : prior,
    weight: total > 0 ? (alpha + beta - priorWeight) / total : 0,
    prior,
    alpha,
    beta,
    n,
  };
}

/** Method-of-moments Beta fit for a set of observed rates. */
export function betaFromMoments(rateMean: number, rateVariance: number): { alpha: number; beta: number } {
  const mu = clampProbability(rateMean);
  const varianceFloor = 1e-6;
  const v = Math.max(varianceFloor, rateVariance);
  const maxVariance = mu * (1 - mu);
  const effective = Math.min(v, maxVariance * 0.999);
  const strength = (mu * (1 - mu)) / effective - 1;
  return { alpha: mu * strength, beta: (1 - mu) * strength };
}

export interface EmpiricalBayesRow {
  key: string;
  successes: number;
  n: number;
  observed: number;
  shrunk: number;
  reliability: number;
}

export interface EmpiricalBayesResult {
  baseline: number;
  alpha: number;
  beta: number;
  /** Between-group dispersion after removing binomial noise. */
  trueVariance: number;
  rows: EmpiricalBayesRow[];
  explanation: string;
}

/**
 * Empirical Bayes across many players/markets in one league.
 *
 * The trick that makes this better than a fixed prior: it estimates how much
 * real talent spread exists in the group. If every player is truly the same,
 * everything collapses to the league rate. If some are genuinely different,
 * their own numbers keep more weight.
 */
export function empiricalBayesRates(rows: readonly { key: string; successes: number; n: number }[]): EmpiricalBayesResult {
  const usable = rows.filter((row) => row.n > 0 && row.successes >= 0 && row.successes <= row.n);
  if (usable.length === 0) {
    return { baseline: NaN, alpha: NaN, beta: NaN, trueVariance: NaN, rows: [], explanation: 'No usable rows.' };
  }
  const totalSuccesses = usable.reduce((sum, row) => sum + row.successes, 0);
  const totalN = usable.reduce((sum, row) => sum + row.n, 0);
  const baseline = totalSuccesses / totalN;
  const observedRates = usable.map((row) => row.successes / row.n);
  const observedVariance = usable.length > 1 ? variance(observedRates) : 0;
  const expectedNoise = mean(
    usable.map((row) => {
      const p = clampProbability(row.successes / row.n);
      return (p * (1 - p)) / row.n;
    }),
  );
  const trueVariance = Math.max(0, observedVariance - expectedNoise);
  const { alpha, beta } = trueVariance > 0
    ? betaFromMoments(baseline, trueVariance)
    : { alpha: baseline * 1e6, beta: (1 - baseline) * 1e6 };

  const shrunk = usable.map((row) => {
    const posterior = (row.successes + alpha) / (row.n + alpha + beta);
    return {
      key: row.key,
      successes: row.successes,
      n: row.n,
      observed: row.successes / row.n,
      shrunk: clampProbability(posterior),
      reliability: row.n / (row.n + alpha + beta),
    };
  });
  return {
    baseline,
    alpha,
    beta,
    trueVariance,
    rows: shrunk,
    explanation: trueVariance > 0
      ? `Between-player variation is real (variance ${trueVariance.toFixed(4)}), so each player keeps part of their own rate.`
      : 'Observed differences are indistinguishable from binomial noise, so every rate collapses to the league baseline.',
  };
}

export interface JamesSteinResult {
  estimates: { key: string; raw: number; shrunk: number }[];
  grandMean: number;
  shrinkFactor: number;
  explanation: string;
}

/**
 * Positive-part James-Stein shrinkage toward the grand mean across k estimates.
 * With three or more groups this dominates the raw estimates on squared error,
 * which is the statistical justification for "regress everyone toward average".
 */
export function jamesStein(values: readonly { key: string; value: number }[]): JamesSteinResult {
  const k = values.length;
  if (k === 0) return { estimates: [], grandMean: NaN, shrinkFactor: 0, explanation: 'No estimates.' };
  const grandMean = mean(values.map((v) => v.value));
  if (k < 4) {
    return {
      estimates: values.map((v) => ({ key: v.key, raw: v.value, shrunk: v.value })),
      grandMean,
      shrinkFactor: 1,
      explanation: 'Fewer than four estimates: James-Stein provides no guaranteed improvement, so raw values are kept.',
    };
  }
  const squaredDeviations = values.reduce((sum, v) => sum + (v.value - grandMean) ** 2, 0);
  const populationVariance = squaredDeviations / (k - 1);
  const shrinkFactor = squaredDeviations === 0 ? 0 : Math.max(0, 1 - ((k - 3) * populationVariance) / squaredDeviations);
  return {
    estimates: values.map((v) => ({ key: v.key, raw: v.value, shrunk: grandMean + shrinkFactor * (v.value - grandMean) })),
    grandMean,
    shrinkFactor,
    explanation: `Shrunk ${(100 * (1 - shrinkFactor)).toFixed(0)}% of the way to the group mean (k = ${k}).`,
  };
}

/**
 * Regression toward the mean with an explicit reliability. `reliability` is the
 * proportion of observed variance that is signal (0 = pure noise, 1 = no noise).
 */
export function regressionToMean(options: { observed: number; mean: number; reliability: number }): number {
  const reliability = clamp(options.reliability, 0, 1);
  return options.mean + reliability * (options.observed - options.mean);
}

/** Spearman-Brown prophecy: reliability of a test lengthened by factor k. */
export function spearmanBrown(halfReliability: number, lengthMultiplier = 2): number {
  const r = clamp(halfReliability, -0.999, 0.999);
  const k = Math.max(1, lengthMultiplier);
  return (k * r) / (1 + (k - 1) * r);
}

/**
 * Split-half reliability: correlate two halves of a player's game log, then
 * correct for the fact that the real sample is twice as long. This estimates how
 * much of the observed spread is signal without needing a second season.
 */
export function splitHalfReliability(firstHalf: readonly number[], secondHalf: readonly number[]): number {
  const n = Math.min(firstHalf.length, secondHalf.length);
  if (n < 3) return NaN;
  const r = pearsonCorrelation(firstHalf.slice(0, n), secondHalf.slice(0, n));
  if (!Number.isFinite(r)) return NaN;
  return clamp(spearmanBrown(r, 2), 0, 1);
}

/** Reliability implied by a sample of n games and an intraclass correlation. */
export function sampleReliability(n: number, intraclassCorrelation: number): number {
  if (!(n > 0)) return 0;
  const icc = clamp(intraclassCorrelation, 0, 0.999);
  return (n * icc) / (1 + (n - 1) * icc);
}
