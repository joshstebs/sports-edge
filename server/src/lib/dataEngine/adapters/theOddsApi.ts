/**
 * The Odds API adapter for the shared schema.
 *
 * This is the reference implementation: one real provider mapped to
 * `GameRecord` / `MarketQuote`, with every unmappable row reported rather than
 * dropped. It deliberately does **not** modify `providers/oddsApi.ts` (the
 * legacy in-app module, being repaired in a separate PR); it is a second,
 * standardised path that other apps can consume.
 *
 * Mapping rules, each of which has a test:
 *   - a non-array body is `invalid_payload`, never an empty slate;
 *   - an event without ids/teams/commence time is skipped *and named*;
 *   - an outcome whose name matches neither team is skipped *and named*;
 *   - a non-finite or zero price is skipped *and named*;
 *   - moneyline quotes carry `line: null`, never 0;
 *   - `capturedAt` is the provider's `last_update`; when a provider omits it the
 *     retrieval time is used and counted in `timestampFallbacks`, so the
 *     approximation is visible instead of implied.
 */

import { accumulateIntegrity, emptyIntegrity, inspectMarket, type MarketIntegrity } from '../integrity.js';
import { ProviderError } from '../errors.js';
import { canonicalLeague, canonicalMarket, normalizeName, quoteIdFor, sportOf, teamRef } from '../normalize.js';
import { ProviderHttp, type FetchLike, type LoadedData } from '../provider.js';
import { isoUtc, type GameRecord, type LeagueId, type MarketQuote, type ProviderDescriptor, type QuoteSide } from '../types.js';

export interface OddsApiOutcome {
  name: string;
  price: number;
  point?: number | null;
}

export interface OddsApiMarket {
  key: string;
  last_update?: string;
  outcomes?: OddsApiOutcome[];
}

export interface OddsApiBookmaker {
  key?: string;
  title?: string;
  last_update?: string;
  markets?: OddsApiMarket[];
}

export interface OddsApiEvent {
  id?: string;
  sport_key?: string;
  commence_time?: string;
  home_team?: string;
  away_team?: string;
  bookmakers?: OddsApiBookmaker[];
}

export interface SkippedRow {
  eventId: string | null;
  market: string | null;
  reason: string;
}

export interface MappedOddsApi {
  games: GameRecord[];
  quotes: MarketQuote[];
  /** Everything the mapping refused to invent, with the reason. */
  skipped: SkippedRow[];
  timestampFallbacks: number;
  /** Oldest provider observation in the payload — the honest freshness anchor. */
  oldestCapturedAt: string | null;
  /**
   * Whether every market in the payload was structurally usable. `ok: false`
   * means at least one market had a missing outcome or an invalid price, so the
   * payload must not be classified as usable even though it has rows.
   */
  integrity: MarketIntegrity;
}

export interface MapOptions {
  league?: LeagueId;
  providerId?: string;
  /** Used only when the provider supplies no observation timestamp. */
  retrievedAt: string;
  /** Safety cap: a payload this large is a broken response, not a slate. */
  maxQuotes?: number;
}

/** Above this, a response is treated as malformed rather than mapped. */
export const DEFAULT_MAX_QUOTES_PER_RESPONSE = 5000;

function isFinitePrice(price: unknown): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price !== 0;
}

function sideFor(outcomeName: string, marketKind: string, home: string, away: string): QuoteSide | null {
  const name = normalizeName(outcomeName);
  if (marketKind === 'total' || marketKind === 'team_total') {
    if (name === 'over') return 'over';
    if (name === 'under') return 'under';
    return null;
  }
  if (name === normalizeName(home)) return 'home';
  if (name === normalizeName(away)) return 'away';
  if (name === 'draw' || name === 'tie') return 'draw';
  return null;
}

/**
 * Map a raw The Odds API `/odds` payload into the shared schema.
 *
 * Pure and synchronous: no network, no clock. Tests call this directly.
 */
