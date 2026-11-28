/**
 * Bankroll sizing from a model probability and a real American price.
 *
 * The Kelly criterion itself is standard; this implementation follows the
 * approach in the BetIQ fork (backend/kelly.py, MIT licensed) by separating
 *   - edge in probability points,
 *   - full Kelly fraction of bankroll,
 *   - the fractional (default quarter) Kelly actually recommended, and
 *   - a hard cap so a single mispriced model output cannot suggest a huge stake.
 *
 * It never invents a probability or a price: missing/invalid inputs return
 * `available: false` with a reason. A non-positive edge returns a zero stake,
 * which is a real answer ("no bet"), not an error.
 */

export interface KellyOptions {
  /** Fraction of full Kelly to recommend. BetIQ defaults to quarter Kelly. */
  fraction?: number;
  /** Hard ceiling on the recommended bankroll percentage (0.02 = 2%). */
  capPct?: number;
}

export interface KellyResult {
  available: boolean;
  reason?: string;
  /** Model probability minus implied probability, in percentage points. */
  edgePct: number | null;
  /** Decimal odds minus 1. */
  decimalNet: number | null;
  /** Full Kelly as a fraction of bankroll (0.2 = 20%). */
  fullKelly: number | null;
  /** Fractional Kelly before the cap. */
  fractionalKelly: number | null;
  /** Recommended stake as a percentage of bankroll, after the cap. */
  stakePct: number | null;
  /** True when the cap reduced the recommendation. */
  capped: boolean;
}

function implied(american: number): number | null {
  if (!Number.isFinite(american) || american === 0) return null;
  return american > 0 ? 100 / (american + 100) : -american / (-american + 100);
}

/** American odds → decimal net odds (profit per 1 unit staked). */
export function decimalNetOdds(american: number): number | null {
  if (!Number.isFinite(american) || american === 0) return null;
  return american > 0 ? american / 100 : 100 / -american;
}

export function kellyStake(
  probability: number | null | undefined,
  americanOdds: number | null | undefined,
  options: KellyOptions = {},
): KellyResult {
  const fraction = Math.max(0.05, Math.min(1, options.fraction ?? 0.25));
  const capPct = Math.max(0, Math.min(0.1, options.capPct ?? 0.02));
  const empty: KellyResult = {
    available: false,
    edgePct: null,
    decimalNet: null,
    fullKelly: null,
    fractionalKelly: null,
    stakePct: null,
    capped: false,
  };
  if (probability == null || !Number.isFinite(probability) || probability <= 0 || probability >= 1) {
    return { ...empty, reason: 'a model probability between 0 and 1 is required' };
  }
  if (americanOdds == null || !Number.isFinite(americanOdds)) {
    return { ...empty, reason: 'a verified American price is required' };
  }
  const marketProbability = implied(americanOdds);
  const b = decimalNetOdds(americanOdds);
  if (marketProbability == null || b == null) {
    return { ...empty, reason: 'American odds may not be zero' };
  }
  const edgePct = Math.round((probability - marketProbability) * 1000) / 10;
  const fullKelly = (probability * b - (1 - probability)) / b;
  if (!(fullKelly > 0)) {
    return {
      ...empty,
      available: true,
      edgePct,
      decimalNet: Math.round(b * 1000) / 1000,
      fullKelly: 0,
      fractionalKelly: 0,
      stakePct: 0,
      capped: false,
    };
  }
  const fractionalKelly = fullKelly * fraction;
  const stakePct = Math.min(capPct, fractionalKelly);
  return {
    available: true,
    edgePct,
    decimalNet: Math.round(b * 1000) / 1000,
    fullKelly: Math.round(fullKelly * 10000) / 10000,
    fractionalKelly: Math.round(fractionalKelly * 10000) / 10000,
    stakePct: Math.round(stakePct * 10000) / 10000,
    capped: fractionalKelly > capPct,
  };
}
