import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalPropMarket, isPlausiblePropLine, propLineIntegrity } from '../src/models/propLineIntegrity.js';
import { evaluatePropLine } from '../src/models/propLineEvaluation.js';

test('canonicalizes player markets without conflating hits and total bases', () => {
  assert.equal(canonicalPropMarket('player_total_bases', 'mlb'), 'totalBases');
  assert.equal(canonicalPropMarket('batter_hits', 'mlb'), 'hits');
  assert.notEqual(canonicalPropMarket('player_total_bases', 'mlb'), canonicalPropMarket('player_hits', 'mlb'));
  assert.equal(canonicalPropMarket('player_pass_yards', 'nfl'), 'passingYards');
  assert.equal(canonicalPropMarket('player_reception_yards', 'nfl'), 'receivingYards');
});

test('accepts real half/integer lines across a broad range and rejects malformed rows', () => {
  assert.equal(isPlausiblePropLine('mlb', 'totalBases', 1.5), true);
  assert.equal(isPlausiblePropLine('mlb', 'totalBases', 2.5), true);
  assert.equal(isPlausiblePropLine('mlb', 'totalBases', 2.25), false);
  assert.equal(isPlausiblePropLine('mlb', 'not-a-market', 1.5), false);
  assert.equal(propLineIntegrity('mlb', 'totalBases', 99).valid, false);
});

test('revalues both sides at the actual book line instead of carrying a stale under', () => {
  const observations = [0, 1, 1, 2, 2, 3, 3, 4].map((value) => ({ value }));
  const result = evaluatePropLine({
    sport: 'mlb',
    market: 'totalBases',
    line: 1.5,
    observations,
    source: 'test',
    oddsOver: 120,
    oddsUnder: -110,
  });
  assert.equal(result.chosen?.side, 'over');
  assert.equal(result.chosen?.line, 1.5);
  assert.ok((result.edgeOver ?? 0) > 0);
});

test('a one-sided sportsbook offer selects the priced side', () => {
  const observations = [0, 0, 1, 1, 1, 2, 2, 3].map((value) => ({ value }));
  const result = evaluatePropLine({
    sport: 'nfl', market: 'receptions', line: 1.5, observations,
    source: 'test', oddsOver: -110, oddsUnder: null,
  });
  assert.equal(result.chosen?.side, 'over');
});

test('NHL points labels resolve to hockeyPoints while NBA points stay points', () => {
  assert.equal(canonicalPropMarket('player_points', 'nhl'), 'hockeyPoints');
  assert.equal(canonicalPropMarket('points', 'nhl'), 'hockeyPoints');
  assert.equal(canonicalPropMarket('player_points', 'nba'), 'points');
  assert.equal(isPlausiblePropLine('nhl', 'player_points', 0.5), true);
  assert.equal(isPlausiblePropLine('nhl', 'player_points', 1.5), true);
});
