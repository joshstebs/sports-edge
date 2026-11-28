import test from 'node:test';
import assert from 'node:assert/strict';

import { ageSeconds, envelopeFor, isUsable, unavailable, hasObservation } from '../src/lib/dataEngine/state.js';
import {
  canonicalLeague,
  canonicalMarket,
  normalizeName,
  quoteIdFor,
  quoteRequestKey,
  stableId,
  teamRef,
} from '../src/lib/dataEngine/normalize.js';
import type { Provenance } from '../src/lib/dataEngine/types.js';

const NOW = Date.parse('2026-11-28T18:00:00.000Z');

const provenance: Provenance = {
  providerId: 'the-odds-api',
  source: 'api.the-odds-api.com',
  observedAt: '2026-11-28T17:55:00.000Z',
  retrievedAt: '2026-11-28T17:55:01.000Z',
};

test('age is computed from the observation, never the retrieval time', () => {
  assert.equal(ageSeconds('2026-11-28T17:55:00.000Z', NOW), 300);
  assert.equal(ageSeconds(null, NOW), null);
  assert.equal(ageSeconds('not-a-date', NOW), null);
});

test('data inside the window is valid, data outside it is stale, never mislabelled', () => {
  const fresh = envelopeFor([{ id: 1 }], { capturedAt: '2026-11-28T17:59:00.000Z', nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(fresh.status, 'valid');
  assert.equal(fresh.freshness.ageSeconds, 60);

  const old = envelopeFor([{ id: 1 }], { capturedAt: '2026-11-28T17:00:00.000Z', nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(old.status, 'stale');
  assert.equal(old.data?.length, 1, 'stale data is still returned, but labelled');

  // Exactly at the boundary is still valid; one second past it is not.
  const boundary = envelopeFor([1], { capturedAt: new Date(NOW - 900_000).toISOString(), nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(boundary.status, 'valid');
  const past = envelopeFor([1], { capturedAt: new Date(NOW - 901_000).toISOString(), nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(past.status, 'stale');
});

test('a missing observation timestamp fails closed to stale, with a problem code', () => {
  const missing = envelopeFor([1], { capturedAt: null, nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(missing.freshness.ageSeconds, null);
  assert.equal(missing.freshness.problem, 'missing');
  assert.equal(missing.status, 'stale', 'unprovable freshness must not be labelled current');
  assert.equal(isUsable(missing), false);

  const invalid = envelopeFor([1], { capturedAt: 'yesterday', nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(invalid.freshness.problem, 'invalid');
  assert.equal(invalid.status, 'stale');

  const future = envelopeFor([1], {
    capturedAt: new Date(NOW + 3_600_000).toISOString(),
    nowMs: NOW,
    maxAgeSeconds: 900,
  });
  assert.equal(future.freshness.problem, 'future');
  assert.equal(future.status, 'stale');
});

test('unavailable always carries a reason and never a placeholder number', () => {
  const env = unavailable<number[]>({ code: 'no_data', message: 'no props offered', providerId: 'the-odds-api' });
  assert.equal(env.status, 'unavailable');
  assert.equal(env.data, null);
  assert.equal(env.reason?.code, 'no_data');
  assert.equal(isUsable(env), false);
  assert.equal(hasObservation(env), false);
});

test('stale data is not usable by accident', () => {
  const stale = envelopeFor([1], { capturedAt: '2026-11-28T10:00:00.000Z', nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(isUsable(stale), false, 'a stale envelope must not pass a usable check');
  assert.equal(hasObservation(stale), true, 'but the observation is still readable');
});

test('leagues canonicalise across provider spellings and stay unknown when unrecognised', () => {
  assert.equal(canonicalLeague('nba'), 'nba');
  assert.equal(canonicalLeague('basketball_nba'), 'nba');
  assert.equal(canonicalLeague('Basketball NBA'), 'nba');
  assert.equal(canonicalLeague('icehockey_nhl'), 'nhl');
  assert.equal(canonicalLeague('hockey'), 'nhl');
  assert.equal(canonicalLeague('curling'), 'unknown');
  assert.equal(canonicalLeague(null), 'unknown');
});

test('markets canonicalise to shared kinds without renaming provider prop keys', () => {
  assert.deepEqual(canonicalMarket('h2h'), { market: 'moneyline', kind: 'moneyline' });
  assert.deepEqual(canonicalMarket('spreads'), { market: 'spread', kind: 'spread' });
  assert.deepEqual(canonicalMarket('totals'), { market: 'total', kind: 'total' });
  assert.deepEqual(canonicalMarket('player_points'), { market: 'player_points', kind: 'player_prop' });
  assert.deepEqual(canonicalMarket('batter_hits'), { market: 'batter_hits', kind: 'player_prop' });
  assert.deepEqual(canonicalMarket('odd_market_key'), { market: 'odd_market_key', kind: 'game_prop' });
});

test('team ids are stable across spellings that differ only in punctuation', () => {
  assert.equal(normalizeName('  Gilgeous-Alexander '), 'gilgeous alexander');
  assert.equal(teamRef('nba', 'LA  Lakers').teamId, 'nba:la lakers');
  assert.equal(teamRef('nba', 'LA-Lakers').teamId, teamRef('nba', 'LA  Lakers').teamId);
});

test('ids are deterministic, so the same observation dedupes and a different book does not', () => {
  assert.equal(stableId('a', 1, null), stableId('a', 1, null));
  assert.notEqual(stableId('a', 1), stableId('a', 2));
  const quote = {
    providerId: 'the-odds-api',
    gameId: 'evt-1',
    market: 'moneyline',
    side: 'home' as const,
    book: 'Book A',
    line: null,
    capturedAt: '2026-11-28T17:55:00.000Z',
  };
  assert.equal(quoteIdFor(quote), quoteIdFor({ ...quote }));
  assert.notEqual(quoteIdFor(quote), quoteIdFor({ ...quote, book: 'Book B' }));
  assert.notEqual(quoteIdFor(quote), quoteIdFor({ ...quote, capturedAt: '2026-11-28T17:56:00.000Z' }));
});

test('request keys are distinct per game, market and player', () => {
  const base = { league: 'nba' as const, gameId: 'g1', market: 'player_points', marketKind: 'player_prop' as const };
  assert.equal(quoteRequestKey(base), quoteRequestKey({ ...base }));
  assert.notEqual(quoteRequestKey(base), quoteRequestKey({ ...base, playerId: 'nba:someone' }));
  assert.notEqual(quoteRequestKey(base), quoteRequestKey({ ...base, gameId: 'g2' }));
});

test('provenance survives the envelope so a displayed number can be traced', () => {
  const env = envelopeFor([1], {
    capturedAt: provenance.observedAt,
    nowMs: NOW,
    maxAgeSeconds: 900,
    provenance,
  });
  assert.equal(env.provenance?.providerId, 'the-odds-api');
  assert.equal(env.provenance?.source, 'api.the-odds-api.com');
});
