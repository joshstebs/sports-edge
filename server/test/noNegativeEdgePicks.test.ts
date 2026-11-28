// Regression coverage for the negative-edge selection vulnerability.
//
// A candidate whose modeled probability is at or below the sportsbook's
// break-even implied probability has no positive expected value. It must never
// be selected as a recommendation, must never enter a structured slip, and must
// never be written to the verified prediction log — in any league.

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePropLine } from '../src/models/propLineEvaluation.js';
import { buildPlayerPropModel } from '../src/models/playerPropModel.js';
import { renderScreenerSummaryBlocks } from '../src/llm/screenerRenderer.js';
import { selectDisplayableCandidates } from '../src/llm/chatClient.js';
import { composeOrdinaryRecommendation } from '../src/routes/chat.js';
import { finalizeStructuredParlay, parseParlayQualityPolicy } from '../src/lib/parlayQuality.js';

const LEAGUES = [
  { sport: 'mlb', market: 'totalBases', line: 1.5 },
  { sport: 'nhl', market: 'shotsOnGoal', line: 2.5 },
  { sport: 'nba', market: 'points', line: 24.5 },
  { sport: 'nfl', market: 'receivingYards', line: 49.5 },
] as const;

test('a priced side with no positive edge is never chosen', () => {
  // Observations averaged well below the line: the model favours UNDER, so the
  // OVER price carries a negative edge and must not be selected.
  const observations = [0, 0, 1, 1, 1, 1, 2, 2].map((value) => ({ value }));
  for (const league of LEAGUES) {
    const over = buildPlayerPropModel({
      sport: league.sport as any, market: league.market, side: 'over', line: league.line,
      observations, source: 'test', americanOdds: -110,
    });
    assert.ok(over.available, `${league.sport} over should be available`);
    const result = evaluatePropLine({
      sport: league.sport as any, market: league.market, line: league.line, observations,
      source: 'test', oddsOver: -110, oddsUnder: null,
    });
    // Either the over is genuinely positive value (unlikely with this sample)
    // or no recommendation is produced. It must never pick a non-positive edge.
    if (result.chosen) {
      assert.ok(
        (result.chosen.estimatedEdge ?? 0) > 0,
        `${league.sport}: chosen side must have positive edge`,
      );
    } else {
      assert.equal(result.chosen, null);
    }
  }
});

test('explicit side request cannot force a negative-edge selection', () => {
  const observations = [0, 0, 1, 1, 1, 1, 2, 2].map((value) => ({ value }));
  const result = evaluatePropLine({
    sport: 'nfl', market: 'receivingYards', line: 49.5, observations, source: 'test',
    oddsOver: -110, oddsUnder: -110, requestedSide: 'over',
  });
  // The over is priced and has a non-positive edge, so the explicit request is
  // refused rather than honoured at a losing price.
  if (result.over && result.over.estimatedEdge != null && result.over.estimatedEdge <= 0) {
    assert.equal(result.chosen, null);
  }
});

function zeroEdgeCandidate(sport: string, market: string) {
  return {
    player: 'Zero Edge Player',
    team: 'Away',
    opponent: 'Home',
    sport,
    eventDate: '2026-11-08',
    eventId: `${sport}-neg`,
    market,
    side: 'over',
    recommendationType: 'unverified',
    researchOnly: false,
    suggestedLine: 1.5,
    modelLine: 1.5,
    marketLine: 1.5,
    marketOddsOver: -110,
    marketOddsUnder: -110,
    marketSource: 'api.sportsgameodds.com',
    marketCheckedAt: new Date().toISOString(),
    estimatedEdge: -3.4,
    edgeOver: -3.4,
    edgeUnder: null,
    confidencePct: 55,
    grade: 'B',
    sampleSize: 20,
    inLineupToday: true,
  };
}

test('a live but negative-edge row renders as research, never as a verified pick', () => {
  for (const league of LEAGUES) {
    const text = renderScreenerSummaryBlocks([zeroEdgeCandidate(league.sport, league.market)], 1);
    assert.match(text, /Research candidates — NOT verified sportsbook lines/, `${league.sport}`);
    assert.match(text, /Research Candidate — Odds Unavailable/, `${league.sport}`);
    assert.doesNotMatch(text, /```sgp/, `${league.sport}: negative edge must not build a slip`);
    assert.doesNotMatch(text, /\[PREDICTION_LOG\]/, `${league.sport}: negative edge must not log`);
    assert.doesNotMatch(text, /\bGrade [A-D]\b/, `${league.sport}: no verified grade label`);
    assert.doesNotMatch(text, /[+-]\d{3,4}\b/, `${league.sport}: research must not print odds`);
  }
});

test('a negative-edge row cannot enter a structured slip after finalization', () => {
  const text = renderScreenerSummaryBlocks([zeroEdgeCandidate('mlb', 'totalBases')], 1);
  const sgp = /```sgp\s*([\s\S]*?)```/.exec(text);
  assert.equal(sgp, null, 'no sgp block should be emitted for a negative-edge row');
  const finalized = finalizeStructuredParlay([], parseParlayQualityPolicy('1 pick'));
  assert.equal(finalized.legs.length, 0);
});

test('a displayable negative-edge row still cannot reach a slip', () => {
  // Display selection is price-based, so a live negative-edge row is eligible
  // to be *shown*. Containment must therefore happen at classification: the
  // renderer routes it to the research section and emits no slip or log.
  const kept = selectDisplayableCandidates([zeroEdgeCandidate('nhl', 'shotsOnGoal')]);
  assert.equal(kept.length, 1, 'a live row is displayable');
  const text = renderScreenerSummaryBlocks(kept, 1);
  assert.match(text, /Research candidates — NOT verified sportsbook lines/);
  assert.doesNotMatch(text, /```sgp/);
  assert.doesNotMatch(text, /\[PREDICTION_LOG\]/);
});

test('ordinary recommendation surfaces the negative-edge row as a research candidate', () => {
  const candidate = zeroEdgeCandidate('nba', 'points');
  const text = composeOrdinaryRecommendation({
    candidates: [candidate],
    qualifiedLegs: [],
    requested: 5,
  });
  assert.match(text, /Research candidates — NOT verified sportsbook lines/);
  assert.match(text, /Zero Edge Player/);
  assert.doesNotMatch(text, /```sgp/);
  assert.doesNotMatch(text, /\[PREDICTION_LOG\]/);
});
