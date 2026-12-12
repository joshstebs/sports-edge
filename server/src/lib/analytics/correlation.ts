/**
 * Parlay-leg correlation: what is actually known, what is assumed, and what must
 * never be presented as a price.
 *
 * Two facts drive this module:
 *
 * 1. Multiplying leg probabilities assumes independence. For same-game legs that
 *    assumption is false, sometimes badly.
 * 2. Without data, the *only* rigorous statement is the Frechet-Hoeffding bound:
 *    for any dependence structure,
 *        max(0, pA + pB - 1) <= P(A and B) <= min(pA, pB).
 *
 * So the report exposes that bound, the independent estimate, and (when history
 * exists) a copula estimate from an observed correlation. It deliberately does
 * not produce a "favorable" verdict: a book prices same-game parlays with its own
 * correlation model, so positive dependence is not free value — it is a sign that
 * the displayed independent product is the wrong number.
 *
 * History: SportsEdge's previous implementation (lib/sgpCorrelation.ts) used the
 * Bernoulli covariance identity P(A and B) = pA*pB + rho*sdA*sdB — algebraically
 * valid — but fed it hand-set "strengths" up to 0.85 and labelled strongly
 * correlated parlays "favorable", recommending exactly the slips where the
 * independent product is least trustworthy, with an invented CLV bonus and no
 * stated rho. That module now delegates here through lib/sgpLegGuard.ts, which
 * the renderer, the parlay finalizer and the LLM validator all share.
 */

import { clamp, clampProbability, mean, normalCdf, normalQuantile, standardDeviation } from './numeric.js';

/** Pearson correlation; returns NaN unless both series vary. */
export function pearsonCorrelation(x: readonly number[], y: readonly number[]): number {
  const n = Math.min(x.length, y.length);
  if (n < 2) return NaN;
  const meanX = mean(x.slice(0, n));
  const meanY = mean(y.slice(0, n));
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    covariance += dx * dy;
    varianceX += dx * dx;
    varianceY += dy * dy;
  }
  const denominator = Math.sqrt(varianceX * varianceY);
  return denominator > 0 ? covariance / denominator : NaN;
}

/**
 * Phi coefficient for two binary series — the correct correlation measure for
 * two bets that either win or lose. Also equals the Pearson correlation of 0/1
 * indicators.
 */
export function phiFromBinary(a: readonly (0 | 1)[], b: readonly (0 | 1)[]): { phi: number; n: number } {
  const n = Math.min(a.length, b.length);
  if (n < 2) return { phi: NaN, n };
  let both = 0;
  let onlyA = 0;
  let onlyB = 0;
  let neither = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === 1 && b[i] === 1) both++;
    else if (a[i] === 1) onlyA++;
    else if (b[i] === 1) onlyB++;
    else neither++;
  }
  const denominator = Math.sqrt((both + onlyA) * (onlyB + neither) * (both + onlyB) * (onlyA + neither));
  return { phi: denominator > 0 ? (both * neither - onlyA * onlyB) / denominator : NaN, n };
}

/** Frechet-Hoeffding bounds on a joint probability, valid for any dependence. */
export function jointProbabilityBounds(pA: number, pB: number): { low: number; high: number; width: number } {
  const a = clampProbability(pA);
  const b = clampProbability(pB);
  const low = Math.max(0, a + b - 1);
  const high = Math.min(a, b);
  return { low, high, width: high - low };
}

/** Independent joint probability, the number an ordinary parlay calculator uses. */
export function independentJointProbability(pA: number, pB: number): number {
  return clampProbability(pA) * clampProbability(pB);
}

/**
 * Bivariate normal CDF, the Gaussian-copula building block. Simpson integration
 * of the conditional normal CDF; reflected so the integration range stays in the
 * well-behaved lower tail. Absolute error is around 1e-7.
 */
export function bivariateNormalCdf(z1: number, z2: number, rho: number): number {
  const r = clamp(rho, -0.999999, 0.999999);
  if (Math.abs(r) < 1e-12) return normalCdf(z1) * normalCdf(z2);
  // Standard reflection identities keep the integration in the lower tail, where
  // Simpson's rule on a 400-point grid is accurate.
  if (z1 > 0 && z2 > 0) return normalCdf(z1) + normalCdf(z2) - 1 + bivariateNormalCdf(-z1, -z2, r);
  if (z1 > 0) return normalCdf(z2) - bivariateNormalCdf(-z1, z2, -r);
  if (z2 > 0) return normalCdf(z1) - bivariateNormalCdf(z1, -z2, -r);

  const s = Math.sqrt(1 - r * r);
  const lower = -9;
  const steps = 400;
  const h = (z1 - lower) / steps;
  let total = 0;
  for (let i = 0; i <= steps; i++) {
    const t = lower + i * h;
    const density = Math.exp(-0.5 * t * t) / Math.sqrt(2 * Math.PI);
    const conditional = normalCdf((z2 - r * t) / s);
    const weight = i === 0 || i === steps ? 1 : i % 2 === 1 ? 4 : 2;
    total += weight * density * conditional;
  }
  return (h / 3) * total;
}

