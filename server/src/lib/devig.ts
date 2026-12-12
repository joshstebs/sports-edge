/**
 * Two-way no-vig probability estimation.
 *
 * Concept adapted from the BetIQ fork (backend/devig.py, MIT licensed), which
 * treats "remove the vig" as a distinct, testable step instead of dividing by
 * the overround everywhere. SportsEdge previously inlined the proportional
 * calculation in two places inside the game-market screener; this module gives
 * one implementation with an explicit method label so the reported number can
 * always be explained.
 *
 * Methods implemented:
 *   proportional — p_i = raw_i / sum(raw). Preserves the book's relative
 *                  pricing. This is the historical SportsEdge behaviour.
 *   additive     — subtract an equal share of the overround from each side.
 *                  Common for balanced two-way markets.
 *   power        — p_i = raw_i^k with k solved so the probabilities sum to 1.
 *                  Moves less probability onto longshots than proportional.
 *
 * Shin's method is intentionally NOT implemented here. A naive port of the
 * published formula collapses to z = 0 for two-way markets, which would look
 * like a favourite-longshot correction while changing nothing. Reporting an
 * unimplemented method as available would be worse than leaving it out.
 */

export type DevigMethod = 'proportional' | 'additive' | 'power';

export interface NoVigResult {
  available: boolean;
  method: DevigMethod;
  reason?: string;
  /** No-vig probabilities for side A and side B; null when unavailable. */
  a: number | null;
  b: number | null;
  /** Book overround (sum of raw implied probabilities). 1.0476 = 4.76% vig. */
  overround: number | null;
  vigPct: number | null;
  rawA: number | null;
  rawB: number | null;
}

/** American odds → implied probability (0..1). Returns null for 0/invalid. */
export function impliedProbability(american: number | null | undefined): number | null {
  if (american == null || !Number.isFinite(american) || american === 0) return null;
  return american > 0 ? 100 / (american + 100) : -american / (-american + 100);
}

function clampProbability(value: number): number {
  return Math.max(0.001, Math.min(0.999, value));
}

/** Solve raw^k_a + raw^k_b = 1 for k > 0 by bisection. */
function solvePowerExponent(a: number, b: number): number {
  let low = 1e-6;
  let high = 12;
  for (let i = 0; i < 80; i++) {
    const mid = (low + high) / 2;
    const total = a ** mid + b ** mid;
    if (total > 1) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/**
 * Remove the vig from a two-sided market. Both prices must describe the same
 * event; a missing or zero price returns `available: false` rather than a
 * guessed probability.
 */
export function removeVig(
  oddsA: number | null | undefined,
  oddsB: number | null | undefined,
  method: DevigMethod = 'proportional',
): NoVigResult {
  const rawA = impliedProbability(oddsA);
  const rawB = impliedProbability(oddsB);
  const base = { method, a: null, b: null, overround: null, vigPct: null, rawA, rawB } as const;
  if (rawA == null || rawB == null) {
    return { ...base, available: false, reason: 'both sides of the market need a valid American price' };
  }
  const overround = rawA + rawB;
  if (!(overround > 0)) {
    return { ...base, available: false, overround, reason: 'prices produced a non-positive overround' };
  }
  const vigPct = Math.round((overround - 1) * 10000) / 100;

  if (method === 'additive') {
    const half = (overround - 1) / 2;
    return {
      ...base, available: true, overround, vigPct,
      a: clampProbability(rawA - half), b: clampProbability(rawB - half),
    };
  }
  if (method === 'power') {
    const k = solvePowerExponent(rawA, rawB);
    return {
      ...base, available: true, overround, vigPct,
      a: clampProbability(rawA ** k), b: clampProbability(rawB ** k),
    };
  }
  return { ...base, available: true, overround, vigPct, a: rawA / overround, b: rawB / overround };
}

/** Percent helper used by tool payloads (one decimal place). */
export function toPct(probability: number | null): number | null {
  if (probability == null || !Number.isFinite(probability)) return null;
  return Math.round(probability * 1000) / 10;
}
