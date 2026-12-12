import test from 'node:test';
import assert from 'node:assert/strict';
import { guardLegs } from '../src/lib/sgpLegGuard.js';
import {
  analyzeSgpCorrelation,
  describeCorrelationVerdict,
  getCorrelationExplanation,
} from '../src/lib/sgpCorrelation.js';
import { finalizeStructuredParlay, parseParlayQualityPolicy } from '../src/lib/parlayQuality.js';
import { renderScreenerSummaryBlocks } from '../src/llm/screenerRenderer.js';
import { validateSgpOutput, type SgpLegOutput } from '../src/lib/sgpIntragameValidator.js';
import type { CandidateLeg } from '../src/candidates/candidateTypes.js';

function candidateLeg(overrides: Partial<CandidateLeg> = {}): CandidateLeg {
  return {
    entity_type: 'player',
    player_name: 'Player One',
    sport: 'nba',
    game: 'Boston Celtics vs New York Knicks',
    game_date: '2026-11-28',
    event_id: 'nba-bos-nyk',
    selection: 'Player One OVER 24.5 Points',
    market: 'points',
    side: 'over',
    line: 24.5,
    odds: -110,
    game_odds: null,
    justification: 'test',
    risk: 'Medium',
    correlation: 'Neutral',
    confidence: 64,
    ...overrides,
  };
}

function renderCandidate(overrides: Record<string, any> = {}) {
  return {
    player: 'Receiver One',
    playerId: 'rec-1',
    team: 'Buffalo Bills',
    opponent: 'Detroit Lions',
    sport: 'nfl',
    eventDate: '2026-09-17',
    eventId: 'nfl-buf-det',
    market: 'receivingYards',
    side: 'over',
    suggestedLine: 49.5,
    marketLine: 49.5,
    marketOddsOver: -110,
    marketOddsUnder: -110,
    marketSource: 'sportsbook-consensus',
    marketCheckedAt: new Date().toISOString(),
    confidencePct: 70,
    grade: 'B',
    sampleSize: 20,
    modelVersion: 'empirical-beta-v1',
    source: 'site.web.api.espn.com',
    inLineupToday: true,
    ...overrides,
  };
}

function liveLeg(overrides: Record<string, any> = {}) {
  return {
    entity_type: 'player',
    sport: 'NFL',
    event_id: 'game-a',
    player_name: 'Player One',
    selection: 'Player One OVER 49.5 Receiving Yards',
    market: 'receivingYards',
    side: 'over',
    line: 49.5,
    odds: -110,
    line_verified: true,
    line_source: 'sportsbook-consensus',
    line_checked_at: new Date().toISOString(),
    confidence: 65,
    ...overrides,
  };
}

test('exactly duplicated selections block a slip', () => {
  const guard = guardLegs([
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'over', player_name: 'Jayson Tatum', confidence: 62 },
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'over', player_name: 'Jayson Tatum', confidence: 62 },
  ]);
  assert.equal(guard.blocked, true);
  assert.deepEqual(guard.duplicates, [0, 1]);
  assert.match(guard.explanation, /same selection appears more than once/);
});

test('market aliases are canonicalised before duplicate detection', () => {
  const guard = guardLegs([
    { event_id: 'e1', sport: 'nba', market: 'player_points', side: 'over', player_name: 'Jayson Tatum', confidence: 62 },
    { event_id: 'e1', sport: 'nba', market: 'Points', side: 'over', player_name: 'Jayson Tatum', confidence: 60 },
  ]);
  assert.equal(guard.blocked, true);
  assert.equal(guard.duplicates.length, 2);
});

test('opposite sides of one market block a slip', () => {
  const guard = guardLegs([
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'over', player_name: 'Jayson Tatum' },
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'under', player_name: 'Jayson Tatum' },
  ]);
  assert.equal(guard.blocked, true);
  assert.deepEqual(guard.opposing, [0, 1]);
  assert.match(guard.explanation, /opposite sides of the same market/);
});

test('different games are never treated as duplicates', () => {
  const guard = guardLegs([
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'over', player_name: 'Player One' },
    { event_id: 'e2', sport: 'nba', market: 'points', side: 'over', player_name: 'Player One' },
  ]);
  assert.equal(guard.blocked, false);
  assert.equal(guard.report.level, 'none');
});

test('a correlated same-game pair is flagged for pricing, never as favourable', () => {
  const guard = guardLegs([
    { event_id: 'e1', sport: 'nba', market: 'points', side: 'over', player_name: 'Jayson Tatum', confidence: 64 },
    { event_id: 'e1', sport: 'nba', market: 'assists', side: 'over', player_name: 'Derrick White', confidence: 58 },
  ]);
  assert.equal(guard.blocked, false);
  assert.deepEqual(guard.correlated, [0, 1]);
  assert.equal(guard.requiresCorrelationPricing, true);
  assert.ok(guard.report.bounds.width >= 0);
  assert.ok(!/favorable|compounds value|free value/i.test(guard.explanation));
  assert.match(guard.explanation, /sportsbooks price same-game correlation/i);
});

