/**
 * Read-only observability for the shared data engine.
 *
 * - `GET /api/data/health` — per-provider circuit state, failure counts, quota
 *   usage, store kind and cache occupancy. No provider calls.
 * - `GET /api/data/schema` — schema version, freshness contract and the
 *   fail-closed rules, so a consumer can detect a breaking change.
 * - `GET /api/data/shadow?league=nba` — optional, **disabled by default**
 *   (`DATA_ENGINE_SHADOW=true` to enable). Exercises one engine read and returns
 *   the envelope; nothing in the picks pipeline consumes it. When disabled it
 *   answers 404 and contacts no provider.
 */

import { Router } from 'express';
import { createDataEngine, buildEnvironmentProviders } from '../lib/dataEngine/index.js';
import { SHADOW_LEAGUES, SHADOW_FLAG, createShadowReader, shadowEnabledFromEnv } from '../lib/dataEngine/shadow.js';

export const SCHEMA_VERSION = '1.1.0';

const engine = createDataEngine({ providers: buildEnvironmentProviders() });
const shadow = createShadowReader({ enabled: shadowEnabledFromEnv(), engine });

export const dataEngineRouter: Router = Router();

dataEngineRouter.get('/data/health', async (_req, res) => {
  try {
    const report = await engine.report();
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

dataEngineRouter.get('/data/schema', (_req, res) => {
  res.json({
    schemaVersion: SCHEMA_VERSION,
    statuses: ['valid', 'stale', 'unavailable'],
    freshness: {
      defaultQuoteMaxAgeSeconds: 900,
      absoluteStaleWindowSeconds: 3600,
      clockSkewToleranceSeconds: 120,
      failClosed: true,
    },
    rules: [
      'Every row carries provenance (providerId, source, observedAt, retrievedAt).',
      'line is null for markets without a line; it is never 0.',
      'unavailable is a normal response and always carries a reason code.',
      'A missing, invalid or far-future timestamp makes data stale, never valid.',
      'Stale rows are returned labelled stale, never as current.',
      'Quota reservation is atomic and fails closed when the store is unavailable.',
      'No value is defaulted, interpolated or synthesised.',
    ],
    endpoints: ['GET /api/data/health', 'GET /api/data/schema', 'GET /api/data/shadow?league=<id>'],
    shadow: { flag: SHADOW_FLAG, enabled: shadow.enabled, leagues: SHADOW_LEAGUES },
  });
});

dataEngineRouter.get('/data/shadow', async (req, res) => {
  const requested = typeof req.query.league === 'string' ? req.query.league : 'nba';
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