/**
 * Joint probability under an explicit correlation assumption. `rho` is a Pearson
 * correlation on the underlying latent scale; the caller must supply it from data
 * and the returned object records it so nothing is hidden.
 */
export function copulaJointProbability(
  pA: number,
  pB: number,
  rho: number,
): { joint: number; rho: number; independent: number; bounds: { low: number; high: number } } {
  const a = clampProbability(pA);
  const b = clampProbability(pB);
  const joint = clamp(bivariateNormalCdf(normalQuantile(a), normalQuantile(b), rho), 0, Math.min(a, b));
  return { joint, rho, independent: a * b, bounds: jointProbabilityBounds(a, b) };
}

export type DependencyKind =
  | 'independent'
  | 'duplicate'
  | 'opposing'
  | 'logical-implication'
  | 'shared-driver'
  | 'same-game-unknown';

export interface ParlayLeg {
  id: string;
  eventId: string;
  sport: string;
  market: string;
  side: 'over' | 'under';
  probability: number;
  playerId?: string;
  team?: string;
}

export interface LegDependency {
  legA: string;
  legB: string;
  kind: DependencyKind;
  /** +1 means the legs tend to win together, -1 means they trade off. */
  direction: -1 | 0 | 1;
  /** Only set when a structural rule applies, never guessed. */
  impliedJoint?: number;
  reason: string;
}

/** Markets that logically imply another market on the same player. */
const IMPLICATION_RULES: Array<{ sport: string; from: string; to: string; reason: string }> = [
  { sport: 'mlb', from: 'homeruns', to: 'hits', reason: 'A home run is also a hit, so the home-run leg cannot win without the hits leg.' },
  { sport: 'mlb', from: 'homeruns', to: 'runs', reason: 'A home run always scores a run, so the home-run leg implies the runs leg.' },
  { sport: 'nhl', from: 'goals', to: 'shotsongoal', reason: 'A goal requires a shot on goal.' },
  { sport: 'nfl', from: 'passingtds', to: 'passingyards', reason: 'A passing touchdown requires passing yards.' },
];

function normalizeCoin(value: string): string {
  return value.toLowerCase().replace(/[^a-z]/g, '');
}

function implicationFor(sport: string, from: string, to: string): string | null {
  const rule = IMPLICATION_RULES.find(
    (candidate) => candidate.sport === sport && normalizeCoin(candidate.from) === from && normalizeCoin(candidate.to) === to,
  );
  return rule ? rule.reason : null;
}

/**
 * Classify the relationship between two legs. Structural rules only: anything
 * same-game that is not recognised is reported as unknown rather than assumed
 * independent.
 */
export function classifyDependency(a: ParlayLeg, b: ParlayLeg): LegDependency {
  const base = { legA: a.id, legB: b.id };
  if (a.eventId !== b.eventId) {
    return { ...base, kind: 'independent', direction: 0, reason: 'Different games: leg outcomes are treated as independent.' };
  }
  const samePlayer = Boolean(a.playerId) && a.playerId === b.playerId;
  const marketA = normalizeCoin(a.market);
  const marketB = normalizeCoin(b.market);

  if (samePlayer && marketA === marketB) {
    if (a.side === b.side) {
      return { ...base, kind: 'duplicate', direction: 1, reason: 'The same player and market on the same side twice: this is one leg counted twice, not a parlay.' };
    }
    return { ...base, kind: 'opposing', direction: -1, reason: 'Opposite sides of the same player market cannot both win.' };
  }

  if (samePlayer) {
    const forward = implicationFor(a.sport, marketA, marketB);
    if (forward && a.side === 'over' && b.side === 'over') {
      return { ...base, kind: 'logical-implication', direction: 1, impliedJoint: Math.min(a.probability, b.probability), reason: forward };
    }
    const reverse = implicationFor(b.sport, marketB, marketA);
    if (reverse && a.side === 'over' && b.side === 'over') {
      return { ...base, kind: 'logical-implication', direction: 1, impliedJoint: Math.min(a.probability, b.probability), reason: reverse };
    }
  }

  const sameTeam = Boolean(a.team) && a.team === b.team;
  if (sameTeam && a.side === b.side) {
    return {
      ...base,
      kind: 'shared-driver',
      direction: a.side === 'over' ? 1 : -1,
      reason: 'Both legs depend on the same team performance, so they move together more than independent multiplication implies.',
    };
  }

  return {
    ...base,
    kind: 'same-game-unknown',
    direction: 0,
    reason: 'Same game with no structural relationship rule: the correlation is unknown, so the independent product is an assumption, not a fact.',
  };
}

