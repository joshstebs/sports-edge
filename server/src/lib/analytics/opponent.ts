/**
 * Opponent-strength adjustment.
 *
 * A hitter facing a bottom-five pitching staff is not the same proposition as the
 * same hitter facing an ace, but "season average vs this opponent" rarely has
 * enough games to say anything. The approach here is the standard one used for
 * rate stats: multiply the player's rate by the opponent's allowance relative to
 * the league, then shrink that multiplier toward 1 by how much opponent data
 * exists.
 *
 * Nothing here invents a league constant. `leagueRate` must be supplied from the
 * data the app already fetches.
 */

import { clamp, clampProbability, mean } from './numeric.js';
import { sampleWeight } from './shrinkage.js';

/** Bill James' log5: probability that A beats B given both vs average. */
export function log5(probabilityA: number, probabilityB: number): number {
  const a = clampProbability(probabilityA);
  const b = clampProbability(probabilityB);
  const denominator = a + b - 2 * a * b;
  if (!(denominator > 0)) return 0.5;
  return clamp((a - a * b) / denominator, 0, 1);
}

export interface OpponentAdjustment {
  /** Multiplier applied to the player's rate. 1 = league average opponent. */
  multiplier: number;
  /** How far the raw multiplier was allowed to move, 0..1. */
  appliedWeight: number;
  rawMultiplier: number;
  opponentIndex: number;
  explanation: string;
}

/**
 * Multiplier from an opponent's allowed rate.
 *
 * `opponentGames` controls shrinkage: with 3 games the opponent "tendency" is
 * noise, so the multiplier stays near 1. `priorWeight` is how many opponent games
 * the league average is worth (default 12).
 */
export function opponentMultiplier(options: {
  opponentAllowedRate: number;
  leagueRate: number;
  opponentGames: number;
  priorWeight?: number;
  /** Hard cap so one extreme opponent cannot double a projection. */
  cap?: number;
}): OpponentAdjustment {
  const league = Math.max(1e-9, options.leagueRate);
  const raw = options.opponentAllowedRate / league;
  const weight = sampleWeight(Math.max(0, options.opponentGames), options.priorWeight ?? 12);
  const cap = options.cap ?? 1.5;
  const multiplier = clamp(1 + weight * (raw - 1), 1 / cap, cap);
  return {
    multiplier,
    appliedWeight: weight,
    rawMultiplier: raw,
    opponentIndex: raw,
    explanation: weight === 0
      ? 'No opponent sample: the league-average matchup was used.'
      : `Opponent allows ${(100 * (raw - 1)).toFixed(0)}% ${raw >= 1 ? 'more' : 'less'} than league average; applied at ${(100 * weight).toFixed(0)}% weight after shrinkage.`,
  };
}

export interface AdjustedProjection {
  projection: number;
  baseProjection: number;
  multiplier: number;
  appliedWeight: number;
  explanation: string;
}

/**
 * Apply an opponent adjustment to a projection. The projection is clamped to
 * non-negative because counting stats cannot go below zero.
 */
export function adjustedProjection(options: {
  baseProjection: number;
  opponentAllowedRate: number;
  leagueRate: number;
  opponentGames: number;
  priorWeight?: number;
  cap?: number;
}): AdjustedProjection {
  const adjustment = opponentMultiplier(options);
  return {
    projection: Math.max(0, options.baseProjection * adjustment.multiplier),
    baseProjection: options.baseProjection,
    multiplier: adjustment.multiplier,
    appliedWeight: adjustment.appliedWeight,
    explanation: adjustment.explanation,
  };
}

/**
 * Strength of schedule: the mean opponent allowance a player has already faced,
 * relative to the league. 1.10 means they have faced defences 10% softer than
 * average, so their raw rate flatters them.
 */
export function strengthOfSchedule(opponentAllowedRates: readonly number[], leagueRate: number): number {
  if (opponentAllowedRates.length === 0 || !(leagueRate > 0)) return 1;
  return mean(opponentAllowedRates) / leagueRate;
}

/**
 * Undo schedule luck: divide a raw rate by the difficulty of the schedule it was
 * posted against. Used before comparing two players with different fixtures.
 */
export function scheduleAdjustedRate(rawRate: number, opponentAllowedRates: readonly number[], leagueRate: number): number {
  const sos = strengthOfSchedule(opponentAllowedRates, leagueRate);
  if (!(sos > 0)) return rawRate;
  return rawRate / sos;
}

/**
 * Matchup-specific evidence: a player's own history against one opponent, shrunk
 * hard because it is almost always a handful of games. This is the honest answer
 * to "he rakes against lefties" — usually the sample is too small to act on.
 */
export function matchupEvidence(options: {
  successes: number;
  n: number;
  baseline: number;
  priorWeight?: number;
}): { rate: number; shrunk: number; weight: number; usable: boolean; explanation: string } {
  const priorWeight = options.priorWeight ?? 15;
  const weight = sampleWeight(options.n, priorWeight);
  const observed = options.n > 0 ? options.successes / options.n : NaN;
  const shrunk = weight * (Number.isFinite(observed) ? observed : options.baseline) + (1 - weight) * options.baseline;
  return {
    rate: observed,
    shrunk,
    weight,
    usable: options.n >= 10,
    explanation: options.n < 10
      ? `${options.n} games against this opponent is not enough to adjust a projection; the baseline was kept.`
      : `Adjusted to ${(100 * shrunk).toFixed(0)}% using ${options.n} head-to-head games at ${(100 * weight).toFixed(0)}% weight.`,
  };
}
