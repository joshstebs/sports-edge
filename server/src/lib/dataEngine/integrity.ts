/**
 * Market integrity: "has rows" is not the same as "has usable rows".
 *
 * A provider response can be non-empty and still be unusable: a market with no
 * `outcomes` array, a two-way market where one leg carries no price, a price of
 * `0` or `NaN`, or an outcome name that matches neither team. The earlier
 * mapping dropped those legs and kept going, which produced a payload that
 * *looked* complete — a moneyline with only a home price, or a total with a
 * `null` leg removed — and that payload was then handed to callers as `valid`.
 *
 * This module makes the rule explicit and total:
 *
 *   - a market is usable only when every one of its outcomes maps to a side and
 *     carries a plausible American price;
 *   - one bad leg makes the whole market unusable, because a partial market is
 *     not tradeable and must not be quoted as if it were;
 *   - the response stays inspectable (good markets are still returned) but
 *     `integrity.ok === false`, and `isUsable()` is false for it.
 *
 * Prices are validated as American odds: finite, non-zero, and at least 100 in
 * magnitude. A price of `5` or `-1.5` is a decimal/units mix-up, not a line.
 */

export type IntegrityIssueCode =
  | 'outcomes_missing'
  | 'outcomes_empty'
  | 'price_missing'
  | 'price_invalid'
  | 'outcome_unmappable';

export interface IntegrityIssue {
  eventId: string | null;
  market: string | null;
  code: IntegrityIssueCode;
  detail: string;
}

export interface MarketIntegrity {
  /** False when any market in the response failed inspection. */
  ok: boolean;
  marketsChecked: number;
  marketsUnusable: number;
  issues: IntegrityIssue[];
  /** Issues beyond the cap, counted rather than silently dropped. */
  issuesTruncated: number;
}

/** Issues kept per response; the rest are counted in `issuesTruncated`. */
export const MAX_INTEGRITY_ISSUES = 50;

/** Minimum magnitude of a plausible American price. */
export const MIN_ABS_AMERICAN_PRICE = 100;

export function emptyIntegrity(): MarketIntegrity {
  return { ok: true, marketsChecked: 0, marketsUnusable: 0, issues: [], issuesTruncated: 0 };
}

export interface MarketInspection {
  usable: boolean;
  issues: IntegrityIssue[];
  /** Human-readable reason for `skipped`, or null when usable. */
  reason: string | null;
}

export interface MarketInspectionContext {
  eventId: string | null;
  marketKey: string | null;
  /** Whether an outcome name maps to a real side of this market. */
  isMappableOutcome: (name: string) => boolean;
}

/**
 * Inspect one raw market. Pure: no clock, no network, no mutation.
 *
 * Returns every problem found, not just the first, so a client can see the whole
 * defect instead of fixing them one deploy at a time.
 */
export function inspectMarket(rawMarket: unknown, ctx: MarketInspectionContext): MarketInspection {
  const issues: IntegrityIssue[] = [];
  const push = (code: IntegrityIssueCode, detail: string): void => {
    issues.push({ eventId: ctx.eventId, market: ctx.marketKey, code, detail });
  };

  const market = rawMarket as { outcomes?: unknown } | null | undefined;
  const outcomes = market?.outcomes;
  if (!Array.isArray(outcomes)) {
    push('outcomes_missing', 'market has no outcomes array');
    return { usable: false, issues, reason: 'market with no outcomes array' };
  }
  if (outcomes.length === 0) {
    push('outcomes_empty', 'market has an empty outcomes array');
    return { usable: false, issues, reason: 'market with zero outcomes' };
  }

  for (const raw of outcomes) {
    const outcome = raw as { name?: unknown; price?: unknown } | null | undefined;
    const name = typeof outcome?.name === 'string' ? outcome.name : '';
    if (!name) {
      push('outcome_unmappable', 'outcome has no name');
    } else if (!ctx.isMappableOutcome(name)) {
      push('outcome_unmappable', `outcome "${name}" matches no team/over/under`);
    }

    const price = outcome?.price;
    if (price === null || price === undefined || price === '') {
      push('price_missing', `outcome "${name || '?'}" has no price`);
    } else if (typeof price !== 'number' || !Number.isFinite(price)) {
      push('price_invalid', `outcome "${name || '?'}" price is not a finite number (${String(price)})`);
    } else if (price === 0 || Math.abs(price) < MIN_ABS_AMERICAN_PRICE) {
      push(
        'price_invalid',
        `outcome "${name || '?'}" price ${price} is not a plausible American price (|price| must be >= ${MIN_ABS_AMERICAN_PRICE})`,
      );
    }
  }

  const first = issues[0];
  return { usable: issues.length === 0, issues, reason: first ? `${first.code}: ${first.detail}` : null };
}

/** Fold market inspections into one response-level verdict. */
export function accumulateIntegrity(target: MarketIntegrity, inspections: MarketInspection[]): MarketIntegrity {
  for (const inspection of inspections) {
    target.marketsChecked += 1;
    if (inspection.usable) continue;
    target.marketsUnusable += 1;
    for (const issue of inspection.issues) {
      if (target.issues.length >= MAX_INTEGRITY_ISSUES) {
        target.issuesTruncated += 1;
      } else {
        target.issues.push(issue);
      }
    }
  }
  target.ok = target.marketsUnusable === 0;
  return target;
}
