// Multi-Sportsbook Odds Provider
// Fetches live odds from The Odds API and other sources, normalizes markets, finds best lines

import { z } from 'zod';
import { fetchRundownOdds } from './rundown.js';
import { canonicalPropMarket } from '../models/propLineIntegrity.js';

export interface OddsMarket {
  market: string;        // e.g., 'player_hits', 'player_home_runs', 'player_total_bases'
  side: 'over' | 'under';
  line: number;          // e.g., 1.5
  odds: number;          // American odds e.g., -115
  book: string;          // e.g., 'pinnacle', 'draftkings', 'fanduel'
  lastUpdated: string;   // ISO timestamp
  playerName?: string;    // populated for player-prop markets
}

export interface PlayerOdds {
  playerName: string;
  sport: string;
  gameId: string;
  markets: OddsMarket[];
  bestLines: Record<string, { over: OddsMarket | null; under: OddsMarket | null }>;
}

export interface GameOdds {
  gameId: string;
  sport: string;
  homeTeam: string;
  awayTeam: string;
  startTime: string;
  moneyline: { home: number; away: number; draw?: number };
  spread: { line: number; homeOdds: number; awayOdds: number };
  total: { line: number; over: number; under: number };
  playerProps: PlayerOdds[];
  books: string[];
  lastUpdated: string;
}

export interface OddsProviderConfig {
  theOddsApiKey?: string;
  sports: string[];
  markets: string[];
  regions: string[];     // 'us', 'us2', 'uk', 'eu', 'au'
  marketsBySport?: Record<string, string[]>;
  eventWindow?: { from: number; through: number };
  bookmakers: string[];  // specific books to fetch
  /** Hard cap on provider HTTP requests for this call (events + event odds). */
  maxRequests?: number;
  /** Stop before spending when x-requests-remaining falls to this reserve. */
  quotaReserve?: number;
}

/** Normalize provider market keys to SportsEdge canonical markets. */
export function normalizeMarketName(rawMarket: string, sport: string): string {
  const sportKey = String(sport ?? '').toLowerCase();
  const canonicalSport = sportKey.includes('mlb') || sportKey.includes('baseball') ? 'mlb'
    : sportKey.includes('nba') || sportKey.includes('basketball') ? 'nba'
    : sportKey.includes('nfl') || sportKey.includes('football') ? 'nfl'
    : sportKey.includes('nhl') || sportKey.includes('hockey') ? 'nhl'
    : sportKey;
  return canonicalPropMarket(rawMarket, canonicalSport) ??
    String(rawMarket ?? '').toLowerCase().replace(/\s+/g, '_');
}

/** Convert American odds to implied probability */
export function americanToImplied(odds: number): number {
  if (odds > 0) return 100 / (odds + 100);
  return Math.abs(odds) / (Math.abs(odds) + 100);
}

/** Convert implied probability to American odds */
export function impliedToAmerican(implied: number): number {
  if (implied >= 0.5) return -Math.round((implied / (1 - implied)) * 100);
  return Math.round(((1 - implied) / implied) * 100);
}

/** Prefer the market's primary consensus line, then line-shop price.
 * Historical logic incorrectly preferred a HIGHER Over line and LOWER Under
 * line. Consensus frequency is now authoritative; alternates cannot displace it. */
export function findBestLine(markets: OddsMarket[], market: string, side: 'over' | 'under'): OddsMarket | null {
  const relevant = markets.filter(m => m.market === market && m.side === side && Number.isFinite(m.line));
  if (!relevant.length) return null;
  const counts = new Map<number, number>();
  for (const row of relevant) counts.set(row.line, (counts.get(row.line) ?? 0) + 1);
  const primaryLine = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  const primary = relevant.filter(row => row.line === primaryLine);
  return primary.reduce((best, current) => current.odds > best.odds ? current : best);
}

