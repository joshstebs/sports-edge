/**
 * Canonicalisation: league, team, player, market and stable ids.
 *
 * Providers disagree about names ("LA Lakers" vs "Los Angeles Lakers"), league
 * codes ("nba" vs "basketball_nba") and market keys ("h2h" vs "moneyline" vs
 * "player_points"). Every conversion lives here so a quote from two providers
 * can be compared, cached under one key, and de-duplicated.
 *
 * Nothing here guesses a team from partial data; unknown input stays `unknown`
 * rather than being mapped to the nearest plausible match.
 */

import type { LeagueId, MarketKind, MarketQuote, QuoteRequest, SportId, TeamRef, PlayerRef } from './types.js';

export const LEAGUE_SPORT: Readonly<Record<LeagueId, SportId>> = {
  mlb: 'baseball',
  nba: 'basketball',
  nfl: 'football',
  nhl: 'ice_hockey',
  wnba: 'basketball',
  ncaafb: 'football',
  ncaamb: 'basketball',
  mls: 'soccer',
  epl: 'soccer',
  atp: 'tennis',
  ufc: 'combat',
  pga: 'golf',
  unknown: 'unknown',
};

const LEAGUE_ALIASES: Readonly<Record<string, LeagueId>> = {
  mlb: 'mlb',
  baseball: 'mlb',
  baseball_mlb: 'mlb',
  nba: 'nba',
  basketball: 'nba',
  basketball_nba: 'nba',
  nfl: 'nfl',
  football: 'nfl',
  americanfootball_nfl: 'nfl',
  nhl: 'nhl',
  hockey: 'nhl',
  icehockey: 'nhl',
  icehockey_nhl: 'nhl',
  wnba: 'wnba',
  basketball_wnba: 'wnba',
  ncaafb: 'ncaafb',
  ncaamb: 'ncaamb',
  mls: 'mls',
  soccer: 'mls',
  epl: 'epl',
  atp: 'atp',
  tennis: 'atp',
  ufc: 'ufc',
  mma: 'ufc',
  pga: 'pga',
  golf: 'pga',
};

export function canonicalLeague(raw: string | null | undefined): LeagueId {
  if (!raw) return 'unknown';
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
  for (const [alias, league] of Object.entries(LEAGUE_ALIASES)) {
    if (alias.replace(/[^a-z0-9]+/g, '') === key) return league;
  }
  return 'unknown';
}

export function sportOf(league: LeagueId): SportId {
  return LEAGUE_SPORT[league] ?? 'unknown';
}

/**
 * lowercase, non-alphanumerics to spaces, collapse, trim. Hyphens become spaces
 * so "Gilgeous-Alexander" and "Gilgeous Alexander" agree.
 */
export function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 32-bit FNV-1a. Small, dependency-free, and stable across runtimes. */
export function stableHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function stableId(...parts: Array<string | number | null | undefined>): string {
  return stableHash(parts.map((p) => (p === null || p === undefined ? '' : String(p))).join('|'));
}

export function teamRef(league: LeagueId, name: string, abbreviation?: string): TeamRef {
  const normalized = normalizeName(name);
  return {
    teamId: `${league}:${normalized}`,
    name,
    league,
    ...(abbreviation ? { abbreviation } : {}),
  };
}

export function playerRef(league: LeagueId, name: string, teamId?: string): PlayerRef {
  return {
    playerId: `${league}:${normalizeName(name)}`,
    name,
    ...(teamId ? { teamId } : {}),
  };
}

const MARKET_ALIASES: Readonly<Record<string, { market: string; kind: MarketKind }>> = {
  h2h: { market: 'moneyline', kind: 'moneyline' },
  moneyline: { market: 'moneyline', kind: 'moneyline' },
  ml: { market: 'moneyline', kind: 'moneyline' },
  spreads: { market: 'spread', kind: 'spread' },
  spread: { market: 'spread', kind: 'spread' },
  pointspread: { market: 'spread', kind: 'spread' },
  totals: { market: 'total', kind: 'total' },
  total: { market: 'total', kind: 'total' },
  overunder: { market: 'total', kind: 'total' },
  team_totals: { market: 'team_total', kind: 'team_total' },
  teamtotal: { market: 'team_total', kind: 'team_total' },
};

/**
 * Market keys are kept as the provider's own key once canonicalised, because a
 * made-up name for `player_points` vs `player_pts` would be a fiction. Only the
 * core game markets are renamed, since those are the ones every provider shares.
 */
export function canonicalMarket(raw: string): { market: string; kind: MarketKind } {
  const key = raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const alias = MARKET_ALIASES[key];
  if (alias) return alias;
  if (/^(player|batter|pitcher|passer|rusher|receiver|goalie|kicker)_/.test(key)) {
    return { market: key, kind: 'player_prop' };
  }
  return { market: key, kind: 'game_prop' };
}

/** Cache and quota key for one market request. */
export function quoteRequestKey(req: QuoteRequest): string {
  return ['quote', req.league, req.gameId, req.market, req.playerId ?? '-'].join(':');
}

/** Deterministic id for a quote observation, so duplicates collapse. */
export function quoteIdFor(input: {
  providerId: string;
  gameId: string;
  market: string;
  side: string;
  book: string;
  line: number | null;
  capturedAt: string;
  playerId?: string;
}): string {
  return stableId(
    input.providerId,
    input.gameId,
    input.market,
    input.playerId ?? '-',
    input.side,
    input.book,
    input.line,
    input.capturedAt,
  );
}

/** Group quotes into price pairs so de-vig has both sides of one market. */
export function groupQuotesByMarket(quotes: readonly MarketQuote[]): Map<string, MarketQuote[]> {
  const groups = new Map<string, MarketQuote[]>();
  for (const quote of quotes) {
    const key = [quote.gameId, quote.market, quote.playerId ?? '-', quote.line ?? '-', quote.book].join('|');
    const bucket = groups.get(key);
    if (bucket) bucket.push(quote);
    else groups.set(key, [quote]);
  }
  return groups;
}
