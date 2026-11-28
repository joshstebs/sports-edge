// Data-feed diagnostics for the user-facing dashboard.
//
// This module answers, from live provider reads only:
//   - which games are available for each active league
//   - how many player statistics rows each league can supply
//   - which odds providers are configured, healthy, stale or failing
//   - whether any odds are missing or stale
//   - how many candidates the screener evaluated
//   - why candidates were rejected
//   - how many verified recommendations exist
//   - how many research-only candidates exist
//
// Every field is either observed or explicitly `null`/empty. A league with no
// scheduled games reports zero games — it never invents fixtures, statistics,
// sportsbook lines or recommendations.

import { discoverPlayersForEvent, discoverSlateEvents, type SlateEvent } from '../providers/slateDiscovery.js';
import { apiSportsConfigured } from '../providers/apiSports.js';
import { oddsConfigured, quotaRemaining } from '../providers/oddsApi.js';
import { rundownConfigured } from '../providers/rundown.js';
import { sgoConfigured, sgoNotice } from '../providers/sportsGameOdds.js';
import { sharpConfigured } from '../providers/sharpApi.js';
import { proplineConfigured } from '../providers/propline.js';
import { statsHawkConfigured } from '../providers/statsHawk.js';
import { llmConfig } from '../llm/chatClient.js';
import { storageStatus } from './predictionStore.js';
import { classifyObservation, providerObservations, setProviderConfigured, type ProviderHealth } from './providerTelemetry.js';
import { recentScreenRuns, type ScreenRunSummary } from './screenRunTelemetry.js';

export type League = 'mlb' | 'nhl' | 'nba' | 'nfl';
export const ACTIVE_LEAGUES: League[] = ['mlb', 'nhl', 'nba', 'nfl'];

export interface LeagueGames {
  league: League;
  date: string;
  available: boolean;
  gameCount: number;
  games: Array<{ eventId: string; date: string; away: string; home: string }>;
  error: string | null;
}

export interface LeagueStats {
  league: League;
  rosterPlayers: number;
  statsFeedAvailable: boolean;
  source: string;
  error: string | null;
}

export interface OddsProviderStatus {
  id: string;
  label: string;
  configured: boolean;
  health: ProviderHealth;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  quotaRemaining: number | null;
  coversProps: boolean;
}

export interface OddsStaleness {
  missing: boolean;
  stale: boolean;
  note: string;
  reportingProviders: string[];
}

export interface RejectionReasons {
  noGameHistory: number;
  insufficientSample: number;
  insufficientCurrentSample: number;
  modelUnavailable: number;
  belowConfidence: number;
  duplicatePlayer: number;
  injuryExcluded: number;
  negativeOrZeroEdge: number;
  missingOrStaleOdds: number;
}

export type { ScreenRunSummary };

export interface FeedDiagnostics {
  generatedAt: string;
  leagues: League[];
  games: LeagueGames[];
  playerStats: LeagueStats[];
  oddsProviders: OddsProviderStatus[];
  odds: OddsStaleness;
  lastScreenRuns: ScreenRunSummary[];
  candidates: {
    evaluated: number;
    verifiedRecommendations: number;
    researchCandidates: number;
    rejected: number;
  };
  rejectionReasons: RejectionReasons;
  providerErrors: Array<{ provider: string; at: string; error: string }>;
  quota: Array<{ provider: string; remaining: number | null; note: string | null }>;
  llm: { configured: boolean; provider: string | null; model: string | null };
  storage: { backend: string; durable: boolean };
  notes: string[];
}

// The screener already computes its funnel counters. The dashboard reports the
// most recent run per league so numbers are observed, not re-derived.

function todayToronto(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return raw.replace(/key=[^&\s]+/gi, 'key=***').replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***').slice(0, 180);
}