/** Fetch odds from The Odds API */
export async function fetchTheOddsAPI(config: OddsProviderConfig): Promise<GameOdds[]> {
  if (!config.theOddsApiKey) {
    console.warn('The Odds API key not configured');
    return [];
  }
  if (config.eventWindow && (!Number.isFinite(config.eventWindow.from) ||
      !Number.isFinite(config.eventWindow.through) || config.eventWindow.from > config.eventWindow.through)) {
    return [];
  }
  const maxRequests = config.maxRequests == null ? 25 : Math.floor(config.maxRequests);
  const quotaReserve = config.quotaReserve == null ? 50 : Math.floor(config.quotaReserve);
  if (!Number.isFinite(maxRequests) || maxRequests <= 0 ||
      !Number.isFinite(quotaReserve) || quotaReserve < 0) return [];

  const allGames: GameOdds[] = [];
  const sports = [...new Set((config.sports || ['baseball_mlb', 'americanfootball_nfl', 'basketball_nba', 'icehockey_nhl'])
    .map(sport => String(sport).trim()).filter(Boolean))];
  let requests = 0;
  let quotaExhausted = false;

  const providerFetch = async (url: string): Promise<Response | null> => {
    if (quotaExhausted || requests >= maxRequests) return null;
    requests += 1;
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const remainingHeader = response.headers.get('x-requests-remaining');
    const remaining = remainingHeader == null ? null : Number(remainingHeader);
    if (remaining != null && Number.isFinite(remaining) && remaining <= quotaReserve) quotaExhausted = true;
    if (response.status === 401 || response.status === 403 || response.status === 429) quotaExhausted = true;
    return response;
  };

  for (const sport of sports) {
    if (quotaExhausted || requests >= maxRequests) break;
    const rawMarkets = config.marketsBySport?.[sport] ?? config.markets;
    const markets = [...new Set((rawMarkets ?? []).map(market => String(market).trim()).filter(Boolean))];
    if (config.marketsBySport && !markets.length) continue;
    try {
      const eventsUrl = `https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sport)}/events?apiKey=${encodeURIComponent(config.theOddsApiKey)}`;
      const eventsRes = await providerFetch(eventsUrl);
      if (!eventsRes?.ok) continue;
      const events = await eventsRes.json();
      if (!Array.isArray(events)) continue;

      const eligibleEvents = events
        .filter(event => {
          const start = Date.parse(event?.commence_time);
          return typeof event?.id === 'string' && event.id.trim() !== '' && Number.isFinite(start) &&
            (!config.eventWindow || (start >= config.eventWindow.from && start <= config.eventWindow.through));
        })
        .sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time));

      for (const event of eligibleEvents) {
        if (quotaExhausted || requests >= maxRequests) break;
        const regions = [...new Set((config.regions || ['us']).map(region => String(region).trim()).filter(Boolean))];
        const bookmakers = [...new Set((config.bookmakers || ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'caesars'])
          .map(book => String(book).trim()).filter(Boolean))];
        const oddsUrl = `https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sport)}/events/${encodeURIComponent(event.id)}/odds?oddsFormat=american&apiKey=${encodeURIComponent(config.theOddsApiKey)}&regions=${regions.map(encodeURIComponent).join(',')}&markets=${(markets.length ? markets : ['h2h', 'spreads', 'totals']).map(encodeURIComponent).join(',')}&bookmakers=${bookmakers.map(encodeURIComponent).join(',')}`;
        const oddsRes = await providerFetch(oddsUrl);
        if (!oddsRes?.ok) continue;
        const oddsData = await oddsRes.json();
        allGames.push(transformTheOddsAPI(event, oddsData, sport));
      }
    } catch (error) {
      console.error(`Failed to fetch odds for ${sport}:`, error);
    }
  }

  return allGames;
}

