/**
 * Bridge from provider data to the existing analytics toolkit.
 *
 * Nothing statistical is reimplemented here. De-vigging, consensus, CLV,
 * correlation and intervals all come from `lib/analytics/*`, so a number shown
 * by High-Five, HMbet or EdgeBoard is computed by the same code as SportsEdge's.
 * This module's only job is to turn canonical quotes into those functions'
 * inputs and to keep the honesty rules attached to the output.
 */

import {
  americanToImplied,
  closingLineValue,
  consensusProbability,
  devig,
  expectedValue,
  type AmericanOdds,
  type ClvResult,
  type ConsensusResult,
  type DevigMethod,
} from '../analytics/market.js';
import {
  parlayCorrelationReport,
  type ParlayCorrelationReport,
  type ParlayLeg,
} from '../analytics/correlation.js';
import { clopperPearsonInterval, type Interval } from '../analytics/intervals.js';
import type { MarketQuote, QuoteSide } from './types.js';

/** Fixed side order so outcome indexes line up between books. */
const SIDE_ORDER: Readonly<Record<QuoteSide, number>> = {
  home: 0,
  away: 1,
  draw: 2,
  over: 0,
  under: 1,
  yes: 0,
  no: 1,
};

function sortQuotes(quotes: readonly MarketQuote[]): MarketQuote[] {
  return [...quotes].sort((a, b) => (SIDE_ORDER[a.side] ?? 9) - (SIDE_ORDER[b.side] ?? 9));
}

export interface PricedOutcome {
  side: QuoteSide;
  americanOdds: AmericanOdds;
  fairProbability: number;
}

export interface PricedMarket {
  book: string;
  gameId: string;
  market: string;
  line: number | null;
  playerId?: string;
  outcomes: PricedOutcome[];
  vigPct: number;
  overround: number;
  method: DevigMethod;
  sane: boolean;
  reason?: string;
  capturedAt: string;
  source: string;
}

/**
 * De-vig each book's complete market separately.
 *
 * Incomplete markets (one side only) are skipped rather than de-vigged against
 * an invented complement, and books whose prices sum to < 1 are reported
 * `sane: false` with no fair probabilities, because that is an arbitrage or a
 * data error, not a vig to remove.
 */
export function devigByBook(quotes: readonly MarketQuote[], method: DevigMethod = 'proportional'): PricedMarket[] {
  const groups = new Map<string, MarketQuote[]>();
  for (const quote of quotes) {
    const key = [quote.gameId, quote.market, quote.playerId ?? '-', quote.line ?? '-', quote.book].join('|');
    const bucket = groups.get(key);
    if (bucket) bucket.push(quote);
    else groups.set(key, [quote]);
  }

  const priced: PricedMarket[] = [];
  for (const bucket of groups.values()) {
    const sorted = sortQuotes(bucket);
    if (sorted.length < 2) continue;
    const result = devig(
      sorted.map((quote) => quote.americanOdds),
      method,
    );
    const first = sorted[0];
    priced.push({
      book: first.book,
      gameId: first.gameId,
      market: first.market,
      line: first.line,
      ...(first.playerId ? { playerId: first.playerId } : {}),
      outcomes: result.sane
        ? sorted.map((quote, index) => ({
            side: quote.side,
            americanOdds: quote.americanOdds,
            fairProbability: result.probabilities[index],
          }))
        : sorted.map((quote) => ({ side: quote.side, americanOdds: quote.americanOdds, fairProbability: NaN })),
      vigPct: result.vigPct,
      overround: result.overround,
      method: result.method,
      sane: result.sane,
      ...(result.reason ? { reason: result.reason } : {}),
      capturedAt: first.capturedAt,
      source: first.provenance.source,
    });
  }
  return priced;
}

/**
 * Median no-vig probability for one side across books quoting the same market.
 * Requires complete markets per book, which is why it goes through `devigByBook`.
 */
export function consensusForSide(
  priced: readonly PricedMarket[],
  side: QuoteSide,
  method: DevigMethod = 'proportional',
): ConsensusResult {
  const markets: Array<{ book: string; odds: readonly AmericanOdds[] }> = [];
  let outcomeIndex = -1;
  for (const market of priced) {
    if (!market.sane) continue;
    const index = market.outcomes.findIndex((outcome) => outcome.side === side);
    if (index < 0) continue;
    if (outcomeIndex < 0) outcomeIndex = index;
    markets.push({ book: market.book, odds: market.outcomes.map((outcome) => outcome.americanOdds) });
  }
  if (outcomeIndex < 0) {
    return { available: false, probability: NaN, books: 0, spread: NaN, method, perBook: [], reason: `No complete market prices side "${side}".` };
  }
  return consensusProbability(markets, method, outcomeIndex);
}

/** CLV for one taken price against the closing price of the same side. */
export function clvBetween(bet: MarketQuote, close: MarketQuote): ClvResult & { sideMatches: boolean; source: { bet: string; close: string } } {
  const sideMatches = bet.side === close.side && bet.market === close.market && bet.line === close.line;
  return {
    ...closingLineValue({ betAmerican: bet.americanOdds, closeAmerican: close.americanOdds }),
    sideMatches,
    source: { bet: bet.book, close: close.book },
  };
}

/** Expected value of a price at a given probability, in units of stake. */
export function evAt(probability: number, quote: MarketQuote): number {
  return expectedValue(probability, quote.americanOdds);
}

export function impliedOf(quote: MarketQuote): number | null {
  return americanToImplied(quote.americanOdds);
}

/**
 * Interval for a displayed hit rate. Always returned with its sample size so a
 * caller cannot render "9/14" as a bare 64%.
 */
export function hitRateInterval(successes: number, n: number, confidence = 0.95): Interval & { sampleSize: number; point: number } {
  const interval = clopperPearsonInterval(successes, n, confidence);
  return { ...interval, sampleSize: n, point: n > 0 ? successes / n : NaN };
}

export interface LegsFromQuotes {
  legs: ParlayLeg[];
  /** Quotes that cannot be expressed as a parlay leg, with the reason. */
  skipped: Array<{ quoteId: string; reason: string }>;
}

/**
 * Convert total/prop quotes into parlay legs.
 *
 * Moneyline and spread quotes are skipped: `ParlayLeg.side` is `over | under`,
 * and pretending a home/away price is an over/under would corrupt the opposing-
 * side detection this is meant to feed. Build those legs at the call site with
 * an explicit mapping if the domain needs it.
 */
export function legsFromQuotes(
  quotes: readonly MarketQuote[],
  probabilities: ReadonlyMap<string, number>,
  sport: string,
): LegsFromQuotes {
  const legs: ParlayLeg[] = [];
  const skipped: Array<{ quoteId: string; reason: string }> = [];
  for (const quote of quotes) {
    if (quote.side !== 'over' && quote.side !== 'under') {
      skipped.push({ quoteId: quote.quoteId, reason: `side "${quote.side}" is not over/under` });
      continue;
    }
    const probability = probabilities.get(quote.quoteId);
    if (probability === undefined || !Number.isFinite(probability)) {
      skipped.push({ quoteId: quote.quoteId, reason: 'no probability supplied for this quote' });
      continue;
    }
    legs.push({
      id: quote.quoteId,
      eventId: quote.gameId,
      sport,
      market: quote.market,
      side: quote.side,
      probability,
      ...(quote.playerId ? { playerId: quote.playerId } : {}),
    });
  }
  return { legs, skipped };
}

export function correlationReport(legs: readonly ParlayLeg[]): ParlayCorrelationReport {
  return parlayCorrelationReport(legs);
}
