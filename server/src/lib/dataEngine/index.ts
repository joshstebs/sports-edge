/**
 * Shared Sports Data Engine — assembly point.
 *
 * `createDataEngine` wires the pieces (cache, health, quotas, rate limits) once
 * and hands out one `ProviderClient` per provider. Consumers use the clients;
 * they never touch the guards directly, which is what keeps the valid/stale/
 * unavailable contract consistent across apps.
 *
 * Both SportsEdge (Express/Vercel) and a Cloudflare Worker can construct this:
 * pass `fetchImpl` and a KV-backed `CacheStore`, and the same code runs.
 */

import { MemoryCacheStore, TtlCache, systemClock, type CacheStore, type CacheClock } from './cache.js';
import { HealthRegistry, type ProviderHealthSnapshot } from './health.js';
import {
  QuotaGuard,
  TokenBucket,
  type QuotaGuardSnapshot,
  type QuotaLimits,
  type QuotaStore,
  type QuotaUsage,
} from './rateLimit.js';
import { resolveQuotaAccount } from './quotaAccount.js';
import { resolveQuotaStore } from './quotaHttp.js';
import { EmptyResponseBreaker } from './emptyBreaker.js';
import {
  ProviderClient,
  type FetchLike,
  type LoadedData,
  type ProviderClientDeps,
  type ProviderReadOptions,
} from './provider.js';
import type { DataEnvelope } from './state.js';
import type { LeagueId, ProviderDescriptor } from './types.js';
import { createTheOddsApiAdapter, THE_ODDS_API_DESCRIPTOR } from './adapters/theOddsApi.js';
import { FIXTURE_PROVIDER, theOddsApiFixture } from './adapters/fixtures.js';
import { mapOddsApiEvents, type MappedOddsApi } from './adapters/theOddsApi.js';

export * from './types.js';
export * from './errors.js';
export * from './state.js';
export * from './cache.js';
export * from './rateLimit.js';
export * from './health.js';
export * from './normalize.js';
export * from './provider.js';
export * from './analyticsBridge.js';
export * from './adapters/theOddsApi.js';
export * from './adapters/fixtures.js';
export * from './shadow.js';
export * from './quotaAccount.js';
export * from './integrity.js';
export * from './emptyBreaker.js';

/** A provider ready to be registered, with its own guard configuration. */
export interface EngineProvider {
  descriptor: ProviderDescriptor;
  load: () => Promise<LoadedData<MappedOddsApi>>;
  quota?: QuotaLimits;
  /** Durable/atomic quota backend; defaults to an in-process store (dev only). */
  quotaStore?: QuotaStore;
  /**
   * Share `quota` with every other league and app drawing on the same provider
   * account. The budget becomes one counter for the account, not one per
   * provider id: four leagues at 200/day is 800 requests against a 500-request
   * key, which is how a shared subscription drains silently.
   */
  quotaAccount?: { accountId: string };
  /** Lease label for spend attribution; defaults to the provider id. */
  lease?: string;
  requestRate?: { capacity: number; refillPerSecond: number };
}

export interface DataEngineOptions {
  providers: readonly EngineProvider[];
  now?: () => number;
  cacheStore?: CacheStore;
  /** Override the whole cache (tests share one across engines). */
  cache?: TtlCache;
  openAfterFailures?: number;
  cooldownMs?: number;
  /** Consecutive empty answers tolerated per query before it is paused. Default 3. */
  emptyResponseThreshold?: number;
  /** How long a paused query stays paused. Default 60 s. */
  emptyResponseCooldownMs?: number;
}

export interface EngineHealthReport {
  generatedAt: string;
  providers: Array<
    ProviderHealthSnapshot & {
      configured: boolean;
      capabilities: ProviderDescriptor['capabilities'];
      quoteMaxAgeSeconds: number;
      quota: (QuotaGuardSnapshot & { usage: QuotaUsage }) | null;
      limiter: { tokens: number; capacity: number; refillPerSecond: number } | null;
    }
  >;
  cache: { entries: number | null; inFlight: number };
}

