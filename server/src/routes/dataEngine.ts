/**
 * Read-only observability for the shared data engine.
 *
 * - `GET /api/data/health` — per-provider circuit state, failure counts, quota
 *   usage (account scope, with per-lease attribution), store kind and cache
 *   occupancy. No provider calls.
 * - `GET /api/data/schema` — schema version, freshness and integrity contract, so
 *   a consumer can detect a breaking change.
 * - `GET /api/data/shadow?league=nba` — optional, **disabled by default**
 *   (`DATA_ENGINE_SHADOW=true` to enable). Exercises one engine read and returns
 *   the envelope; nothing in the picks pipeline consumes it. When disabled it
 *   answers 404 and contacts no provider.
 *
 * The router is a factory (`createDataEngineRouter`) so tests can mount it with a
 * mocked engine and exercise the real HTTP surface — status codes, headers and
 * JSON — instead of only calling handlers. The exported `dataEngineRouter` is
 * the environment-configured instance `app.ts` mounts.
 */

import { Router } from 'express';
import { createDataEngine, buildEnvironmentProviders, type DataEngine } from '../lib/dataEngine/index.js';
import {
  SHADOW_LEAGUES,
  SHADOW_FLAG,
  createShadowReader,
  shadowEnabledFromEnv,
  type ShadowReader,
} from '../lib/dataEngine/shadow.js';

/** Bumped when the envelope contract changes: 1.2.0 adds `integrity`. */
export const SCHEMA_VERSION = '1.2.0';

let sharedEngine: DataEngine | null = null;
let sharedShadow: ShadowReader | null = null;

/** Lazily built so importing this module never constructs providers as a side effect. */
export function defaultDataEngine(): DataEngine {
  sharedEngine ??= createDataEngine({ providers: buildEnvironmentProviders() });
  return sharedEngine;
}

export interface DataEngineRouterOptions {
  engine?: DataEngine;
  shadow?: ShadowReader;
}

export function createDataEngineRouter(opts: DataEngineRouterOptions = {}): Router {
  const router: Router = Router();
  const engineFor = (): DataEngine => opts.engine ?? defaultDataEngine();
  const shadowFor = (): ShadowReader => {
    if (opts.shadow) return opts.shadow;
    sharedShadow ??= createShadowReader({ enabled: shadowEnabledFromEnv(), engine: defaultDataEngine() });
    return sharedShadow;
  };

  router.get('/data/health', async (_req, res) => {
    try {
      const report = await engineFor().report();
      res.json({
        schemaVersion: SCHEMA_VERSION,
        ...report,
        // Explicit: an empty provider list here means no provider is configured,
        // not that everything is healthy.
        note: report.providers.length === 0 ? 'No data providers registered.' : undefined,
      });
    } catch (error) {
      res.status(500).json({
        schemaVersion: SCHEMA_VERSION,
        error: 'data-engine health report failed',
        detail: (error as Error).message,
      });
    }
  });

  router.get('/data/schema', (_req, res) => {
    res.json({
      schemaVersion: SCHEMA_VERSION,
      statuses: ['valid', 'stale', 'unavailable'],
      freshness: {
        defaultQuoteMaxAgeSeconds: 900,
        absoluteStaleWindowSeconds: 3600,
        clockSkewToleranceSeconds: 120,
        failClosed: true,
      },
      quota: {
        scope: 'account',
        note: 'One budget per provider account, shared by every league and app; `leases` attributes spend but never divides the limit.',
        atomic: true,
        failsClosed: true,
      },
      integrity: {
        field: 'integrity',
        rule: 'A market with a missing outcome or an invalid price makes the response unusable, even when it has rows.',
        minAbsAmericanPrice: 100,
      },
      rules: [
        'Every row carries provenance (providerId, source, observedAt, retrievedAt).',
        'line is null for markets without a line; it is never 0.',
        'unavailable is a normal response and always carries a reason code.',
        'A missing, invalid or far-future timestamp makes data stale, never valid.',
        'Stale rows are returned labelled stale, never as current.',
        'Quota reservation is atomic, account-scoped, and fails closed when the store is unavailable.',
        'A market missing an outcome or carrying an invalid price makes the response unusable (integrity.ok === false).',
        'Repeated empty responses pause that query instead of re-spending the budget.',
        'No value is defaulted, interpolated or synthesised.',
      ],
      endpoints: ['GET /api/data/health', 'GET /api/data/schema', 'GET /api/data/shadow?league=<id>'],
      shadow: { flag: SHADOW_FLAG, enabled: shadowFor().enabled, leagues: SHADOW_LEAGUES },
    });
  });

  router.get('/data/shadow', async (req, res) => {
    const requested = typeof req.query.league === 'string' ? req.query.league : 'nba';
    const shadow = shadowFor();
    if (!shadow.enabled) {
      res.status(404).json({
        enabled: false,
        flag: SHADOW_FLAG,
        hint: `${SHADOW_FLAG} is not set; the shadow read path is disabled and no provider was contacted.`,
        leagues: SHADOW_LEAGUES,
      });
      return;
    }
    try {
      const result = await shadow.read(requested);
      res.json({ ...result, schemaVersion: SCHEMA_VERSION });
    } catch (error) {
      res.status(400).json({ enabled: true, error: (error as Error).message });
    }
  });

  return router;
}

/** Environment-configured router; mounted by `app.ts`. */
export const dataEngineRouter: Router = createDataEngineRouter();
