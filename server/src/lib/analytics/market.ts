/**
 * Market maths: de-vigging, multi-book consensus, and closing line value.
 *
 * This is the bridge between a model probability and a price. Two rules:
 *   - a no-vig probability is a *market estimate*, never a truth;
 *   - CLV is a diagnostic with a wide confidence interval, never proof of edge.
 *
 * Empirical context for the CLV caution: a 2,490-match Premier League study found
 * positive-CLV selections returned +4.4% with a 95% interval of -2.6% to +11.4%
 * (not significant), while the *gap* between positive and non-positive CLV cohorts
 * was significant. Karl Whelan's analysis of moneyline quotes found only the top
 * CLV decile turned a meaningful profit. So CLV is worth showing, but it must be
 * shown with n and an interval.
 */

import { clamp, clampProbability, mean, median, standardDeviation } from './numeric.js';

export type AmericanOdds = number;

/** American odds to implied probability. Null for 0 or invalid input. */
export function americanToImplied(american: number | null | undefined): number | null {
  if (american == null || !Number.isFinite(american) || american === 0) return null;
  return american > 0 ? 100 / (american + 100) : -american / (-american + 100);
}

/** Implied probability to American odds, rounded to the nearest whole number. */
export function impliedToAmerican(probability: number): number {
  const p = clamp(clampProbability(probability), 0.001, 0.999);
  if (p >= 0.5) return -Math.round((100 * p) / (1 - p));
  return Math.round((100 * (1 - p)) / p);
}

/** American odds to decimal (total return per unit staked). */
export function americanToDecimal(american: number): number {
  if (!Number.isFinite(american) || american === 0) return NaN;
  return american > 0 ? 1 + american / 100 : 1 + 100 / -american;
}

export function decimalToAmerican(decimal: number): number {
  if (!(decimal > 1)) return NaN;
  return decimal >= 2 ? Math.round((decimal - 1) * 100) : -Math.round(100 / (decimal - 1));
}

export type DevigMethod = 'proportional' | 'additive' | 'power';

export interface DevigResult {
  method: DevigMethod;
  probabilities: number[];
  overround: number;
  vigPct: number;
  /** True when the book's prices are internally consistent (overround > 1). */
  sane: boolean;
  reason?: string;
}

