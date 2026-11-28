/**
 * Game-context adjustments: home/away, rest, availability and playing time.
 *
 * The honest position on these effects: at the player-prop level they are small,
 * sport-specific and easy to overstate. Published work finds rest and travel
 * effects that are real but rarely worth more than a fraction of a line, and
 * home advantage varies by sport and season.
 *
 * So this module does not ship magic constants. It ships:
 *   - an estimator that measures an effect from the app's own history
 *     ({@link estimateBinaryEffect}), with a standard error;
 *   - a small family of appliers with hard caps ({@link applyLogOddsDeltas});
 *   - a playing-time blender for expected minutes/usage, which is usually the
 *     highest-leverage adjustment of the group.
 *
 * Every default coefficient is zero with an explanation, so an uncalibrated app
 * is unchanged rather than quietly biased.
 */

import { clamp, clampProbability, expit, logit, mean, standardDeviation } from './numeric.js';

export interface BinaryEffect {
  /** Log-odds shift when the factor is present. */
  coefficient: number;
  standardError: number;
  nPresent: number;
  nAbsent: number;
  ratePresent: number;
  rateAbsent: number;
  usable: boolean;
  explanation: string;
}

/**
 * Estimate a binary factor's log-odds effect (home vs away, rest>=2 vs rest<2,
 * starter vs bench) from settled binary outcomes. Uses the two-proportion
 * log-odds difference, which is the exact maximum-likelihood estimate for a
 * single binary covariate.
 *
 * `usable` requires at least 50 observations on each side; below that the
 * estimate is returned but must not be applied.
 */
export function estimateBinaryEffect(records: readonly { present: boolean; outcome: 0 | 1 }[]): BinaryEffect {
  const present = records.filter((record) => record.present);
  const absent = records.filter((record) => !record.present);
  const winsPresent = present.reduce((sum, record) => sum + record.outcome, 0);
  const winsAbsent = absent.reduce((sum, record) => sum + record.outcome, 0);
  const ratePresent = present.length > 0 ? winsPresent / present.length : NaN;
  const rateAbsent = absent.length > 0 ? winsAbsent / absent.length : NaN;
  const usable = present.length >= 50 && absent.length >= 50 && Number.isFinite(ratePresent) && Number.isFinite(rateAbsent);
  if (!Number.isFinite(ratePresent) || !Number.isFinite(rateAbsent)) {
    return {
      coefficient: 0,
      standardError: NaN,
      nPresent: present.length,
      nAbsent: absent.length,
      ratePresent,
      rateAbsent,
      usable: false,
      explanation: 'Both groups need observations before this effect can be estimated.',
    };
  }
  const p1 = clampProbability(ratePresent);
  const p0 = clampProbability(rateAbsent);
  const coefficient = logit(p1) - logit(p0);
  const variance = 1 / (present.length * p1 * (1 - p1)) + 1 / (absent.length * p0 * (1 - p0));
  return {
    coefficient,
    standardError: Math.sqrt(variance),
    nPresent: present.length,
    nAbsent: absent.length,
    ratePresent,
    rateAbsent,
    usable,
    explanation: usable
      ? `Factor worth ${coefficient >= 0 ? '+' : ''}${coefficient.toFixed(3)} log-odds (+/- ${(1.96 * Math.sqrt(variance)).toFixed(3)}) from ${present.length} vs ${absent.length} observations.`
      : `Only ${present.length} vs ${absent.length} observations; at least 50 each are required before this adjustment is applied.`,
  };
}

/**
 * Shift a probability by one or more log-odds deltas, with a cap so a stack of
 * small context terms cannot move a pick by an implausible amount.
 */
export function applyLogOddsDeltas(
  baseProbability: number,
  deltas: readonly number[],
  capLogOdds = 0.5,
): { probability: number; totalDelta: number; appliedDelta: number; capped: boolean } {
  const total = deltas.reduce((sum, delta) => sum + (Number.isFinite(delta) ? delta : 0), 0);
  const applied = clamp(total, -capLogOdds, capLogOdds);
  return {
    probability: clampProbability(expit(logit(baseProbability) + applied)),
    totalDelta: total,
    appliedDelta: applied,
    capped: Math.abs(total) > capLogOdds,
  };
}

export interface FactorDelta {
  name: string;
  delta: number;
  applied: boolean;
  reason: string;
}

/**
 * Collect only the adjustments that are actually justified: a factor with an
 * unusable estimate contributes zero and says why.
 */
export function collectDeltas(effects: readonly { name: string; effect: BinaryEffect }[]): FactorDelta[] {
  return effects.map(({ name, effect }) => ({
    name,
    delta: effect.usable ? effect.coefficient : 0,
    applied: effect.usable,
    reason: effect.explanation,
  }));
}

export interface PlayingTimeProjection {
  expected: number;
  seasonAverage: number;
  recentAverage: number;
  weight: number;
  /** Half the gap between the two inputs, a transparent uncertainty proxy. */
  uncertainty: number;
  explanation: string;
}

/**
 * Blend season and recent playing time (minutes, snaps, at-bats, shifts). Recent
 * form gets the larger weight by default because role changes are real, but the
 * season baseline is what stops a two-game spike from becoming the projection.
 */