/** Register static configuration state so unqueried providers still appear. */
export function registerProviderConfiguration(): void {
  setProviderConfigured('The Odds API', 'odds', oddsConfigured());
  setProviderConfigured('SportsGameOdds', 'odds', sgoConfigured());
  setProviderConfigured('SharpAPI', 'odds', sharpConfigured());
  setProviderConfigured('PropLine', 'odds', proplineConfigured());
  setProviderConfigured('Rundown', 'odds', rundownConfigured());
  setProviderConfigured('API-Sports', 'stats', apiSportsConfigured());
  setProviderConfigured('StatsHawk', 'stats', statsHawkConfigured());
  // Keyless reference feeds are always available.
  setProviderConfigured('ESPN', 'reference', true);
  setProviderConfigured('MLB Stats API', 'reference', true);
}

const ODDS_PROVIDER_META: Record<string, { label: string; coversProps: boolean }> = {
  'The Odds API': { label: 'The Odds API', coversProps: true },
  SportsGameOdds: { label: 'SportsGameOdds', coversProps: true },
  SharpAPI: { label: 'SharpAPI', coversProps: true },
  PropLine: { label: 'PropLine', coversProps: true },
  Rundown: { label: 'Rundown', coversProps: false },
  'Consensus slate prices': { label: 'Slate price chain (SGO → PropLine → SharpAPI)', coversProps: true },
};

function oddsQuotaFor(provider: string): number | null {
  return provider === 'The Odds API' ? quotaRemaining() : null;
}

async function leagueGames(league: League, date: string): Promise<{ summary: LeagueGames; events: SlateEvent[] }> {
  try {
    const events: SlateEvent[] = await discoverSlateEvents(league, date);
    const usable = events.filter((event) => {
      const status = String(event.status ?? '').toLowerCase();
      return !['final', 'completed', 'postponed', 'canceled', 'cancelled'].some((token) => status.includes(token));
    });
    return {
      summary: {
        league, date, available: true, gameCount: usable.length,
        games: usable.map((event) => ({
          eventId: String(event.eventId), date: event.date, away: event.away.name, home: event.home.name,
        })),
        error: null,
      },
      events: usable,
    };
  } catch (error) {
    return { summary: { league, date, available: false, gameCount: 0, games: [], error: safeError(error) }, events: [] };
  }
}

async function leagueStats(league: League, event: SlateEvent | null): Promise<LeagueStats> {
  // Player-statistics availability is proven by reading a real roster for the
  // first scheduled game. No first game means no fixtures to observe.
  const source = league === 'mlb' ? 'statsapi.mlb.com' : 'site.web.api.espn.com';
  if (!event) {
    return { league, rosterPlayers: 0, statsFeedAvailable: false, source, error: null };
  }
  try {
    const players = await discoverPlayersForEvent(event);
    return { league, rosterPlayers: players.length, statsFeedAvailable: players.length > 0, source, error: null };
  } catch (error) {
    return { league, rosterPlayers: 0, statsFeedAvailable: false, source, error: safeError(error) };
  }
}

function sumGates(runs: ScreenRunSummary[]): RejectionReasons {
  const total: RejectionReasons = {
    noGameHistory: 0, insufficientSample: 0, insufficientCurrentSample: 0,
    modelUnavailable: 0, belowConfidence: 0, duplicatePlayer: 0, injuryExcluded: 0,
    negativeOrZeroEdge: 0, missingOrStaleOdds: 0,
  };
  for (const run of runs) {
    for (const key of Object.keys(total) as Array<keyof RejectionReasons>) {
      total[key] += Number(run.gates?.[key] ?? 0) || 0;
    }
  }
  return total;
}

