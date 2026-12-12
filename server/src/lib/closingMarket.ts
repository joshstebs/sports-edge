import type { GameOdds, OddsMarket } from '../providers/oddsAggregator.js';
import { canonicalPropMarket } from '../models/propLineIntegrity.js';

function normalizedName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function parseAmericanPrice(value: unknown): number | null {
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!/^[+-]?\d+$/.test(text)) return null;
  const odds = Number(text);
  return Number.isSafeInteger(odds) && Math.abs(odds) >= 100 ? odds : null;
}

/**
 * SportsEdge canonical market -> The Odds API market key.
 *
 * Only mappings evidenced by this repository's provider integrations are
 * listed. Unsupported internal markets deliberately return null instead of
 * sending an invented provider key and burning quota on a guaranteed error.
 */
const PROVIDER_MARKETS: Record<string, Record<string, string>> = {
  mlb: {
    hits: 'batter_hits',
    totalBases: 'batter_total_bases',
    homeRuns: 'batter_home_runs',
    rbi: 'batter_rbis',
    runs: 'batter_runs_scored',
    strikeouts: 'pitcher_strikeouts',
    outsRecorded: 'pitcher_outs',
  },
  nba: {
    points: 'player_points',
    rebounds: 'player_rebounds',
    assists: 'player_assists',
    threePointersMade: 'player_threes',
    pointsReboundsAssists: 'player_points_rebounds_assists',
  },
  nfl: {
    passingYards: 'player_pass_yds',
    passingTouchdowns: 'player_pass_tds',
    rushingYards: 'player_rush_yds',
    receivingYards: 'player_reception_yds',
    receptions: 'player_receptions',
    touchdowns: 'player_anytime_td',
  },
  nhl: {
    goals: 'player_goals',
    assists: 'player_assists',
    hockeyPoints: 'player_points',
    shotsOnGoal: 'player_shots_on_goal',
    saves: 'player_saves',
  },
};

export function closingProviderMarketKey(market: unknown, sport: unknown): string | null {
  const sportKey = String(sport ?? '').trim().toLowerCase();
  const canonical = sportKey === 'nhl' && String(market).trim().toLowerCase() === 'points'
    ? 'hockeyPoints'
    : canonicalPropMarket(market, sportKey);
  return canonical ? PROVIDER_MARKETS[sportKey]?.[canonical] ?? null : null;
}

export function canonicalClosingMarket(market: unknown, sport?: unknown): string | null {
  const sportKey = String(sport ?? '').trim().toLowerCase();
  if (sportKey === 'nhl' && String(market).trim().toLowerCase() === 'points') return 'hockeyPoints';
  return canonicalPropMarket(market, sportKey || undefined);
}

export interface TimestampWindow { from: number; through: number }

export function validTimestampWindow(window: TimestampWindow | null | undefined): window is TimestampWindow {
  return Boolean(window) &&
    Number.isFinite(window!.from) &&
    Number.isFinite(window!.through) &&
    window!.from <= window!.through;
}

export function findClosingMarket(
  game: Pick<GameOdds, 'playerProps'>,
  selection: { player: string; market: string; side: 'over' | 'under'; line: number; sport?: string },
  window: TimestampWindow,
): OddsMarket | null {
  if (!validTimestampWindow(window)) return null;
  const player = normalizedName(selection.player);
  const selectionMarket = canonicalClosingMarket(selection.market, selection.sport);
  if (!player || !selectionMarket || !Number.isFinite(selection.line)) return null;
  let match: OddsMarket | null = null;
  let matchObservedAt = Number.NEGATIVE_INFINITY;
  for (const prop of game.playerProps) {
    if (normalizedName(prop.playerName) !== player) continue;
    for (const market of prop.markets) {
      if (canonicalClosingMarket(market.market, selection.sport) !== selectionMarket ||
          market.side !== selection.side ||
          market.line !== selection.line || parseAmericanPrice(market.odds) === null) continue;
      const observedAt = Date.parse(market.lastUpdated);
      if (!Number.isFinite(observedAt) || observedAt < window.from || observedAt > window.through) continue;
      if (match === null || observedAt > matchObservedAt ||
          (observedAt === matchObservedAt && market.book.localeCompare(match.book) < 0)) {
        match = market;
        matchObservedAt = observedAt;
      }
    }
  }
  return match;
}

export interface ClosingSnapshotLike {
  closing_odds?: unknown;
  closing_odds_source?: unknown;
  closing_odds_at?: unknown;
}

/**
 * A closing price is verified only when it has a valid American price,
 * non-empty provenance, and a parseable capture timestamp. When the exact
 * event start is known, the quote must also be strictly pregame.
 */
export function verifiedClosingSnapshot(
  leg: ClosingSnapshotLike,
  eventStartMs?: number | null,
): { odds: number; source: string; capturedAt: string; capturedAtMs: number } | null {
  const odds = parseAmericanPrice(leg.closing_odds);
  const source = typeof leg.closing_odds_source === 'string' ? leg.closing_odds_source.trim() : '';
  const capturedAtMs = typeof leg.closing_odds_at === 'string' ? Date.parse(leg.closing_odds_at) : Number.NaN;
  if (odds === null || !source || !Number.isFinite(capturedAtMs)) return null;
  if (eventStartMs != null && (!Number.isFinite(eventStartMs) || capturedAtMs >= eventStartMs)) return null;
  return { odds, source, capturedAt: new Date(capturedAtMs).toISOString(), capturedAtMs };
}