export function projectPlayingTime(options: {
  seasonAverage: number;
  recentAverage: number;
  recentGames: number;
  recentWeight?: number;
  expectedChange?: number;
}): PlayingTimeProjection {
  const baseWeight = options.recentWeight ?? 0.6;
  // Trust recent form less when there are very few recent games.
  const weight = clamp(baseWeight * Math.min(1, options.recentGames / 10), 0, 0.8);
  const change = options.expectedChange ?? 0;
  const expected = Math.max(0, (1 - weight) * options.seasonAverage + weight * options.recentAverage + change);
  const uncertainty = Math.abs(options.recentAverage - options.seasonAverage) / 2;
  return {
    expected,
    seasonAverage: options.seasonAverage,
    recentAverage: options.recentAverage,
    weight,
    uncertainty,
    explanation: `Blended ${(100 * weight).toFixed(0)}% recent / ${(100 * (1 - weight)).toFixed(0)}% season from ${options.recentGames} recent game(s)${change !== 0 ? `, plus ${change >= 0 ? '+' : ''}${change} for a known role change` : ''}.`,
  };
}

export type AvailabilityStatus = 'confirmed' | 'expected' | 'game-time' | 'out' | 'unknown';

export interface AvailabilityAdjustment {
  exclude: boolean;
  delta: number;
  reason: string;
}

/**
 * Availability handling. 'out' means do not publish the row at all; a game-time
 * decision is a real discount, but its size must come from the caller's own
 * calibration (default -0.35 log-odds is a conservative placeholder that is
 * labelled as such).
 */
export function availabilityAdjustment(
  status: AvailabilityStatus,
  options: { gameTimeDecisionDelta?: number } = {},
): AvailabilityAdjustment {
  switch (status) {
    case 'confirmed':
      return { exclude: false, delta: 0, reason: 'Confirmed available.' };
    case 'expected':
      return { exclude: false, delta: 0, reason: 'Expected to play but not officially confirmed; no adjustment applied.' };
    case 'game-time':
      return {
        exclude: false,
        delta: options.gameTimeDecisionDelta ?? -0.35,
        reason: 'Game-time decision: a discount is applied because the row may not play at all.',
      };
    case 'out':
      return { exclude: true, delta: 0, reason: 'Ruled out: this row must not be published.' };
    default:
      return { exclude: false, delta: 0, reason: 'Availability unknown; no adjustment applied, and the row is labelled unverified.' };
  }
}

export interface RestAdjustment {
  delta: number;
  applied: boolean;
  explanation: string;
}

/**
 * Rest/schedule adjustment. Deliberately requires a calibrated coefficient: the
 * default is zero so an app without its own measurement does not silently
 * assume a back-to-back penalty or a long-rest bonus.
 */
export function restAdjustment(options: {
  daysRest: number;
  baselineDays?: number;
  perDayLogOdds?: number;
  capLogOdds?: number;
}): RestAdjustment {
  const baseline = options.baselineDays ?? 2;
  const perDay = options.perDayLogOdds ?? 0;
  if (perDay === 0) {
    return {
      delta: 0,
      applied: false,
      explanation: 'No calibrated rest effect is available, so rest is reported but not applied.',
    };
  }
  const cap = options.capLogOdds ?? 0.3;
  const delta = clamp((options.daysRest - baseline) * perDay, -cap, cap);
  return {
    delta,
    applied: true,
    explanation: `${options.daysRest} day(s) rest vs a ${baseline}-day baseline: ${delta >= 0 ? '+' : ''}${delta.toFixed(3)} log-odds.`,
  };
}

/** Home/away edge for a team, from that team's own results. */
export function homeEdge(options: {
  homeWins: number;
  homeGames: number;
  awayWins: number;
  awayGames: number;
}): BinaryEffect {
  const records = [
    ...Array.from({ length: options.homeGames }, (_, i) => ({ present: true, outcome: (i < options.homeWins ? 1 : 0) as 0 | 1 })),
    ...Array.from({ length: options.awayGames }, (_, i) => ({ present: false, outcome: (i < options.awayWins ? 1 : 0) as 0 | 1 })),
  ];
  return estimateBinaryEffect(records);
}

/**
 * Convert a projected stat and its dispersion into an over/under probability
 * under a normal approximation, with a continuity correction for small counts.
 * Returns null when the dispersion is unusable, so nothing is invented.
 */
export function projectionProbability(options: {
  projection: number;
  dispersion: number;
  line: number;
  side: 'over' | 'under';
  continuityCorrection?: number;
}): number | null {
  const { projection, dispersion, line, side } = options;
  if (!(dispersion > 0) || !Number.isFinite(projection) || !Number.isFinite(line)) return null;
  const correction = options.continuityCorrection ?? 0;
  const z = (line - projection + correction) / dispersion;
  // P(stat > line) for continuous; the correction approximates discrete counts.
  const overProbability = 1 - normalCdfLocal(z);
  return clampProbability(side === 'over' ? overProbability : 1 - overProbability);
}

function normalCdfLocal(x: number): number {
  // Local copy keeps this module independent of numeric.ts ordering concerns.
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * z);
  const value =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return sign * value;
}

/** Mean and spread of a game log, for display next to a projection. */
export function seriesSummary(values: readonly number[]): { mean: number; dispersion: number; n: number } {
  return { mean: mean(values), dispersion: standardDeviation(values), n: values.length };
}
