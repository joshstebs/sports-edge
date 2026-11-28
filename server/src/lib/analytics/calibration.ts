/**
 * Probability calibration: turning a model's raw score into a probability that
 * means what it says, and measuring whether it does.
 *
 * Why this exists: for betting, the *level* of a probability is what sets the
 * price comparison. A model that ranks players well but says 70% when the truth
 * is 60% loses money on every +EV filter. Published work on NBA betting models
 * found selecting on calibration rather than accuracy produced +34.7% ROI
 * against -35.2% for accuracy-selected models, so calibration is the primary
 * quality metric here, not accuracy.
 *
 * Two fitters are provided because they fail differently:
 *   Platt scaling  — smooth, extrapolates, one global slope. Right default.
 *   Isotonic (PAV) — step function, no shape assumption, but flat outside the
 *                    observed range and needs a few hundred samples.
 */

import { clamp, clampProbability, expit, logit, mean } from './numeric.js';
import { wilsonInterval, type Interval } from './intervals.js';

export interface LabeledPrediction {
  /** Raw model probability in (0, 1). */
  probability: number;
  /** Observed outcome: 1 = won, 0 = lost. Pushes must be excluded upstream. */
  outcome: 0 | 1;
}

export interface PlattModel {
  /** Slope on the logit scale. > 1 means the raw model was under-confident. */
  a: number;
  b: number;
  n: number;
  iterations: number;
  converged: boolean;
  logLoss: number;
}

export interface IsotonicBlock {
  low: number;
  high: number;
  value: number;
  n: number;
}

export interface IsotonicModel {
  blocks: IsotonicBlock[];
  n: number;
  /** Observed probability range; outside it the model is flat by construction. */
  range: { low: number; high: number };
}

function toSamples(samples: readonly LabeledPrediction[]): LabeledPrediction[] {
  return samples.filter(
    (s) => Number.isFinite(s.probability) && s.probability > 0 && s.probability < 1 && (s.outcome === 0 || s.outcome === 1),
  );
}

function logLossOf(samples: readonly LabeledPrediction[], model: (p: number) => number): number {
  if (samples.length === 0) return NaN;
  let total = 0;
  for (const sample of samples) {
    const p = clampProbability(model(sample.probability));
    total += sample.outcome === 1 ? -Math.log(p) : -Math.log(1 - p);
  }
  return total / samples.length;
}

/**
 * Fit Platt scaling p' = expit(a * logit(p) + b) by Newton's method with the
 * smoothed targets Platt recommends, which stop the fit running to infinity on
 * a separable sample.
 */
export function fitPlatt(samples: readonly LabeledPrediction[], maxIterations = 100): PlattModel {
  const rows = toSamples(samples);
  const n = rows.length;
  if (n === 0) return { a: 1, b: 0, n: 0, iterations: 0, converged: false, logLoss: NaN };

  const positives = rows.filter((r) => r.outcome === 1).length;
  const negatives = n - positives;
  const targetPositive = (positives + 1) / (positives + 2);
  const targetNegative = 1 / (negatives + 2);

  let a = 1;
  let b = 0;
  let converged = false;
  let iterations = 0;

  for (; iterations < maxIterations; iterations++) {
    let gA = 0;
    let gB = 0;
    let hAA = 0;
    let hAB = 0;
    let hBB = 0;
    for (const row of rows) {
      const x = logit(row.probability);
      const target = row.outcome === 1 ? targetPositive : targetNegative;
      const p = expit(a * x + b);
      const residual = p - target;
      const weight = Math.max(p * (1 - p), 1e-9);
      gA += residual * x;
      gB += residual;
      hAA += weight * x * x;
      hAB += weight * x;
      hBB += weight;
    }
    const det = hAA * hBB - hAB * hAB;
    if (Math.abs(det) < 1e-12) break;
    const stepA = (hBB * gA - hAB * gB) / det;
    const stepB = (hAA * gB - hAB * gA) / det;
    a = clamp(a - 0.5 * stepA, 0.01, 20);
    b = clamp(b - 0.5 * stepB, -20, 20);
    if (Math.abs(stepA) < 1e-8 && Math.abs(stepB) < 1e-8) {
      converged = true;
      break;
    }
  }

  return {
    a,
    b,
    n,
    iterations,
    converged,
    logLoss: logLossOf(rows, (p) => expit(a * logit(p) + b)),
  };
}

/** Apply a fitted Platt model to a raw probability. */
export function applyPlatt(model: PlattModel, probability: number): number {
  return clampProbability(expit(model.a * logit(probability) + model.b));
}

/**
 * Pool-adjacent-violators isotonic regression. Monotone by construction, so a
 * calibrated probability can never fall when the raw score rises.
 */
