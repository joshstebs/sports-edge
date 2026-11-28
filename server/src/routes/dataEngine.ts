/**
 * Read-only observability for the shared data engine.
 *
 * `GET /api/data/health` is the monitoring surface: per-provider circuit state,
 * failure counts, last error kind, quota usage and cache occupancy. It performs
 * no provider calls, so it is safe to poll and costs nothing.
 *
 * `GET /api/data/schema` publishes the canonical schema version and freshness
 * policy so a consuming app can detect a breaking shape change instead of
 * discovering it in production.
 */

import { Router } from 'express';
import { createDataEngine, buildEnvironmentProviders } from '../lib/dataEngine/index.js';

export const SCHEMA_VERSION = '1.0.0';

const engine = createDataEngine({ providers: buildEnvironmentProviders() });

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
    freshness: { defaultQuoteMaxAgeSeconds: 900, absoluteStaleWindowSeconds: 3600 },
    rules: [
      'Every row carries provenance (providerId, source, observedAt, retrievedAt).',
      'line is null for markets without a line; it is never 0.',
      'unavailable is a normal response and always carries a reason code.',
      'Stale rows are returned labelled stale, never as current.',
      'No value is defaulted, interpolated or synthesised.',
    ],
    endpoints: ['GET /api/data/health', 'GET /api/data/schema'],
  });
});
