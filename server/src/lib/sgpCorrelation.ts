/**
 * SGP correlation analysis.
 *
 * History: this module used to compute a joint probability from hand-set
 * "strengths" (up to 0.85) and label strongly correlated parlays **favorable**,
 * with a `clvAdjustment` of `strength * 0.15`. Both were invented numbers, and the
 * verdict was backwards: sportsbooks price same-game correlation into the slip, so
 * the independent-product advantage does not exist at the counter.
 *
 * The maths now lives in `lib/analytics/correlation.ts`:
 *   - Frechet-Hoeffding bounds, which need no assumption at all;
 *   - a Gaussian-copula joint probability only when a correlation is measured;
 *   - structural dependency rules that state only what is logically true.
 *
 * Verdicts are limited to `blocked` (duplicate or opposing legs), `correlated`
 * (same-game dependency: the displayed product is an assumption, not a price) and
 * `independent`.
 */

import type { CandidateLeg } from '../candidates/candidateTypes.js';
import type { DependencyKind } from './analytics/correlation.js';
import { canonicalMarket, guardLegs } from './sgpLegGuard.js';

export type SgpCorrelationVerdict = 'blocked' | 'correlated' | 'independent';

export interface CorrelationScore {
  leg1: CandidateLeg;
  leg2: CandidateLeg;
  kind: DependencyKind;
  direction: -1 | 0 | 1;
  reason: string;
}

export interface SgpCorrelationAnalysis {
  legs: CandidateLeg[];
  correlationScores: CorrelationScore[];
  recommendation: SgpCorrelationVerdict;
  /** True when the combined probability depends on an unmeasured correlation. */
  requiresCorrelationPricing: boolean;
  /** Rigorous range for the joint probability, for any dependence structure. */
  jointBounds: { low: number; high: number; width: number };
  duplicates: number[];
  opposing: number[];
  explanation: string;
}

/**
 * Analyse candidate legs for a same-game parlay. Pure: no pricing, no storage.
 */
export function analyzeSgpCorrelation(legs: CandidateLeg[]): SgpCorrelationAnalysis {
  const candidates = Array.isArray(legs) ? legs : [];
  const guard = guardLegs(candidates);
  const correlationScores: CorrelationScore[] = guard.pairs
    .filter((pair) => pair.kind !== 'independent')
    .map((pair) => ({
      leg1: candidates[pair.a],
      leg2: candidates[pair.b],
      kind: pair.kind,
      direction: pair.direction,
      reason: pair.reason,
    }))
    .filter((score) => Boolean(score.leg1 && score.leg2));

  return {
    legs: candidates,
    correlationScores,
    recommendation: guard.blocked ? 'blocked' : guard.requiresCorrelationPricing ? 'correlated' : 'independent',
    requiresCorrelationPricing: guard.requiresCorrelationPricing,
    jointBounds: { low: guard.report.bounds.low, high: guard.report.bounds.high, width: guard.report.bounds.width },
    duplicates: guard.duplicates,
    opposing: guard.opposing,
    explanation: guard.explanation,
  };
}

/** Human-readable verdict label. There is deliberately no "favorable" option. */
export function describeCorrelationVerdict(verdict: SgpCorrelationVerdict): string {
  switch (verdict) {
    case 'blocked':
      return 'Blocked / Invalid Slip';
    case 'correlated':
      return 'Correlated / Book Price Includes This';
    default:
      return 'Independent Legs';
  }
}

/**
 * Explanation for the chat response. Never claims value from correlation; states
 * the bounds and, when relevant, that the book already prices the dependency.
 */
export function getCorrelationExplanation(analysis: SgpCorrelationAnalysis): string {
  if (analysis.recommendation === 'blocked') {
    return `**Slip blocked.** ${analysis.explanation}`;
  }
  if (!analysis.correlationScores.length) {
    return 'No structural dependency between these legs. The combined probability is the independent product.';
  }
  const parts: string[] = ['**Same-game dependency detected.**'];
  for (const score of analysis.correlationScores.slice(0, 3)) {
    const left = score.leg1?.player_name || score.leg1?.market || 'leg 1';
    const right = score.leg2?.player_name || score.leg2?.market || 'leg 2';
    parts.push(`- ${left} ↔ ${right}: ${score.reason}`);
  }
  parts.push(
    `The true combined probability lies between ${(100 * analysis.jointBounds.low).toFixed(1)}% and ${(100 * analysis.jointBounds.high).toFixed(1)}%; the independent product is an assumption inside that range. Sportsbooks price this correlation into same-game odds, so a correlated slip is not extra value.`,
  );
  return parts.join('\n');
}

export { canonicalMarket };
