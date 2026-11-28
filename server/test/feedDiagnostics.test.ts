// Diagnostics dashboard contract.
//
// The dashboard must report what it actually observed and must never fabricate
// fixtures, statistics, prices or recommendations when a feed is unavailable.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_LEAGUES,
  buildFeedDiagnostics,
  registerProviderConfiguration,
} from '../src/lib/feedDiagnostics.js';
import {
  classifyObservation,
  providerObservations,
  recordProviderFailure,
  recordProviderSuccess,
  resetProviderObservations,
  type ProviderObservation,
} from '../src/lib/providerTelemetry.js';
import { recordScreenRun, recentScreenRuns, resetScreenRuns } from '../src/lib/screenRunTelemetry.js';

function row(overrides: Partial<ProviderObservation> = {}): ProviderObservation {
  return {
    provider: 'Test Provider', kind: 'odds', configured: true, successes: 0, failures: 0,
    lastSuccessAt: null, lastFailureAt: null, lastError: null, quota: null, ...overrides,
  };
}

test('provider health reflects configuration and observed calls', () => {
  assert.equal(classifyObservation(row({ configured: false })), 'unconfigured');
  assert.equal(classifyObservation(row()), 'never-queried');
  assert.equal(classifyObservation(row({ lastSuccessAt: new Date().toISOString() })), 'ready');
  assert.equal(
    classifyObservation(row({
      lastSuccessAt: new Date(Date.now() - 45 * 60_000).toISOString(),
    })),
    'stale',
  );
  assert.equal(
    classifyObservation(row({
      lastSuccessAt: new Date(Date.now() - 60_000).toISOString(),
      lastFailureAt: new Date().toISOString(),
    })),
    'failing',
  );
});

test('telemetry never persists credentials', () => {
  resetProviderObservations();
  recordProviderFailure('Test', 'odds', new Error('request failed key=super-secret-value&x=1'));
  const [observation] = providerObservations();
  assert.doesNotMatch(observation.lastError ?? '', /super-secret-value/);
});

test('success clears the last error', () => {
  resetProviderObservations();
  recordProviderFailure('Test', 'odds', new Error('HTTP 429'));
  recordProviderSuccess('Test', 'odds');
  const [observation] = providerObservations();
  assert.equal(observation.lastError, null);
  assert.equal(observation.successes, 1);
  assert.equal(observation.failures, 1);
});

test('screen run telemetry is retained per league', () => {
  resetScreenRuns();
  recordScreenRun({
    league: 'nba', date: '2026-11-28', modelEvaluations: 102, qualifiedCandidates: 19,
    verifiedCandidates: 4, researchCandidates: 7, priceProviderAvailable: true,
    priceProviderReason: null, gates: { belowConfidence: 83 },
  });
  recordScreenRun({
    league: 'nhl', date: '2026-11-28', modelEvaluations: 16, qualifiedCandidates: 14,
    verifiedCandidates: 0, researchCandidates: 12, priceProviderAvailable: false,
    priceProviderReason: 'no prices', gates: { belowConfidence: 2 },
  });
  const rows = recentScreenRuns();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.league), ['nba', 'nhl']);
  assert.equal(rows[0].verifiedCandidates, 4);
  assert.equal(rows[1].researchCandidates, 12);
});

test('diagnostics cover every active league and never invent fixtures', async () => {
  resetProviderObservations();
  resetScreenRuns();
  registerProviderConfiguration();
  // A date with no scheduled games for any league must report zero, not invent.
  const feeds = await buildFeedDiagnostics('1999-01-01');
  assert.deepEqual(feeds.leagues, ACTIVE_LEAGUES);
  assert.equal(feeds.games.length, ACTIVE_LEAGUES.length);
  for (const game of feeds.games) {
    assert.equal(game.gameCount, 0, `${game.league} must not invent games`);
    assert.deepEqual(game.games, []);
  }
  for (const stats of feeds.playerStats) {
    assert.equal(stats.rosterPlayers, 0, `${stats.league} must not invent players`);
    assert.equal(stats.statsFeedAvailable, false);
  }
  assert.equal(feeds.candidates.verifiedRecommendations, 0);
  assert.equal(feeds.candidates.researchCandidates, 0);
  assert.doesNotMatch(JSON.stringify(feeds), /super-secret|api[_-]?key=[^*]/i);
});

test('diagnostics surfaces missing odds rather than inventing prices', async () => {
  resetProviderObservations();
  resetScreenRuns();
  const feeds = await buildFeedDiagnostics('1999-01-01');
  assert.equal(feeds.odds.missing, true);
  assert.deepEqual(feeds.odds.reportingProviders, []);
  assert.ok(feeds.odds.note.length > 0);
});

test('diagnostics reports observed screener funnel numbers', async () => {
  resetProviderObservations();
  resetScreenRuns();
  recordScreenRun({
    league: 'nba', date: '1999-01-01', modelEvaluations: 102, qualifiedCandidates: 19,
    verifiedCandidates: 4, researchCandidates: 7, priceProviderAvailable: true,
    priceProviderReason: null, gates: { belowConfidence: 83, injuryExcluded: 2 },
  });
  const feeds = await buildFeedDiagnostics('1999-01-01');
  assert.equal(feeds.candidates.evaluated, 102);
  assert.equal(feeds.candidates.verifiedRecommendations, 4);
  assert.equal(feeds.candidates.researchCandidates, 7);
  assert.equal(feeds.candidates.rejected, 102 - 19);
  assert.equal(feeds.rejectionReasons.belowConfidence, 83);
  assert.equal(feeds.rejectionReasons.injuryExcluded, 2);
});
