/**
 * Optional, disabled-by-default integration path.
 *
 * The engine can be exercised against a real league *without* replacing or
 * touching the production provider chain: the shadow reader runs one engine read
 * and returns the envelope, and nothing in the picks pipeline consumes it. With
 * the flag off (the default) it makes no provider call at all.
 *
 * Enable per environment with `DATA_ENGINE_SHADOW=true`. Even enabled, it is
 * read-only and spends budget only when a request asks for a league — which is
 * what the quota guard is for.
 */

import type { DataEngine } from './index.js';
import { THE_ODDS_API_DESCRIPTOR } from './adapters/theOddsApi.js';
import type { MappedOddsApi } from './adapters/theOddsApi.js';
import { canonicalLeague } from './normalize.js';
import type { DataEnvelope } from './state.js';
import type { LeagueId } from './types.js';

export const SHADOW_FLAG = 'DATA_ENGINE_SHADOW';

/** Leagues a shadow read can serve; anything else is rejected, not guessed. */
export const SHADOW_LEAGUES: readonly LeagueId[] = ['mlb', 'nba', 'nfl', 'nhl'];

/** Parsed strictly: only the literal string `true` enables the path. */
export function shadowEnabledFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return (env[SHADOW_FLAG] ?? '').trim().toLowerCase() === 'true';
}

export interface ShadowReaderOptions {
  enabled: boolean;
  engine: DataEngine;
  /** Provider id per league; defaults to the reference adapter's convention. */
  providerIdFor?: (league: LeagueId) => string;
}

export interface ShadowResult {
  enabled: true;
  league: LeagueId;
  providerId: string;
  envelope: DataEnvelope<MappedOddsApi>;
}

export interface ShadowReader {
  readonly enabled: boolean;
  /** `null` means the path is disabled and no provider was contacted. */
  read(leagueInput: string): Promise<ShadowResult | null>;
  describe(): { enabled: boolean; flag: string; leagues: readonly LeagueId[]; hint: string };
}

const defaultProviderIdFor = (league: LeagueId): string => `${THE_ODDS_API_DESCRIPTOR.id}:${league}`;

export function createShadowReader(opts: ShadowReaderOptions): ShadowReader {
  const providerIdFor = opts.providerIdFor ?? defaultProviderIdFor;

  return {
    enabled: opts.enabled,
    describe() {
      return {
        enabled: opts.enabled,
        flag: SHADOW_FLAG,
        leagues: SHADOW_LEAGUES,
        hint: opts.enabled
          ? 'Shadow reads are enabled for this environment; results are diagnostic and are not used by the picks pipeline.'
          : `Shadow reads are disabled. Set ${SHADOW_FLAG}=true to exercise the engine without touching the production provider chain.`,
      };
    },
    async read(leagueInput: string): Promise<ShadowResult | null> {
      if (!opts.enabled) return null;

      const league = canonicalLeague(leagueInput);
      if (league === 'unknown' || !SHADOW_LEAGUES.includes(league)) {
        throw new RangeError(`shadow reads support ${SHADOW_LEAGUES.join(', ')}; received "${leagueInput}"`);
      }

      const providerId = providerIdFor(league);
      if (!opts.engine.provider(providerId)) {
        throw new Error(`shadow provider "${providerId}" is not registered`);
      }

      // The engine owns the loader registered with the provider, so the shadow
      // path cannot bypass the cache, circuit or spend guards.
      const envelope = await opts.engine.read<MappedOddsApi>(providerId, {
        key: `shadow:${league}`,
        retry: { attempts: 1 },
      });
      return { enabled: true, league, providerId, envelope };
    },
  };
}