export type CorrelationWarningLevel = 'none' | 'info' | 'warning' | 'blocking';

export interface ParlayCorrelationReport {
  legs: number;
  pairs: LegDependency[];
  independentProbability: number;
  bounds: { low: number; high: number; width: number };
  level: CorrelationWarningLevel;
  warnings: string[];
  /** True when the displayed probability must not be treated as priced truth. */
  requiresCorrelationPricing: boolean;
  explanation: string;
}

/**
 * Full report for a parlay. `blocking` means the slip should not be offered at
 * all (duplicate or mutually exclusive legs). `warning` means it can be shown but
 * the probability is an assumption and the book's same-game price already
 * accounts for the correlation.
 */
export function parlayCorrelationReport(legs: readonly ParlayLeg[]): ParlayCorrelationReport {
  const pairs: LegDependency[] = [];
  for (let i = 0; i < legs.length; i++) {
    for (let j = i + 1; j < legs.length; j++) {
      pairs.push(classifyDependency(legs[i], legs[j]));
    }
  }
  const independentProbability = legs.reduce((product, leg) => product * clampProbability(leg.probability), 1);
  const pairBounds = legs.length >= 2
    ? jointProbabilityBounds(legs[0].probability, legs.slice(1).reduce((p, leg) => p * clampProbability(leg.probability), 1))
    : { low: independentProbability, high: independentProbability, width: 0 };

  const duplicates = pairs.filter((pair) => pair.kind === 'duplicate');
  const opposing = pairs.filter((pair) => pair.kind === 'opposing');
  const implicating = pairs.filter((pair) => pair.kind === 'logical-implication');
  const shared = pairs.filter((pair) => pair.kind === 'shared-driver');
  const unknown = pairs.filter((pair) => pair.kind === 'same-game-unknown');

  const warnings: string[] = [];
  for (const pair of duplicates) warnings.push(`Duplicate leg: ${pair.reason}`);
  for (const pair of opposing) warnings.push(`Opposing legs: ${pair.reason}`);
  for (const pair of implicating) warnings.push(`Dependent legs: ${pair.reason}`);
  for (const pair of shared) warnings.push(`Shared driver: ${pair.reason}`);
  if (unknown.length > 0) {
    warnings.push(`${unknown.length} same-game leg pair(s) have unknown correlation; the combined probability shown is the independent product and the true value could be anywhere in ${(100 * pairBounds.low).toFixed(1)}%–${(100 * pairBounds.high).toFixed(1)}%.`);
  }

  let level: CorrelationWarningLevel = 'none';
  if (duplicates.length > 0 || opposing.length > 0) level = 'blocking';
  else if (implicating.length > 0 || unknown.length > 0) level = 'warning';
  else if (shared.length > 0) level = 'info';

  return {
    legs: legs.length,
    pairs,
    independentProbability,
    bounds: pairBounds,
    level,
    warnings,
    requiresCorrelationPricing: implicating.length > 0 || shared.length > 0 || unknown.length > 0,
    explanation: level === 'blocking'
      ? 'This slip cannot be treated as a valid parlay: it contains duplicate or mutually exclusive legs.'
      : level === 'warning'
        ? 'At least one pair is correlated. The displayed combined probability assumes independence; sportsbooks price same-game correlation into the odds, so this is not free value.'
        : level === 'info'
          ? 'Legs share a driver and tend to move together; the independent product is approximate.'
          : 'Legs are in different games or structurally unrelated.',
  };
}

/**
 * Empirical phi with a standard error, for when the app has enough settled
 * history to estimate the correlation instead of assume it.
 */
export function estimateDependency(
  a: readonly (0 | 1)[],
  b: readonly (0 | 1)[],
): { phi: number; n: number; standardError: number; usable: boolean; explanation: string } {
  const { phi, n } = phiFromBinary(a, b);
  const standardError = n > 2 ? 1 / Math.sqrt(n - 2) : NaN;
  return {
    phi,
    n,
    standardError,
    usable: n >= 50,
    explanation: n < 50
      ? `${n} shared settled legs is too few to estimate correlation; treat the pair as unknown.`
      : `Estimated phi ${phi.toFixed(3)} +/- ${(2 * standardError).toFixed(3)} from ${n} shared legs.`,
  };
}

/** Spread of a set of per-pair correlations, used to flag unstable estimates. */
export function correlationStability(values: readonly number[]): { mean: number; spread: number; stable: boolean } {
  const usable = values.filter((value) => Number.isFinite(value));
  if (usable.length < 3) return { mean: NaN, spread: NaN, stable: false };
  const spread = standardDeviation(usable);
  return { mean: mean(usable), spread, stable: spread < 0.15 };
}