export interface DataEngine {
  cache: TtlCache;
  health: HealthRegistry;
  provider(providerId: string): ProviderClient | undefined;
  providerIds(): string[];
  /**
   * Read through a registered provider, using the loader it was registered with.
   * Callers never supply a loader here, so cache, guards and health cannot be
   * bypassed by passing a different one.
   */
  read<T>(providerId: string, opts: ProviderReadOptions): Promise<DataEnvelope<T>>;
  report(): Promise<EngineHealthReport>;
}

export function createDataEngine(opts: DataEngineOptions): DataEngine {
  const clock: CacheClock = { now: opts.now ?? (() => Date.now()) };
  const cacheStore = opts.cacheStore ?? new MemoryCacheStore();
  const cache = opts.cache ?? new TtlCache(cacheStore, clock);
  const health = new HealthRegistry({
    openAfterFailures: opts.openAfterFailures,
    cooldownMs: opts.cooldownMs,
    clock: { now: () => clock.now() },
  });
  const breaker = new EmptyResponseBreaker({
    ...(opts.emptyResponseThreshold !== undefined ? { threshold: opts.emptyResponseThreshold } : {}),
    ...(opts.emptyResponseCooldownMs !== undefined ? { cooldownMs: opts.emptyResponseCooldownMs } : {}),
    clock: { now: () => clock.now() },
  });
  const clients = new Map<string, ProviderClient>();
  const loaders = new Map<string, () => Promise<LoadedData<unknown>>>();
  const quotas = new Map<string, QuotaGuard>();
  const limiters = new Map<string, TokenBucket>();

  for (const provider of opts.providers) {
    const id = provider.descriptor.id;
    loaders.set(id, provider.load as () => Promise<LoadedData<unknown>>);
    // An account-scoped guard is resolved through the process registry, so two
    // leagues (or two apps) configured independently still get the same counter
    // and the same lock. Mismatched limits or two stores throw rather than
    // quietly creating a second budget.
    const quota = provider.quota
      ? provider.quotaAccount
        ? resolveQuotaAccount({
            accountId: provider.quotaAccount.accountId,
            limits: provider.quota,
            ...(provider.quotaStore ? { store: provider.quotaStore } : {}),
            clock: { now: () => clock.now() },
          }).guard
        : new QuotaGuard({
            providerId: id,
            limits: provider.quota,
            ...(provider.quotaStore ? { store: provider.quotaStore } : {}),
            clock: { now: () => clock.now() },
          })
      : null;
    const limiter = provider.requestRate ? new TokenBucket({ ...provider.requestRate, clock: { now: () => clock.now() } }) : null;
    if (quota) quotas.set(id, quota);
    if (limiter) limiters.set(id, limiter);
    clients.set(
      id,
      new ProviderClient({
        descriptor: provider.descriptor,
        cache,
        health,
        now: () => clock.now(),
        ...(limiter ? { limiter } : {}),
        ...(quota ? { quota } : {}),
        breaker,
        ...(provider.lease ? { lease: provider.lease } : {}),
      }),
    );
  }

  return {
    cache,
    health,
    provider: (providerId) => clients.get(providerId),
    providerIds: () => [...clients.keys()],
    read: async <T>(providerId: string, readOpts: ProviderReadOptions): Promise<DataEnvelope<T>> => {
      const client = clients.get(providerId);
      const loader = loaders.get(providerId);
      if (!client || !loader) throw new Error(`unknown provider "${providerId}"`);
      return client.read<T>(loader as () => Promise<LoadedData<T>>, readOpts);
    },
    report: async () => {
      const providers: EngineHealthReport['providers'] = [];
      for (const provider of opts.providers) {
        const client = clients.get(provider.descriptor.id);
        if (!client) continue;
        const quota = quotas.get(provider.descriptor.id);
        const limiter = limiters.get(provider.descriptor.id);
        providers.push({
          ...client.healthSnapshot(),
          configured: true,
          capabilities: provider.descriptor.capabilities,
          quoteMaxAgeSeconds: provider.descriptor.quoteMaxAgeSeconds,
          quota: quota ? await quota.snapshot() : null,
          limiter: limiter ? limiter.snapshot() : null,
        });
      }
      return {
        generatedAt: new Date(clock.now()).toISOString(),
        providers,
        cache: {
          // Only an in-process store can report occupancy; a KV store cannot.
          entries: cacheStore instanceof MemoryCacheStore ? cacheStore.size : null,
          inFlight: cache.inFlightCount,
        },
      };
    },
  };
}

