/**
 * Small numeric helpers shared by the analytics modules.
 *
 * Everything here is a pure function so the whole folder can be copied into
 * another app (EdgeBoard, High-Five, HMbet) without pulling in a dependency,
 * a database or a config object. No module in this folder imports from the rest
 * of SportsEdge.
 */

/** Clamp a number into [min, max]. NaN collapses to min. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

/** Clamp a probability into [eps, 1 - eps] so logs and odds never blow up. */
export function clampProbability(value: number, eps = 1e-6): number {
  return clamp(value, eps, 1 - eps);
}

/** log(p / (1 - p)) for a probability in (0, 1). */
export function logit(probability: number): number {
  const p = clampProbability(probability);
  return Math.log(p / (1 - p));
}

/** 1 / (1 + e^-x), the inverse of {@link logit}. */
export function expit(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

/** Arithmetic mean. Returns NaN for an empty array so callers must decide. */
export function mean(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/** Sample variance (n - 1 denominator). Returns NaN below two values. */
export function variance(values: readonly number[]): number {
  if (values.length < 2) return NaN;
  const mu = mean(values);
  let total = 0;
  for (const value of values) total += (value - mu) ** 2;
  return total / (values.length - 1);
}

/** Sample standard deviation (n - 1 denominator). */
export function standardDeviation(values: readonly number[]): number {
  return Math.sqrt(variance(values));
}

/** Quantile with linear interpolation between order statistics. p in [0, 1]. */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const position = clamp(p, 0, 1) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

/** Median, using {@link quantile}. */
export function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

/** Weighted mean; weights are normalised, so they need not sum to 1. */
export function weightedMean(values: readonly number[], weights: readonly number[]): number {
  if (values.length !== weights.length || values.length === 0) return NaN;
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < values.length; i++) {
    numerator += values[i] * weights[i];
    denominator += weights[i];
  }
  return denominator === 0 ? NaN : numerator / denominator;
}

/** Round to a fixed number of decimals, for stable reporting only. */
export function round(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Standard normal probability density. */
export function normalPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/**
 * Standard normal CDF via the Abramowitz & Stegun 7.1.26 error-function
 * approximation. Maximum absolute error is about 1.5e-7, which is far below
 * anything a sports model's own error can resolve.
 */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/**
 * Standard normal quantile via the Acklam rational approximation, refined by one
 * Halley step against {@link normalCdf}. Accuracy is better than 1e-9.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let x: number;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  // One Halley refinement.
  const error = normalCdf(x) - p;
  const u = error * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}