function solvePowerExponent(raw: readonly number[]): number {
  let low = 1e-6;
  let high = 12;
  for (let i = 0; i < 100; i++) {
    const mid = (low + high) / 2;
    const total = raw.reduce((sum, value) => sum + value ** mid, 0);
    if (total > 1) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/**
 * Remove the vig from a complete market (2+ outcomes).
 *
 * proportional - p_i / sum(p). Preserves the book's relative pricing; the safe
 *                default and what SportsEdge already used.
 * additive     - subtract an equal share of the overround per outcome. Only
 *                sensible for near-balanced two-way markets.
 * power        - p_i^k solved so the probabilities sum to 1; corrects the
 *                favourite-longshot bias that proportional leaves in place.
 */
export function devig(americanOdds: readonly AmericanOdds[], method: DevigMethod = 'proportional'): DevigResult {
  const implied = americanOdds.map((odds) => americanToImplied(odds));
  if (implied.some((value) => value == null) || implied.length < 2) {
    return {
      method,
      probabilities: [],
      overround: NaN,
      vigPct: NaN,
      sane: false,
      reason: 'Need at least two valid prices to de-vig.',
    };
  }
  const raw = implied as number[];
  const overround = raw.reduce((sum, value) => sum + value, 0);
  const sane = overround > 1;
  const reason = sane ? undefined : `Book prices sum to ${overround.toFixed(4)} (< 1), which is an arbitrage or a data error; no-vig output withheld.`;
  if (!sane) return { method, probabilities: [], overround, vigPct: (overround - 1) * 100, sane, reason };

  let probabilities: number[];
  if (method === 'additive') {
    const share = (overround - 1) / raw.length;
    probabilities = raw.map((value) => Math.max(0, value - share));
    const total = probabilities.reduce((sum, value) => sum + value, 0);
    probabilities = probabilities.map((value) => value / total);
  } else if (method === 'power') {
    const exponent = solvePowerExponent(raw);
    const powered = raw.map((value) => value ** exponent);
    const total = powered.reduce((sum, value) => sum + value, 0);
    probabilities = powered.map((value) => value / total);
  } else {
    probabilities = raw.map((value) => value / overround);
  }

  return {
    method,
    probabilities,
    overround,
    vigPct: (overround - 1) * 100,
    sane,
  };
}

export interface BookQuote {
  book: string;
  american: AmericanOdds;
  /** Optional: books with more favourable limits should carry more weight. */
  weight?: number;
}

export interface ConsensusResult {
  available: boolean;
  /** Median of the per-book no-vig probabilities. */
  probability: number;
  books: number;
  spread: number;
  method: DevigMethod;
  perBook: Array<{ book: string; probability: number }>;
  reason?: string;
}

/**
 * Consensus fair probability for one outcome across books quoting the *same*
 * market. Median rather than mean so one stale book cannot drag the number.
 * Books are de-vigged individually against the full market, which is why the
 * caller must pass complete markets (both sides), not single prices.
 */
export function consensusProbability(markets: ReadonlyArray<{ book: string; odds: readonly AmericanOdds[] }>, method: DevigMethod = 'proportional', outcomeIndex = 0): ConsensusResult {
  const perBook: Array<{ book: string; probability: number }> = [];
  for (const market of markets) {
    const result = devig(market.odds, method);
    if (!result.sane || result.probabilities.length <= outcomeIndex) continue;
    perBook.push({ book: market.book, probability: result.probabilities[outcomeIndex] });
  }
  if (perBook.length === 0) {
    return { available: false, probability: NaN, books: 0, spread: NaN, method, perBook, reason: 'No book supplied a complete, consistent market.' };
  }
  const values = perBook.map((row) => row.probability);
  return {
    available: true,
    probability: median(values),
    books: perBook.length,
    spread: values.length > 1 ? Math.max(...values) - Math.min(...values) : 0,
    method,
    perBook,
  };
}

export interface ClvRecord {
  /** Price actually taken. */
  betAmerican: AmericanOdds;
  /** Closing price for the same side at the same or a sharp book. */
  closeAmerican: AmericanOdds;
  stake?: number;
}

export interface ClvResult {
  betProbability: number;
  closeProbability: number;
  /** Closing minus taken, in probability points. Positive is good. */
  clvProbability: number;
  /** (bet decimal / close decimal) - 1, the standard price-based CLV. */
  clvPercent: number;
  beatClose: boolean;
}

/**
 * CLV for one bet. Both definitions are returned because they answer different
 * questions: probability points say "did I get a better number than the close",
 * the percentage says "how much better was my price".
 */
export function closingLineValue(record: ClvRecord): ClvResult {
  const betProbability = americanToImplied(record.betAmerican);
  const closeProbability = americanToImplied(record.closeAmerican);
  if (betProbability == null || closeProbability == null) {
    return { betProbability: NaN, closeProbability: NaN, clvProbability: NaN, clvPercent: NaN, beatClose: false };
  }
  const betDecimal = americanToDecimal(record.betAmerican);
  const closeDecimal = americanToDecimal(record.closeAmerican);
  return {
    betProbability,
    closeProbability,
    clvProbability: closeProbability - betProbability,
    clvPercent: closeDecimal > 0 ? (betDecimal / closeDecimal - 1) * 100 : NaN,
    beatClose: betProbability < closeProbability,
  };
}

export interface ClvSummary {
  n: number;
  meanClvPercent: number;
  meanClvProbability: number;
  standardError: number;
  confidenceInterval: { low: number; high: number };
  beatCloseRate: number;
  verdict: 'insufficient-sample' | 'no-evidence-of-edge' | 'beating-the-close';
  explanation: string;
}

/**
 * Aggregate CLV with an interval and an explicit sample-size gate. 300 bets is
 * the floor used here because narrower samples cannot separate +2% from zero.
 */
export function clvSummary(records: readonly ClvRecord[], minimumSample = 300): ClvSummary {
  const rows = records.map(closingLineValue).filter((row) => Number.isFinite(row.clvPercent));
  const n = rows.length;
  if (n === 0) {
    return {
      n: 0,
      meanClvPercent: NaN,
      meanClvProbability: NaN,
      standardError: NaN,
      confidenceInterval: { low: NaN, high: NaN },
      beatCloseRate: NaN,
      verdict: 'insufficient-sample',
      explanation: 'No settled bets with both a taken price and a closing price.',
    };
  }
  const percentages = rows.map((row) => row.clvPercent);
  const mu = mean(percentages);
  const sd = standardDeviation(percentages);
  const standardError = n > 1 ? sd / Math.sqrt(n) : NaN;
  const low = mu - 1.96 * standardError;
  const high = mu + 1.96 * standardError;
  const beatCloseRate = rows.filter((row) => row.beatClose).length / n;
  if (n < minimumSample) {
    return {
      n,
      meanClvPercent: mu,
      meanClvProbability: mean(rows.map((row) => row.clvProbability)),
      standardError,
      confidenceInterval: { low, high },
      beatCloseRate,
      verdict: 'insufficient-sample',
      explanation: `${n} bets is below the ${minimumSample}-bet floor; a CLV average this small cannot distinguish skill from noise.`,
    };
  }
  return {
    n,
    meanClvPercent: mu,
    meanClvProbability: mean(rows.map((row) => row.clvProbability)),
    standardError,
    confidenceInterval: { low, high },
    beatCloseRate,
    verdict: low > 0 ? 'beating-the-close' : 'no-evidence-of-edge',
    explanation: low > 0
      ? `Average CLV ${mu.toFixed(2)}% with a 95% interval of ${low.toFixed(2)}% to ${high.toFixed(2)}% excludes zero across ${n} bets.`
      : `Average CLV ${mu.toFixed(2)}% with a 95% interval of ${low.toFixed(2)}% to ${high.toFixed(2)}% includes zero across ${n} bets, so this is not yet evidence of an edge.`,
  };
}

/**
 * Expected value per unit staked at a taken price, given a probability estimate.
 * Returned as a fraction (0.04 = +4%).
 */
export function expectedValue(probability: number, american: AmericanOdds): number {
  const p = clampProbability(probability);
  const decimal = americanToDecimal(american);
  if (!Number.isFinite(decimal)) return NaN;
  return p * decimal - 1;
}

/**
 * Break-even probability for a price, i.e. the no-vig threshold a model must
 * clear before the bet has any value at all.
 */
export function breakEvenProbability(american: AmericanOdds): number {
  const implied = americanToImplied(american);
  return implied == null ? NaN : implied;
}