export function fitIsotonic(samples: readonly LabeledPrediction[]): IsotonicModel {
  const rows = toSamples(samples).sort((x, y) => x.probability - y.probability);
  const n = rows.length;
  if (n === 0) return { blocks: [], n: 0, range: { low: NaN, high: NaN } };

  interface Working {
    low: number;
    high: number;
    sum: number;
    count: number;
  }
  const stack: Working[] = [];
  for (const row of rows) {
    stack.push({ low: row.probability, high: row.probability, sum: row.outcome, count: 1 });
    while (stack.length >= 2) {
      const last = stack[stack.length - 1];
      const previous = stack[stack.length - 2];
      if (previous.sum / previous.count > last.sum / last.count) {
        stack.pop();
        stack.pop();
        stack.push({
          low: previous.low,
          high: last.high,
          sum: previous.sum + last.sum,
          count: previous.count + last.count,
        });
      } else break;
    }
  }

  return {
    blocks: stack.map((block) => ({
      low: block.low,
      high: block.high,
      value: block.sum / block.count,
      n: block.count,
    })),
    n,
    range: { low: rows[0].probability, high: rows[n - 1].probability },
  };
}

/** Linear interpolation between isotonic blocks; flat outside the fitted range. */
export function applyIsotonic(model: IsotonicModel, probability: number): number {
  if (model.blocks.length === 0) return clampProbability(probability);
  if (probability <= model.blocks[0].low) return clampProbability(model.blocks[0].value);
  const last = model.blocks[model.blocks.length - 1];
  if (probability >= last.high) return clampProbability(last.value);
  for (let i = 0; i < model.blocks.length; i++) {
    const block = model.blocks[i];
    if (probability >= block.low && probability <= block.high) return clampProbability(block.value);
    const next = model.blocks[i + 1];
    if (next && probability > block.high && probability < next.low) {
      const span = next.low - block.high || 1;
      const weight = (probability - block.high) / span;
      return clampProbability(block.value * (1 - weight) + next.value * weight);
    }
  }
  return clampProbability(probability);
}

export interface ReliabilityBin {
  low: number;
  high: number;
  n: number;
  meanPredicted: number;
  observedRate: number;
  /** Wilson interval on the observed rate inside this bin. */
  interval: Interval;
  gap: number;
}

/** Split predictions into equal-width probability bins and compare to reality. */
export function reliabilityCurve(samples: readonly LabeledPrediction[], binCount = 10): ReliabilityBin[] {
  const rows = toSamples(samples);
  const bins = Math.max(2, Math.floor(binCount));
  const result: ReliabilityBin[] = [];
  for (let i = 0; i < bins; i++) {
    const low = i / bins;
    const high = (i + 1) / bins;
    const inBin = rows.filter((row) => (i === bins - 1 ? row.probability >= low && row.probability <= high : row.probability >= low && row.probability < high));
    if (inBin.length === 0) continue;
    const wins = inBin.reduce((sum, row) => sum + row.outcome, 0);
    const meanPredicted = mean(inBin.map((row) => row.probability));
    const interval = wilsonInterval(wins, inBin.length);
    result.push({
      low,
      high,
      n: inBin.length,
      meanPredicted,
      observedRate: wins / inBin.length,
      interval,
      gap: wins / inBin.length - meanPredicted,
    });
  }
  return result;
}

/** Sample-weighted mean absolute gap between predicted and observed. */
export function expectedCalibrationError(bins: readonly ReliabilityBin[]): number {
  const total = bins.reduce((sum, bin) => sum + bin.n, 0);
  if (total === 0) return NaN;
  return bins.reduce((sum, bin) => sum + (bin.n / total) * Math.abs(bin.gap), 0);
}

/** Worst single-bin gap, weighted the same way as ECE. */
export function maximumCalibrationError(bins: readonly ReliabilityBin[]): number {
  if (bins.length === 0) return NaN;
  return Math.max(...bins.map((bin) => Math.abs(bin.gap)));
}

/** Brier score: mean squared error of the probabilities. Lower is better. */
export function brierScore(samples: readonly LabeledPrediction[]): number {
  const rows = toSamples(samples);
  if (rows.length === 0) return NaN;
  let total = 0;
  for (const row of rows) total += (row.probability - row.outcome) ** 2;
  return total / rows.length;
}

/**
 * Brier skill score against a reference (usually the market's no-vig
 * probability). Positive means the model beat the reference.
 */
export function brierSkillScore(samples: readonly LabeledPrediction[], reference: readonly number[] | number): number {
  const rows = toSamples(samples);
  if (rows.length === 0) return NaN;
  const referenceScores = Array.isArray(reference) ? reference : rows.map(() => reference as number);
  if (referenceScores.length !== rows.length) throw new Error('reference length must match samples');
  const model = brierScore(rows);
  let referenceTotal = 0;
  for (let i = 0; i < rows.length; i++) {
    referenceTotal += (clampProbability(referenceScores[i]) - rows[i].outcome) ** 2;
  }
  const referenceBrier = referenceTotal / rows.length;
  if (referenceBrier === 0) return NaN;
  return 1 - model / referenceBrier;
}

/** Log loss (cross-entropy). Punishes confident mistakes harder than Brier. */
export function logLoss(samples: readonly LabeledPrediction[]): number {
  const rows = toSamples(samples);
  if (rows.length === 0) return NaN;
  let total = 0;
  for (const row of rows) {
    const p = clampProbability(row.probability);
    total += row.outcome === 1 ? -Math.log(p) : -Math.log(1 - p);
  }
  return total / rows.length;
}

