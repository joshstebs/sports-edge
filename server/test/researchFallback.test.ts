import test from 'node:test';
import assert from 'node:assert/strict';
import { renderScreenerSummaryBlocks } from '../src/llm/screenerRenderer.js';
import { selectDisplayableCandidates } from '../src/llm/chatClient.js';
import { composeOrdinaryRecommendation } from '../src/routes/chat.js';
import {
  RESEARCH_FALLBACK_SPORTS,
  supportsResearchFallback,
} from '../src/models/playerPropModel.js';


function researchCandidate(sport: 'mlb' | 'nhl', overrides: Record<string, unknown> = {}) {
  const baseball = sport === 'mlb';
  return {
    sport,
    player: baseball ? 'Vladimir Guerrero Jr.' : 'Auston Matthews',
    team: baseball ? 'Toronto Blue Jays' : 'Toronto Maple Leafs',
    opponent: baseball ? 'New York Yankees' : 'Montreal Canadiens',
    homeAway: 'home',
    matchupContext: baseball ? 'vs New York Yankees' : 'vs Montreal Canadiens',
    eventId: `${sport}-event-1`,
    eventDate: '2026-11-28',
    gameDate: '2026-11-28',
    market: baseball ? 'totalBases' : 'shotsOnGoal',
    side: 'over',
    direction: 'over',
    recommendationType: 'research',
    researchOnly: true,
    suggestedLine: baseball ? 1.5 : 2.5,
    modelLine: baseball ? 1.5 : 2.5,
    historicalThreshold: baseball ? 1.5 : 2.5,
    projection: baseball ? 2.1 : 3.4,
    l5Average: 2.4,
    l10Average: 2.0,
    seasonAverage: 1.9,
    seasonSampleSize: 14,
    consistencyStdDev: 1.1,
    consistencyLabel: 'medium',
    hitFrequency: 0.64,
    historicalWins: 9,
    historicalLosses: 5,
    historicalPushes: 0,
    dataDate: '2026-11-27',
    grade: 'B',
    confidencePct: 64,
    sampleSize: 14,
    marketLine: null,
    marketOddsOver: null,
    marketOddsUnder: null,
    marketSource: null,
    marketCheckedAt: null,
    inLineupToday: baseball ? false : true,
    availability: { status: baseball ? 'provisional' : 'unknown', reason: 'final availability gate still required' },
    source: baseball ? 'statsapi.mlb.com' : 'site.web.api.espn.com',
    rationale: 'Projection +0.6 vs research threshold (supports the OVER); 64% empirical hit rate across 14 decisions',
    ...overrides,
  };
}

const meta = {
  minimumSample: 8,
  priceProviderAvailable: false,
  priceProviderReason: 'SHARPAPI_API_KEY not configured',
  gates: { playerMarketsConsidered: 24, belowConfidence: 4, insufficientSample: 2 },
};

test('research fallback covers every supported league and nothing else', () => {
  for (const sport of ['mlb', 'nfl', 'nba', 'nhl', 'MLB', ' Nhl ']) {
    assert.equal(supportsResearchFallback(sport), true, `${sport} must support research rows`);
  }
  for (const sport of ['soccer', 'ncaab', '', null, undefined, 42]) {
    assert.equal(supportsResearchFallback(sport), false, `${String(sport)} must not`);
  }
  assert.deepEqual([...RESEARCH_FALLBACK_SPORTS].sort(), ['mlb', 'nba', 'nfl', 'nhl']);
});

test('an MLB row with no price renders as a labelled research pick, not a bet', () => {
  const output = renderScreenerSummaryBlocks([researchCandidate('mlb')], 3, meta);
  assert.match(output, /No verified sportsbook picks were found/);
  assert.match(output, /Research candidates — NOT verified sportsbook lines/);
  assert.match(output, /\*\*Research Candidate — Odds Unavailable\*\*/);
  assert.match(output, /PRE-LINEUP \/ PROVISIONAL/);
  // No price, no price-derived claim, no sizing.
  assert.ok(!output.includes('PRIMARY / CONSENSUS LINE'), 'research rows must not claim a book line');
  // The response footer explains the sizing rule generically; what must never
  // appear is an actual stake attached to a research row.
  assert.ok(!/quarter-Kelly \d/.test(output), 'research rows must carry no stake recommendation');
  assert.ok(!/model \d+% \(Grade/.test(output), 'research rows must not be presented as graded picks');
});

test('MLB and NHL research rows never reach the slip or the ledger', () => {
  const output = renderScreenerSummaryBlocks(
    [researchCandidate('mlb'), researchCandidate('nhl')],
    3,
    meta,
  );
  assert.ok(!output.includes('```sgp'), 'a research row must not become an sgp leg');
  assert.ok(!output.includes('[PREDICTION_LOG]'), 'a research row must not be persisted as a prediction');
  assert.match(output, /Auston Matthews/, 'the NHL research row is shown');
  assert.match(output, /excluded from slips, odds verification, the verified performance ledger and stake sizing/);
});

test('display selection keeps unpriced MLB/NHL research rows but drops unmarked or game-market rows', () => {
  // Real clock: the freshness gate is relative to now, so a fabricated future
  // timestamp would be rejected (and should be).
  const checkedAt = new Date(Date.now() - 60_000).toISOString();
  const verifiedMlb = {
    ...researchCandidate('mlb'),
    recommendationType: 'verified',
    researchOnly: false,
    confidencePct: 66,
    marketLine: 1.5,
    marketOddsOver: -110,
    marketSource: 'api.sharpapi.io',
    marketCheckedAt: checkedAt,
  };
  const unpricedUnmarked = { ...researchCandidate('mlb'), recommendationType: 'unverified', researchOnly: false };
  const unpricedMoneyline = {
    ...researchCandidate('mlb'),
    candidateType: 'game_market',
    entityType: 'team',
    market: 'moneyline',
    team: 'Toronto Blue Jays',
  };
  const kept = selectDisplayableCandidates([
    verifiedMlb,
    researchCandidate('mlb'),
    researchCandidate('nhl'),
    unpricedUnmarked,
    unpricedMoneyline,
  ]);
  assert.equal(kept.length, 3, 'two research rows plus the verified row survive');
  assert.ok(kept.some((row: any) => row.market === 'totalBases' && row.recommendationType === 'research'));
  assert.ok(kept.some((row: any) => row.market === 'shotsOnGoal'));
  assert.ok(!kept.includes(unpricedMoneyline), 'a moneyline without a price is never displayable');
  assert.ok(!kept.includes(unpricedUnmarked), 'an unmarked unpriced row stays fail-closed');
});

test('the ordinary-pick response shows MLB research candidates and states the shortfall', () => {
  const text = composeOrdinaryRecommendation({
    candidates: [researchCandidate('mlb')],
    qualifiedLegs: [],
    requested: 3,
    meta,
    shortfallReasons: ['3 lacked a current sportsbook line and price'],
  });
  assert.match(text, /Research Candidate — Odds Unavailable/);
  assert.match(text, /Verification shortfall:\*\* 0 of 3 requested verified picks/);
  assert.match(text, /not a sportsbook recommendation/);
  assert.match(text, /No picks were invented to fill the request/);
});
