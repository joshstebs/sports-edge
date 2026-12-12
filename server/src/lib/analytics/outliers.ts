/**
 * Outlier handling that does not throw away real information.
 *
 * A 40-point game is usually a genuine performance, not a data error, so the
 * goal is to *flag* and *dampen* rather than delete. Every function reports what
 * it changed, because a silently cleaned game log is a hidden modelling decision.
 */

import { clamp, mean, median, quantile, standardDeviation } from './numeric.js';

export interface OutlierFlag {
  index: number;
  value: number;
  /** Modified z-score (Iglewicz-Hoaglin) or local Hampel score. */
  score: number;
  direction: 'high' | 'low';
}

/** Median absolute deviation, scaled to be a consistent estimator of sigma. */
export function medianAbsoluteDeviation(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  const centre = median(values);
  return 1.4826 * median(values.map((value) => Math.abs(value - centre)));
}

export interface ModifiedZOptions {
  /** Iglewicz & Hoaglin recommend 3.5. */
  threshold?: number;
}

/**
 * Robust z-scores using median/MAD. Preferred over mean/SD because a single
 * 40-point game inflates the SD enough to hide itself.
 */
export function modifiedZScores(values: readonly number[]): number[] {
  if (values.length === 0) return [];
  const centre = median(values);
  const mad = medianAbsoluteDeviation(values);
  if (!(mad > 0)) {
    // Degenerate spread: fall back to mean absolute deviation, else zero.
    const mad2 = mean(values.map((value) => Math.abs(value - centre)));
    if (!(mad2 > 0)) return values.map(() => 0);
    return values.map((value) => (0.7979 * (value - centre)) / mad2);
  }
  return values.map((value) => (0.6745 * (value - centre)) / mad);
}

/** Indices whose robust z-score exceeds the threshold. */
export function flagOutliers(values: readonly number[], options: ModifiedZOptions = {}): OutlierFlag[] {
  const threshold = options.threshold ?? 3.5;
  const scores = modifiedZScores(values);
  const flags: OutlierFlag[] = [];
  scores.forEach((score, index) => {
    if (Math.abs(score) > threshold) {
      flags.push({ index, value: values[index], score, direction: score > 0 ? 'high' : 'low' });
    }
  });
  return flags;
}

export interface HampelResult {
  cleaned: number[];
  replaced: OutlierFlag[];
}

/**
 * Hampel filter: replace a point with the local median when it deviates by more
 * than `threshold` local MADs. Keeps the series length intact, which matters for
 * rolling features and backtests.
 */
export function hampelFilter(
  values: readonly number[],
  options: { window?: number; threshold?: number } = {},
): HampelResult {
  const halfWindow = Math.max(1, Math.floor(options.window ?? 3));
  const threshold = options.threshold ?? 3;
  const cleaned = [...values];
  const replaced: OutlierFlag[] = [];
  for (let i = 0; i < values.length; i++) {
    const start = Math.max(0, i - halfWindow);
    const end = Math.min(values.length, i + halfWindow + 1);
    const neighbourhood = values.slice(start, end);
    if (neighbourhood.length < 3) continue;
    const localMedian = median(neighbourhood);
    const localMad = medianAbsoluteDeviation(neighbourhood);
    const denominator = localMad > 0 ? localMad : mean(neighbourhood.map((v) => Math.abs(v - localMedian)));
    if (!(denominator > 0)) continue;
    const score = 0.6745 * (values[i] - localMedian) / denominator;
    if (Math.abs(score) > threshold) {
      cleaned[i] = localMedian;
      replaced.push({ index: i, value: values[i], score, direction: score > 0 ? 'high' : 'low' });
    }
  }
  return { cleaned, replaced };
}

export interface IqrFences {
  low: number;
  high: number;
  q1: number;
  q3: number;
  iqr: number;
}

/** Tukey fences at q1 - k*IQR and q3 + k*IQR (k defaults to 1.5). */
export function iqrFences(values: readonly number[], multiplier = 1.5): IqrFences {
  const q1 = quantile(values, 0.25);
  const q3 = quantile(values, 0.75);
  const iqr = q3 - q1;
  return { low: q1 - multiplier * iqr, high: q3 + multiplier * iqr, q1, q3, iqr };
}

/** Clamp values into Tukey fences. `changed` counts how many were touched. */
export function winsorize(values: readonly number[], multiplier = 1.5): { values: number[]; changed: number } {
  const fences = iqrFences(values, multiplier);
  let changed = 0;
  const result = values.map((value) => {
    const clamped = clamp(value, fences.low, fences.high);
    if (clamped !== value) changed++;
    return clamped;
  });
  return { values: result, changed };
}

/**
 * One-call summary for a game log: robust centre, spread and the games that look
 * unusual. The flagged games are reported, never dropped, so the caller decides.
 */
export function describeSeries(values: readonly number[]): {
  n: number;
  mean: number;
  median: number;
  standardDeviation: number;
  robustSpread: number;
  flags: OutlierFlag[];
} {
  return {
    n: values.length,
    mean: mean(values),
    median: median(values),
    standardDeviation: standardDeviation(values),
    robustSpread: medianAbsoluteDeviation(values),
    flags: flagOutliers(values),
  };
}

/**
 * Denominator for a "how unusual was this game" display, floored so a series
 * with zero variance cannot produce Infinity.
 */
export function unusualnessScore(value: number, values: readonly number[], floor = 0.1): number {
  const centre = median(values);
  const spread = Math.max(floor, medianAbsoluteDeviation(values));
  return (value - centre) / spread;
}