export function mapOddsApiEvents(raw: unknown, opts: MapOptions): MappedOddsApi {
  const providerId = opts.providerId ?? 'the-odds-api';
  if (!Array.isArray(raw)) {
    throw new ProviderError({
      kind: 'invalid_payload',
      message: `${providerId}: expected an array of events, received ${raw === null ? 'null' : typeof raw}`,
      providerId,
    });
  }

  const games: GameRecord[] = [];
  const quotes: MarketQuote[] = [];
  const skipped: SkippedRow[] = [];
  let timestampFallbacks = 0;
  let oldest: string | null = null;
  const integrity = emptyIntegrity();

  for (const rawEvent of raw as OddsApiEvent[]) {
    const eventId = typeof rawEvent?.id === 'string' && rawEvent.id ? rawEvent.id : null;
    const commence = typeof rawEvent?.commence_time === 'string' ? rawEvent.commence_time : null;
    const homeName = typeof rawEvent?.home_team === 'string' ? rawEvent.home_team : '';
    const awayName = typeof rawEvent?.away_team === 'string' ? rawEvent.away_team : '';

    if (!eventId || !commence || !homeName || !awayName || !Number.isFinite(Date.parse(commence))) {
      skipped.push({ eventId, market: null, reason: 'event missing id, teams or a valid commence_time' });
      continue;
    }

    const league = opts.league ?? canonicalLeague(rawEvent?.sport_key);
    const retrievedAt = opts.retrievedAt;
    const gameProvenance = {
      providerId,
      source: 'api.the-odds-api.com',
      observedAt: retrievedAt,
      retrievedAt,
    };

    games.push({
      gameId: eventId,
      league,
      sport: sportOf(league),
      startsAt: isoUtc(Date.parse(commence)),
      status: 'scheduled',
      home: teamRef(league, homeName),
      away: teamRef(league, awayName),
      provenance: gameProvenance,
    });

    for (const bookmaker of rawEvent?.bookmakers ?? []) {
      const book = bookmaker?.title ?? bookmaker?.key ?? 'unknown';
      for (const market of bookmaker?.markets ?? []) {
        if (typeof market?.key !== 'string') {
          skipped.push({ eventId, market: null, reason: 'market without a key' });
          continue;
        }
        const { market: marketKey, kind } = canonicalMarket(market.key);
        if (kind === 'unknown') {
          skipped.push({ eventId, market: market.key, reason: 'unknown market kind' });
          continue;
        }
        const outcomes = Array.isArray(market.outcomes) ? market.outcomes : [];
        // Integrity gate. A market is quoted only if *every* outcome maps to a
        // side and carries a plausible American price: a partial market (one
        // priced leg, one missing) is not tradeable, so emitting the good leg
        // would let a consumer price a two-way market off one side.
        const inspection = inspectMarket(market, {
          eventId,
          marketKey,
          isMappableOutcome: (name) => sideFor(name, kind, homeName, awayName) !== null,
        });
        accumulateIntegrity(integrity, [inspection]);
        if (!inspection.usable) {
          skipped.push({ eventId, market: marketKey, reason: inspection.reason ?? 'market failed integrity checks' });
          continue;
        }
        if (outcomes.length === 0) {
          skipped.push({ eventId, market: marketKey, reason: 'market with zero outcomes' });
          continue;
        }
        let capturedAt = market.last_update ?? bookmaker?.last_update ?? null;
        if (!capturedAt) {
          capturedAt = retrievedAt;
          timestampFallbacks += 1;
        }
        if (oldest === null || Date.parse(capturedAt) < Date.parse(oldest)) oldest = capturedAt;
        const retrievedMs = Date.parse(retrievedAt);

        for (const outcome of outcomes) {
          const side = sideFor(outcome?.name ?? '', kind, homeName, awayName);
          if (!side) {
            skipped.push({ eventId, market: marketKey, reason: `outcome "${outcome?.name ?? '?'}" matches no team/over/under` });
            continue;
          }
          if (!isFinitePrice(outcome.price)) {
            skipped.push({ eventId, market: marketKey, reason: `outcome "${outcome.name}" has no usable price` });
            continue;
          }
          const line =
            kind === 'moneyline' || kind === 'game_prop'
              ? null
              : typeof outcome.point === 'number' && Number.isFinite(outcome.point)
                ? outcome.point
                : null;
          const playerId = undefined;
          const capturedIso = isoUtc(Date.parse(capturedAt));
          quotes.push({
            quoteId: quoteIdFor({
              providerId,
              gameId: eventId,
              market: marketKey,
              side,
              book,
              line,
              capturedAt: capturedIso,
              playerId,
            }),
            gameId: eventId,
            league,
            market: marketKey,
            marketKind: kind,
            side,
            line,
            americanOdds: outcome.price,
            book,
            capturedAt: capturedIso,
            isLive: false,
            provenance: {
              providerId,
              source: 'api.the-odds-api.com',
              observedAt: capturedIso,
              retrievedAt: isoUtc(retrievedMs),
            },
          });
        }
      }
    }
  }

  const maxQuotes = opts.maxQuotes ?? DEFAULT_MAX_QUOTES_PER_RESPONSE;
  if (quotes.length > maxQuotes) {
    throw new ProviderError({
      kind: 'invalid_payload',
      message: `${providerId}: ${quotes.length} quotes exceeds the ${maxQuotes} safety limit for one response`,
      providerId,
    });
  }

  return { games, quotes, skipped, timestampFallbacks, oldestCapturedAt: oldest, integrity };
}