/** League keys the Odds API reference adapter can serve. */
export const DEFAULT_ODDS_LEAGUES: readonly LeagueId[] = ['mlb', 'nba', 'nfl', 'nhl'];

/** One provider key = one account = one budget. */
export const THE_ODDS_API_ACCOUNT_ID = 'the-odds-api';

/**
 * Account-wide daily ceiling. Free plans are ~500 credits/month, so 200/day keeps
 * a runaway loop from spending the month in one afternoon while still covering a
 * normal slate; the 50-credit reserve keeps the tail unspent for manual use.
 */
export const THE_ODDS_API_ACCOUNT_LIMITS: QuotaLimits = {
  dailyRequests: 200,
  dailyCredits: 200,
  creditsPerRequest: 1,
  reserveCredits: 50,
};

/**
 * Providers built from the environment, as SportsEdge configures them today.
 *
 * One client per league so health, quota and circuit state are attributable:
 * an exhausted MLB slate must not mark NBA unavailable.
 */
export function buildEnvironmentProviders(env: Record<string, string | undefined> = process.env): EngineProvider[] {
  const apiKey = env.THE_ODDS_API_KEY ?? env.ODDS_API_KEY ?? null;
  // Durable, account-wide quota when configured. In a shared environment this
  // resolves to a refusing store rather than an in-process counter, so the
  // budget is never "enforced" separately by every instance.
  const quotaStore = resolveQuotaStore(env, { accountId: THE_ODDS_API_ACCOUNT_ID }).store;
  return DEFAULT_ODDS_LEAGUES.map((league) => {
    const adapter = createTheOddsApiAdapter({ league, apiKey });
    return {
      descriptor: {
        ...THE_ODDS_API_DESCRIPTOR,
        // Per-league id so circuit, quota and cache state stay attributable.
        id: `${THE_ODDS_API_DESCRIPTOR.id}:${league}`,
      },
      load: adapter.load,
      // One key, one budget: the ceiling below is for the whole Odds API account,
      // shared by every league (and every app). Per-league limits would multiply
      // the real spend by the number of leagues.
      quota: THE_ODDS_API_ACCOUNT_LIMITS,
      quotaAccount: { accountId: THE_ODDS_API_ACCOUNT_ID },
      ...(quotaStore ? { quotaStore } : {}),
      lease: league,
      requestRate: { capacity: 10, refillPerSecond: 0.5 },
    } satisfies EngineProvider;
  });
}

/** Fixture-backed providers for tests and local demos. Never a live call. */
export function buildFixtureProviders(payload: unknown = theOddsApiFixture()): EngineProvider[] {
  return [
    {
      descriptor: FIXTURE_PROVIDER,
      load: async () => {
        const retrievedAt = '2026-11-28T18:00:00.000Z';
        const data = mapOddsApiEvents(payload, { league: 'nba', providerId: FIXTURE_PROVIDER.id, retrievedAt });
        return {
          data,
          capturedAt: data.oldestCapturedAt,
          provenance: {
            providerId: FIXTURE_PROVIDER.id,
            source: FIXTURE_PROVIDER.source,
            observedAt: data.oldestCapturedAt ?? retrievedAt,
            retrievedAt,
            fixture: true,
          },
        };
      },
    },
  ];
}

export { systemClock, FIXTURE_PROVIDER, theOddsApiFixture };