export async function buildFeedDiagnostics(date = todayToronto()): Promise<FeedDiagnostics> {
  registerProviderConfiguration();
  const notes: string[] = [];

  const perLeague = await Promise.all(ACTIVE_LEAGUES.map((league) => leagueGames(league, date)));
  const games = perLeague.map((row) => row.summary);
  const playerStats = await Promise.all(
    perLeague.map((row) => leagueStats(row.summary.league, row.events[0] ?? null)),
  );

  const observed = providerObservations();
  const oddsProviders: OddsProviderStatus[] = observed
    .filter((row) => row.kind === 'odds')
    .map((row) => ({
      id: row.provider,
      label: ODDS_PROVIDER_META[row.provider]?.label ?? row.provider,
      configured: row.configured,
      health: classifyObservation(row),
      lastSuccessAt: row.lastSuccessAt,
      lastFailureAt: row.lastFailureAt,
      lastError: row.lastError,
      quotaRemaining: oddsQuotaFor(row.provider),
      coversProps: ODDS_PROVIDER_META[row.provider]?.coversProps ?? false,
    }));

  const reportingProviders = oddsProviders
    .filter((provider) => provider.health === 'ready' || provider.health === 'degraded')
    .map((provider) => provider.label);
  const configuredOdds = oddsProviders.filter((provider) => provider.configured);
  const staleCutoff = Date.now() - 15 * 60 * 1000;
  const staleReporting = oddsProviders.filter((provider) =>
    provider.lastSuccessAt != null && Date.parse(provider.lastSuccessAt) < staleCutoff);

  const missing = !reportingProviders.length;
  const stale = !missing && staleReporting.length > 0;
  const odds: OddsStaleness = {
    missing,
    stale,
    note: missing
      ? (configuredOdds.length
        ? 'Configured odds providers have not returned prices in this process. Lines are unavailable until a provider responds.'
        : 'No odds provider is configured. Only research candidates (no prices) can be produced.')
      : stale
        ? 'At least one odds provider last returned prices more than 15 minutes ago; treat unrefreshed lines as stale.'
        : 'At least one odds provider returned prices within the freshness window.',
    reportingProviders,
  };

  const lastScreenRuns = recentScreenRuns();
  const rejectionReasons = sumGates(lastScreenRuns);
  if (missing) {
    // With no prices, every scheduled game lacks a bettable line.
    rejectionReasons.missingOrStaleOdds += games.reduce((sum, game) => sum + game.gameCount, 0);
  }
  const candidates = lastScreenRuns.reduce((acc, run) => ({
    evaluated: acc.evaluated + run.modelEvaluations,
    verifiedRecommendations: acc.verifiedRecommendations + run.verifiedCandidates,
    researchCandidates: acc.researchCandidates + run.researchCandidates,
    rejected: acc.rejected + Math.max(0, run.modelEvaluations - run.qualifiedCandidates),
  }), { evaluated: 0, verifiedRecommendations: 0, researchCandidates: 0, rejected: 0 });

  const providerErrors = observed
    .filter((row) => row.lastError)
    .map((row) => ({ provider: row.provider, at: String(row.lastFailureAt ?? ''), error: String(row.lastError) }));

  const quota = observed
    .map((row) => ({ provider: row.provider, remaining: row.quota?.remaining ?? oddsQuotaFor(row.provider), note: row.quota?.note ?? null }))
    .filter((row) => row.remaining != null || row.note);

  if (sgoNotice()) notes.push(`SportsGameOdds notice: ${sgoNotice()}`);
  if (!games.some((game) => game.gameCount > 0)) {
    notes.push(`No scheduled games were found for ${date} across MLB, NHL, NBA and NFL. No fixtures were invented.`);
  }
  if (missing) notes.push(odds.note);

  const cfg = llmConfig();
  const storage = storageStatus();

  return {
    generatedAt: new Date().toISOString(),
    leagues: [...ACTIVE_LEAGUES],
    games,
    playerStats,
    oddsProviders,
    odds,
    lastScreenRuns,
    candidates,
    rejectionReasons,
    providerErrors,
    quota,
    llm: { configured: cfg.configured, provider: cfg.configured ? cfg.provider : null, model: cfg.configured ? cfg.model : null },
    storage: { backend: storage.backend, durable: storage.durable },
    notes,
  };
}