test('the correlation analyser returns blocked/correlated/independent only', () => {
  const blocked = analyzeSgpCorrelation([candidateLeg(), candidateLeg()]);
  assert.equal(blocked.recommendation, 'blocked');
  assert.deepEqual(blocked.duplicates, [0, 1]);
  const blockedText = getCorrelationExplanation(blocked);
  assert.match(blockedText, /Slip blocked/);
  assert.ok(!/favorable|compounds value|synergistic/i.test(blockedText));

  const correlated = analyzeSgpCorrelation([
    candidateLeg({ player_name: 'Player One', market: 'points' }),
    candidateLeg({ player_name: 'Player Two', market: 'assists', selection: 'Player Two OVER 5.5 Assists' }),
  ]);
  assert.equal(correlated.recommendation, 'correlated');
  assert.equal(correlated.requiresCorrelationPricing, true);
  const correlatedText = getCorrelationExplanation(correlated);
  assert.match(correlatedText, /true combined probability lies between/);
  assert.match(correlatedText, /not extra value/);
  assert.ok(!/favorable/i.test(correlatedText));

  const independent = analyzeSgpCorrelation([
    candidateLeg({ event_id: 'e1' }),
    candidateLeg({ event_id: 'e2', player_name: 'Player Two', selection: 'Player Two OVER 2.5 Threes' }),
  ]);
  assert.equal(independent.recommendation, 'independent');

  assert.equal(describeCorrelationVerdict('correlated'), 'Correlated / Book Price Includes This');
  assert.equal(describeCorrelationVerdict('blocked'), 'Blocked / Invalid Slip');
});

test('the finalizer refuses a slip built from opposing legs', () => {
  const policy = parseParlayQualityPolicy('Give me 1 pick');
  const result = finalizeStructuredParlay([
    liveLeg(),
    liveLeg({ side: 'under', selection: 'Player One UNDER 49.5 Receiving Yards' }),
  ], policy, Date.now());
  assert.equal(result.complete, false);
  assert.deepEqual(result.legs, []);
  assert.equal(result.blocked.length, 2);
  assert.match(result.blockedReason ?? '', /opposite sides of the same market/);
});

test('pooled duplicate legs are still de-duplicated rather than blocking the slip', () => {
  // The chat route pools an sgp block and its prediction log, so the same leg
  // legitimately arrives twice. That is plumbing, not an authored contradiction.
  const policy = parseParlayQualityPolicy('Give me 1 pick');
  const result = finalizeStructuredParlay([liveLeg(), liveLeg()], policy, Date.now());
  assert.equal(result.complete, true);
  assert.equal(result.legs.length, 1);
});

test('the renderer emits no sgp block for duplicate legs and says why', () => {
  const rendered = renderScreenerSummaryBlocks([
    renderCandidate(),
    renderCandidate(),
  ], 2);
  assert.ok(!rendered.includes('```sgp'), 'a duplicate leg set must not become a slip');
  assert.match(rendered, /No slip is offered for this slate/);
  assert.match(rendered, /same selection appears more than once/);
});

test('the renderer blocks opposing legs and marks correlated legs as correlated', () => {
  const opposing = renderScreenerSummaryBlocks([
    renderCandidate(),
    renderCandidate({ side: 'under', marketOddsUnder: -110 }),
  ], 2);
  assert.ok(!opposing.includes('```sgp'));
  assert.match(opposing, /opposite sides of the same market/);

  const correlated = renderScreenerSummaryBlocks([
    renderCandidate({ player: 'Receiver One', playerId: 'rec-1', market: 'receivingYards' }),
    renderCandidate({ player: 'Receiver Two', playerId: 'rec-2', market: 'receptions', suggestedLine: 4.5, marketLine: 4.5 }),
  ], 2);
  assert.ok(correlated.includes('```sgp'), 'a correlated but valid pair still renders');
  assert.match(correlated, /Sportsbooks price that correlation into same-game odds/);
  const legs = JSON.parse(/```sgp\s*([\s\S]*?)```/.exec(correlated)?.[1] ?? '{"legs":[]}').legs;
  assert.ok(legs.every((leg: any) => leg.correlation === 'Correlated'), 'legs must not claim to be neutral');
});

test('the LLM sgp validator rejects duplicate legs with a dedicated error', () => {
  const raw = [candidateLeg(), candidateLeg()];
  const legs: SgpLegOutput[] = raw.map((leg, index) => ({
    leg_number: index + 1,
    player: leg.player_name ?? 'Player',
    team: 'Boston Celtics',
    position: 'G',
    prop_market: leg.market,
    line: leg.line,
    bet_side: 'OVER',
    odds: '-110',
    recent_hit_rate: '60%',
    matchup_rationale: 'test',
  }));
  const result = validateSgpOutput(legs, raw, {
    targetLegs: 2,
    sport: 'NBA',
    eventId: 'nba-bos-nyk',
    sgpEnclosure: true,
    markets: null,
  });
  assert.equal(result.valid, false);
  assert.ok(result.errors.includes('ERR_DUPLICATE_LEG'));
  assert.equal(result.correlation_type, 'Blocked / Invalid Slip');
  assert.ok(!/favorable/i.test(result.correlation_type));
});
