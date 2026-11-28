/**
 * Confidence intervals and uncertainty for small samples.
 *
 * Player-prop research lives or dies on sample size: an 8-game hit rate of 6/8
 * is not "75% likely", it is "somewhere between 35% and 97%". These functions
 * make that uncertainty explicit so a displayed number can never pretend to a
 * precision the data does not support.
 *
 * All intervals are two-sided; `confidence` is 1 - alpha.
 */

import { clampProbability, mean, normalQuantile, standardDeviation } from './numeric.js';

export interface Interval {
  low: number;
  high: number;
  /** Point estimate the interval is built around. */
  estimate: number;
  n: number;
  method: string;
}

function zFor(confidence: number): number {
  if (!(confidence > 0 && confidence < 1)) throw new Error('confidence must be in (0, 1)');
  return normalQuantile(1 - (1 - confidence) / 2);
}

/** Normal log-gamma via the Lanczos approximation (g = 7, n = 9). */
function lnGamma(x: number): number {
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) {
    // Reflection formula.
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  }
  const z = x - 1;
  let sum = coefficients[0];
  for (let i = 1; i < 9; i++) sum += coefficients[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Continued fraction for the incomplete beta function (Lentz's method). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const tiny = 1e-30;
  const maxIterations = 300;
  const eps = 1e-12;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIterations; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < eps) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  const lnBeta = lnGamma(a) + lnGamma(b) - lnGamma(a + b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - lnBeta) / a;
  if (x < (a + 1) / (a + b + 2)) return front * betaContinuedFraction(a, b, x);
  return 1 - (Math.exp(Math.log(1 - x) * b + Math.log(x) * a - lnBeta) / b) * betaContinuedFraction(b, a, 1 - x);
}

/** Quantile of the Beta(a, b) distribution, by bisection on the CDF. */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!(p > 0)) return 0;
  if (p >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 200; i++) {
    const mid = (low + high) / 2;
    if (regularizedIncompleteBeta(mid, a, b) < p) low = mid;
    else high = mid;
    if (high - low < 1e-12) break;
  }
  return (low + high) / 2;
}

/**
 * Wilson score interval. Preferred default for a hit rate: it behaves sensibly
 * at 0/8 and 8/8, where the Wald interval collapses to a zero-width lie.
 */
export function wilsonInterval(successes: number, n: number, confidence = 0.95): Interval {
  const k = clampCount(successes, n);
  const z = zFor(confidence);
  if (n === 0) return { low: 0, high: 1, estimate: NaN, n: 0, method: 'wilson' };
  const p = k / n;
  const denominator = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denominator;
  const halfWidth = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  return {
    low: Math.max(0, centre - halfWidth),
    high: Math.min(1, centre + halfWidth),
    estimate: p,
    n,
    method: 'wilson',
  };
}

/** Agresti-Coull interval (add z^2/2 successes and z^2/2 failures). */
export function agrestiCoullInterval(successes: number, n: number, confidence = 0.95): Interval {
  const k = clampCount(successes, n);
  const z = zFor(confidence);
  const adjustedN = n + z * z;
  const adjustedP = (k + (z * z) / 2) / adjustedN;
  const halfWidth = z * Math.sqrt((adjustedP * (1 - adjustedP)) / adjustedN);
  return {
    low: Math.max(0, adjustedP - halfWidth),
    high: Math.min(1, adjustedP + halfWidth),
    estimate: n === 0 ? NaN : k / n,
    n,
    method: 'agresti-coull',
  };
}

/**
 * Exact Clopper-Pearson interval. Wide, but it never claims more certainty than
 * the binomial likelihood supports — the right choice when a number will be
 * shown as "research evidence" on a 10-game sample.
 */
export function clopperPearsonInterval(successes: number, n: number, confidence = 0.95): Interval {
  const k = clampCount(successes, n);
  const alpha = 1 - confidence;
  if (n === 0) return { low: 0, high: 1, estimate: NaN, n: 0, method: 'clopper-pearson' };
  const low = k === 0 ? 0 : betaQuantile(alpha / 2, k, n - k + 1);
  const high = k === n ? 1 : betaQuantile(1 - alpha / 2, k + 1, n - k);
  return { low, high, estimate: k / n, n, method: 'clopper-pearson' };
}

function clampCount(successes: number, n: number): number {
  const k = Math.round(successes);
  return Math.max(0, Math.min(n, k));
}

/**
 * Student-t quantile via the Cornish-Fisher expansion in 1/df. Accurate to
 * roughly 1% for df >= 5 and deliberately conservative below that.
 */
export function tQuantile(p: number, degreesOfFreedom: number): number {
  if (!(p > 0 && p < 1)) throw new Error('p must be in (0, 1)');
  if (degreesOfFreedom > 1e6) return normalQuantile(p);
  const df = Math.max(1, degreesOfFreedom);
  const z = normalQuantile(p);
  const z2 = z * z;
  const g1 = (z2 + 1) * z / 4;
  const g2 = ((5 * z2 + 16) * z2 + 3) * z / 96;
  const g3 = (((3 * z2 + 19) * z2 + 17) * z2 - 15) * z / 384;
  const g4 = ((((79 * z2 + 776) * z2 + 1482) * z2 - 1920) * z2 - 945) * z / 92160;
  return z + g1 / df + g2 / df ** 2 + g3 / df ** 3 + g4 / df ** 4;
}

/**
 * Confidence interval for a mean using the t distribution. Used for averages of
 * per-game statistics (minutes, shots, targets), where n is small.
 */
export function meanConfidenceInterval(values: readonly number[], confidence = 0.95): Interval {
  const n = values.length;
  if (n < 2) {
    return { low: NaN, high: NaN, estimate: n === 1 ? values[0] : NaN, n, method: 't-mean' };
  }
  const mu = mean(values);
  const sd = standardDeviation(values);
  const t = tQuantile(1 - (1 - confidence) / 2, n - 1);
  const halfWidth = t * (sd / Math.sqrt(n));
  return { low: mu - halfWidth, high: mu + halfWidth, estimate: mu, n, method: 't-mean' };
}

/**
 * Sample size needed to estimate a proportion within +/- margin at a given
 * confidence, assuming worst-case p = 0.5. Used to gate "is this market's hit
 * rate even measurable yet?" without inventing precision.
 */
export function requiredSampleSize(marginOfError: number, confidence = 0.95): number {
  if (!(marginOfError > 0 && marginOfError < 1)) throw new Error('marginOfError must be in (0, 1)');
  const z = zFor(confidence);
  return Math.ceil((z * z * 0.25) / (marginOfError * marginOfError));
}

/** Width of an interval, for quick "did more data help?" comparisons. */
export function intervalWidth(interval: Interval): number {
  return interval.high - interval.low;
}

/** True when the interval sits entirely on one side of `threshold`. */
export function excludes(interval: Interval, threshold: number): boolean {
  return interval.low > threshold || interval.high < threshold;
}

/** Clamp a probability without exposing the epsilon convention to callers. */
export function safeProbability(value: number): number {
  return clampProbability(value);
}