/** Transform The Odds API response to our format */
function transformTheOddsAPI(event: any, oddsData: any, sportKey?: string): GameOdds {
  const bookmakers = oddsData.bookmakers || [];
  const books = bookmakers.map((b: any) => b.key);
  
  // Extract game lines
  let moneyline = { home: 0, away: 0 };
  let spread = { line: 0, homeOdds: 0, awayOdds: 0 };
  let total = { line: 0, over: 0, under: 0 };
  const playerProps: PlayerOdds[] = [];
  const allMarkets: OddsMarket[] = [];
  
  for (const book of bookmakers) {
    for (const market of book.markets ?? []) {
      const bookName = book.key;
      const lastUpdate = market.last_update ?? book.last_update;
      
      if (market.key === 'h2h') {
        for (const outcome of market.outcomes) {
          if (outcome.name === event.home_team) moneyline.home = outcome.price;
          else if (outcome.name === event.away_team) moneyline.away = outcome.price;
        }
      } else if (market.key === 'spreads') {
        for (const outcome of market.outcomes) {
          if (outcome.name === event.home_team) {
            spread.line = outcome.point;
            spread.homeOdds = outcome.price;
          } else if (outcome.name === event.away_team) {
            spread.awayOdds = outcome.price;
          }
        }
      } else if (market.key === 'totals') {
        for (const outcome of market.outcomes) {
          total.line = outcome.point;
          if (outcome.name === 'Over') total.over = outcome.price;
          else if (outcome.name === 'Under') total.under = outcome.price;
        }
      } else if (/^(player|batter|pitcher)_/.test(String(market.key ?? ''))) {
        // Player props
        const canonicalMarket = normalizeMarketName(market.key, oddsData.sport_key || event.sport_key || sportKey || '');
        for (const outcome of market.outcomes ?? []) {
          if (!['Over', 'Under'].includes(outcome.name)) continue;
          allMarkets.push({
            market: canonicalMarket,
            playerName: String(outcome.description ?? outcome.player ?? outcome.participant ?? '').trim(),
            side: outcome.name.toLowerCase().includes('over') ? 'over' : 'under',
            line: outcome.point,
            odds: outcome.price,
            book: bookName,
            lastUpdated: lastUpdate,
          });
        }
      }
    }
  }
  
  // Group player props by athlete. The Odds API exposes the athlete in
  // outcome.description on player markets; grouping by market/line used to
  // create fake "players" named after the market itself.
  const propsByPlayer = new Map<string, OddsMarket[]>();
  for (const m of allMarkets) {
    if (!m.playerName) continue;
    const key = m.playerName.toLowerCase();
    propsByPlayer.set(key, [...(propsByPlayer.get(key) ?? []), m]);
  }
  for (const markets of propsByPlayer.values()) {
    const first = markets[0];
    const marketNames = [...new Set(markets.map(row => row.market))];
    const bestLines: PlayerOdds['bestLines'] = {};
    for (const marketName of marketNames) {
      bestLines[marketName] = {
        over: findBestLine(markets, marketName, 'over'),
        under: findBestLine(markets, marketName, 'under'),
      };
    }
    playerProps.push({
      playerName: first.playerName ?? '',
      sport: oddsData.sport_key || event.sport_key || sportKey || '',
      gameId: event.id,
      markets,
      bestLines,
    });
  }
  
  return {
    gameId: event.id,
    sport: oddsData.sport_key || event.sport_key || sportKey || '',
    homeTeam: event.home_team,
    awayTeam: event.away_team,
    startTime: event.commence_time,
    moneyline,
    spread,
    total,
    playerProps,
    books,
    lastUpdated: new Date().toISOString(),
  };
}

/** Get best available line for a player prop across all books */
export function getBestPlayerPropLine(
  gameOdds: GameOdds,
  playerName: string,
  market: string,
  side: 'over' | 'under',
  line: number
): OddsMarket | null {
  for (const prop of gameOdds.playerProps) {
    // Fuzzy match player name
    if (prop.playerName.toLowerCase().includes(playerName.toLowerCase()) || 
        playerName.toLowerCase().includes(prop.playerName.toLowerCase())) {
      const exact = prop.markets.find(m => 
        m.market === market && m.side === side && m.line === line
      );
      if (exact) return exact;
      
      // Find closest line if exact not available
      return findBestLine(prop.markets, market, side);
    }
  }
  return null;
}

