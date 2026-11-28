/**
 * Shared Sports Data Engine — canonical schemas.
 *
 * One shape for a game, a player line and a market quote, so SportsEdge,
 * High-Five, HMbet and EdgeBoard can exchange data without each re-deriving
 * "what is a quote" and disagreeing about freshness or provenance.
 *
 * Rules encoded here (the reason this layer exists):
 *   - every row carries `provenance`; a number without a source is not data;
 *   - `line` is `null` where the market has no line (moneyline), never 0;
 *   - timestamps are ISO 8601 UTC strings, so "settled before the pick" is
 *     mechanically checkable;
 *   - nothing is defaulted or interpolated. A missing value stays `null` or the
 *     row does not exist.
 *
 * Deliberately no runtime dependencies and no Node-only APIs, so the same files
 * can run under Cloudflare Workers (`fetch`, `crypto`, timers only).
 */

export type SportId =
  | 'baseball'
  | 'basketball'
  | 'football'
  | 'ice_hockey'
  | 'soccer'
  | 'tennis'
  | 'combat'
  | 'golf'
  | 'unknown';

export type LeagueId =
  | 'mlb'
  | 'nba'
  | 'nfl'
  | 'nhl'
  | 'wnba'
  | 'ncaafb'
  | 'ncaamb'
  | 'mls'
  | 'epl'
  | 'atp'
  | 'ufc'
  | 'pga'
  | 'unknown';

export type GameStatus =
  | 'scheduled'
  | 'live'
  | 'final'
  | 'postponed'
  | 'canceled'
  | 'unknown';

/**
 * Where a row came from and when.
 *
 * `observedAt` is the provider's own notion of when the value was true (a
 * `commence_time`, a `last_update`, a capture stamp). `retrievedAt` is when this
 * process fetched it. Freshness is computed from `observedAt` where the provider
 * supplies one, because a cached copy of an old observation is still old data.
 */
export interface Provenance {
  /** Stable provider id, e.g. `the-odds-api`, `sportsgameodds`, `fixture`. */
  providerId: string;
  /** Host or document the value came from, for logs and support. */
  source: string;
  /** Provider's own timestamp for the observation (ISO 8601 UTC). */
  observedAt: string;
  /** When this process retrieved the row (ISO 8601 UTC). */
  retrievedAt: string;
  /** True when the row comes from a deterministic fixture, never a live call. */
  fixture?: boolean;
}

export interface TeamRef {
  /** Provider-independent key: `<league>:<normalized name>`. */
  teamId: string;
  name: string;
  league: LeagueId;
  abbreviation?: string;
}

export interface GameScore {
  home: number;
  away: number;
}

export interface GameRecord {
  gameId: string;
  league: LeagueId;
  sport: SportId;
  /** Scheduled start, ISO 8601 UTC. */
  startsAt: string;
  status: GameStatus;
  home: TeamRef;
  away: TeamRef;
  score?: GameScore;
  provenance: Provenance;
}

export interface PlayerRef {
  /** Provider-independent key: `<league>:<normalized name>`. */
  playerId: string;
  name: string;
  teamId?: string;
}

export interface PlayerGameLine {
  gameId: string;
  playerId: string;
  /** Market-agnostic stats: points, rebounds, strikeouts, shots, ... */
  stats: Readonly<Record<string, number | null>>;
  minutes?: number | null;
  provenance: Provenance;
}

export type MarketKind =
  | 'moneyline'
  | 'spread'
  | 'total'
  | 'team_total'
  | 'player_prop'
  | 'game_prop'
  | 'unknown';

/** Which side of the market a quote prices. */
export type QuoteSide =
  | 'home'
  | 'away'
  | 'draw'
  | 'over'
  | 'under'
  | 'yes'
  | 'no';

export interface MarketQuote {
  /** Deterministic id so the same observation dedupes across processes. */
  quoteId: string;
  gameId: string;
  league: LeagueId;
  /** Canonical market key, e.g. `moneyline`, `total`, `player_points`. */
  market: string;
  marketKind: MarketKind;
  side: QuoteSide;
  /** `null` for markets without a line (moneyline). Never a made-up 0. */
  line: number | null;
  /** American odds as the book posted them. */
  americanOdds: number;
  /** Sportsbook name as reported by the provider. */
  book: string;
  /** Set for player props and any player-scoped market. */
  playerId?: string;
  /** When the provider observed this price (ISO 8601 UTC). */
  capturedAt: string;
  /** True only when the provider marks the market in-play. */
  isLive: boolean;
  provenance: Provenance;
}

/** A request for one market on one game, used as a cache/rate-limit key. */
export interface QuoteRequest {
  league: LeagueId;
  gameId: string;
  market: string;
  marketKind: MarketKind;
  playerId?: string;
}

/** What an adapter can actually supply, so callers stop guessing. */
export interface ProviderCapabilities {
  events: boolean;
  quotes: boolean;
  playerProps: boolean;
  playerLines: boolean;
  liveQuotes: boolean;
}

export interface ProviderDescriptor {
  id: string;
  source: string;
  capabilities: ProviderCapabilities;
  /** How long a quote from this provider stays valid. */
  quoteMaxAgeSeconds: number;
  /** Whether the provider needs credentials to be usable at all. */
  requiresCredentials: boolean;
}

/** ISO 8601 UTC. Centralised so every adapter agrees on the format. */
export function isoUtc(ms: number): string {
  return new Date(ms).toISOString();
}