export const THE_ODDS_API_DESCRIPTOR: ProviderDescriptor = {
  id: 'the-odds-api',
  source: 'api.the-odds-api.com',
  capabilities: {
    events: true,
    quotes: true,
    playerProps: false,
    playerLines: false,
    liveQuotes: false,
  },
  quoteMaxAgeSeconds: 900,
  requiresCredentials: true,
};

export interface TheOddsApiAdapterOptions {
  league: LeagueId;
  apiKey?: string | null;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  sportKey?: string;
  regions?: string;
  markets?: readonly string[];
  timeoutMs?: number;
  now?: () => number;
}

const SPORT_KEY_BY_LEAGUE: Readonly<Record<string, string>> = {
  mlb: 'baseball_mlb',
  nba: 'basketball_nba',
  nfl: 'americanfootball_nfl',
  nhl: 'icehockey_nhl',
  wnba: 'basketball_wnba',
  ncaafb: 'americanfootball_ncaaf',
  ncaamb: 'basketball_ncaab',
  mls: 'soccer_usa_mls',
  epl: 'soccer_epl',
};

export function sportKeyFor(league: LeagueId): string | null {
  return SPORT_KEY_BY_LEAGUE[league] ?? null;
}

/**
 * A configured adapter whose `load()` returns mapped, schema-shaped data.
 * Missing credentials fail as `not_configured` — an expected, labelled state,
 * not an exception that turns into an empty slate upstream.
 */
export function createTheOddsApiAdapter(opts: TheOddsApiAdapterOptions): {
  descriptor: ProviderDescriptor;
  load: () => Promise<LoadedData<MappedOddsApi>>;
} {
  const now = opts.now ?? (() => Date.now());
  const http = new ProviderHttp(THE_ODDS_API_DESCRIPTOR.id, {
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs ?? 15_000,
  });

  return {
    descriptor: THE_ODDS_API_DESCRIPTOR,
    async load(): Promise<LoadedData<MappedOddsApi>> {
      const apiKey = opts.apiKey ?? null;
      if (!apiKey) {
        throw new ProviderError({
          kind: 'not_configured',
          message: 'the-odds-api: no API key configured',
          providerId: THE_ODDS_API_DESCRIPTOR.id,
        });
      }
      const sportKey = opts.sportKey ?? sportKeyFor(opts.league);
      if (!sportKey) {
        throw new ProviderError({
          kind: 'not_configured',
          message: `the-odds-api: no sport key mapping for league "${opts.league}"`,
          providerId: THE_ODDS_API_DESCRIPTOR.id,
        });
      }
      const base = (opts.baseUrl ?? 'https://api.the-odds-api.com/v4').replace(/\/+$/, '');
      const regions = opts.regions ?? 'us';
      const markets = (opts.markets ?? ['h2h', 'spreads', 'totals']).join(',');
      const url = `${base}/sports/${sportKey}/odds/?regions=${encodeURIComponent(regions)}&markets=${encodeURIComponent(
        markets,
      )}&oddsFormat=american&apiKey=${encodeURIComponent(apiKey)}`;
      const retrievedAt = isoUtc(now());
      const { body } = await http.json<unknown>(url);
      const mapped = mapOddsApiEvents(body, { league: opts.league, retrievedAt });
      if (mapped.quotes.length === 0) {
        throw new ProviderError({
          kind: 'no_data',
          message: `the-odds-api: ${mapped.games.length} event(s) but no usable quotes (${mapped.skipped.length} skipped)`,
          providerId: THE_ODDS_API_DESCRIPTOR.id,
        });
      }
      return {
        data: mapped,
        capturedAt: mapped.oldestCapturedAt,
        integrity: mapped.integrity,
        provenance: {
          providerId: THE_ODDS_API_DESCRIPTOR.id,
          source: 'api.the-odds-api.com',
          observedAt: mapped.oldestCapturedAt ?? retrievedAt,
          retrievedAt,
        },
      };
    },
  };
}