/** Cache for odds data */
const oddsCache = new Map<string, { data: GameOdds[]; expires: number }>();
const CACHE_TTL = 60000; // 1 minute for live odds

/** Get cached or fresh odds */
export async function getOdds(config: OddsProviderConfig): Promise<GameOdds[]> {
  const cacheKey = JSON.stringify(config);
  const cached = oddsCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    return cached.data;
  }

  const [primary, rundown] = await Promise.all([
    fetchTheOddsAPI(config).catch(() => [] as GameOdds[]),
    fetchRundownOdds(config.sports.map(s => s.toLowerCase())).catch(() => [] as GameOdds[]),
  ]);
  const data = mergeGameOdds(primary, rundown);
  // Never cache an empty board. A transient provider outage would otherwise be
  // locked in for the whole TTL and read as "no odds available" to later
  // callers; an empty result must make the next caller retry instead.
  if (data.length > 0) {
    oddsCache.set(cacheKey, { data, expires: Date.now() + CACHE_TTL });
  }
  return data;
}

/**
 * Merge a secondary game-line source into the primary one.
 *
 * Primary values win for every field it supplies; the secondary only fills gaps
 * and contributes book names, so a partial outage at either provider still
 * leaves a usable board. Keyed on the team pair because event ids are not shared
 * across providers.
 */
function mergeGameOdds(primary: GameOdds[], secondary: GameOdds[]): GameOdds[] {
  const key = (g: GameOdds) => `${g.awayTeam}|${g.homeTeam}`.toLowerCase().replace(/\s+/g, ' ').trim();
  const merged = new Map<string, GameOdds>();
  for (const game of primary) merged.set(key(game), game);
  for (const game of secondary) {
    const existing = merged.get(key(game));
    if (!existing) {
      merged.set(key(game), game);
      continue;
    }
    merged.set(key(game), {
      ...existing,
      moneyline: existing.moneyline?.home && existing.moneyline?.away ? existing.moneyline : game.moneyline,
      spread: existing.spread?.line != null ? existing.spread : game.spread,
      total: existing.total?.line != null ? existing.total : game.total,
      playerProps: existing.playerProps?.length ? existing.playerProps : game.playerProps,
      books: [...new Set([...(existing.books ?? []), ...(game.books ?? [])])],
      lastUpdated: existing.lastUpdated || game.lastUpdated,
    });
  }
  return [...merged.values()];
}

/** Enrich candidate pool with live odds */
export function enrichCandidatesWithOdds(
  candidates: any[],
  odds: GameOdds[]
): any[] {
  // Build lookup by game
  const oddsByGame = new Map<string, GameOdds>();
  for (const game of odds) {
    oddsByGame.set(game.gameId, game);
    // Also index by team names for fuzzy matching
    const key = `${game.awayTeam}_vs_${game.homeTeam}`.toLowerCase();
    oddsByGame.set(key, game);
  }
  
  return candidates.map(candidate => {
    // Try to find matching game odds
    let gameOdds = oddsByGame.get(candidate.eventId);
    if (!gameOdds) {
      const fuzzyKey = `${candidate.awayTeam}_vs_${candidate.homeTeam}`.toLowerCase();
      gameOdds = oddsByGame.get(fuzzyKey);
    }
    
    if (gameOdds) {
      const bestLine = getBestPlayerPropLine(
        gameOdds,
        candidate.playerName,
        candidate.market,
        candidate.side,
        candidate.line
      );
      
      if (bestLine) {
        const implied = americanToImplied(bestLine.odds);
        const edge = candidate.modelProbability - implied;
        return {
          ...candidate,
          odds: bestLine.odds,
          book: bestLine.book,
          impliedProbability: implied,
          estimatedEdge: edge,
          edgeTier: edge > 0.08 ? 'elite' : edge > 0.05 ? 'high' : edge > 0.02 ? 'mid' : 'none',
          lastOddsUpdate: bestLine.lastUpdated,
        };
      }
    }
    
    return candidate;
  });
}