export interface CalibrationSlope {
  slope: number;
  intercept: number;
  /** Standard error of the slope from the observed information. */
  standardError: number;
  n: number;
  converged: boolean;
}

/**
 * Fit outcome ~ logit(predicted). A slope below 1 means the model is
 * over-confident (predictions spread wider than reality), above 1 means it is
 * under-confident. This is the single most useful calibration diagnostic for a
 * probability model because it is scale-free.
 */
export function calibrationSlope(samples: readonly LabeledPrediction[], maxIterations = 100): CalibrationSlope {
  const rows = toSamples(samples);
  if (rows.length < 2) return { slope: NaN, intercept: NaN, standardError: NaN, n: rows.length, converged: false };
  let slope = 1;
  let intercept = 0;
  let converged = false;
  let information = 0;
  let iterations = 0;
  for (; iterations < maxIterations; iterations++) {
    let gSlope = 0;
    let gIntercept = 0;
    let hSlope = 0;
    let hCross = 0;
    let hIntercept = 0;
    for (const row of rows) {
      const x = logit(row.probability);
      const p = expit(slope * x + intercept);
      const residual = p - row.outcome;
      const weight = Math.max(p * (1 - p), 1e-9);
      gSlope += residual * x;
      gIntercept += residual;
      hSlope += weight * x * x;
      hCross += weight * x;
      hIntercept += weight;
    }
    const det = hSlope * hIntercept - hCross * hCross;
    if (Math.abs(det) < 1e-12) break;
    const stepSlope = (hIntercept * gSlope - hCross * gIntercept) / det;
    const stepIntercept = (hSlope * gIntercept - hCross * gSlope) / det;
    slope -= 0.5 * stepSlope;
    intercept -= 0.5 * stepIntercept;
    information = det / hIntercept; // inverse-variance of the slope
    if (Math.abs(stepSlope) < 1e-8 && Math.abs(stepIntercept) < 1e-8) {
      converged = true;
      break;
    }
  }
  return {
    slope,
    intercept,
    standardError: information > 0 ? 1 / Math.sqrt(information) : NaN,
    n: rows.length,
    converged,
  };
}

export type CalibrationVerdict = 'insufficient-sample' | 'overconfident' | 'underconfident' | 'calibrated';

export interface CalibrationReport {
  n: number;
  brier: number;
  logLoss: number;
  ece: number;
  mce: number;
  slope: number;
  slopeStandardError: number;
  verdict: CalibrationVerdict;
  /** Human-readable reason for the verdict, safe to show to a user. */
  explanation: string;
  bins: ReliabilityBin[];
}

/**
 * One call that produces everything needed to decide whether a model's
 * probabilities are trustworthy yet. `minSample` is deliberately required:
 * calibration claims on 20 rows are noise.
 */
export function calibrationReport(
  samples: readonly LabeledPrediction[],
  options: { bins?: number; minSample?: number } = {},
): CalibrationReport {
  const rows = toSamples(samples);
  const minSample = options.minSample ?? 100;
  const bins = reliabilityCurve(rows, options.bins ?? 10);
  const slope = calibrationSlope(rows);
  const ece = expectedCalibrationError(bins);
  const report: CalibrationReport = {
    n: rows.length,
    brier: brierScore(rows),
    logLoss: logLoss(rows),
    ece,
    mce: maximumCalibrationError(bins),
    slope: slope.slope,
    slopeStandardError: slope.standardError,
    verdict: 'insufficient-sample',
    explanation: '',
    bins,
  };
  if (rows.length < minSample || !Number.isFinite(slope.slope)) {
    report.verdict = 'insufficient-sample';
    report.explanation = `Only ${rows.length} settled predictions; at least ${minSample} are needed before calibration can be judged.`;
    return report;
  }
  const distance = Math.abs(slope.slope - 1);
  const tolerance = Number.isFinite(slope.standardError) ? 2 * slope.standardError : 0.25;
  if (distance <= tolerance) {
    report.verdict = 'calibrated';
    report.explanation = `Calibration slope ${slope.slope.toFixed(2)} is consistent with 1.0 given ${rows.length} samples; predicted probabilities match observed rates.`;
  } else if (slope.slope < 1) {
    report.verdict = 'overconfident';
    report.explanation = `Calibration slope ${slope.slope.toFixed(2)} is below 1.0: the model's probabilities are too extreme. Shrink them toward 50% before using them to find edges.`;
  } else {
    report.verdict = 'underconfident';
    report.explanation = `Calibration slope ${slope.slope.toFixed(2)} is above 1.0: the model's probabilities are too timid. Its strongest signals are stronger than advertised.`;
  }
  return report;
}

/** Convenience: best single-number summary of probability quality. */
export function scoreSummary(samples: readonly LabeledPrediction[]): { n: number; brier: number; logLoss: number } {
  return { n: toSamples(samples).length, brier: brierScore(samples), logLoss: logLoss(samples) };
}
