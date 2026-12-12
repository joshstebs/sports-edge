// Deterministic end-to-end demonstration of the picks pipeline:
// retrieval (odds provider) -> filtering/scoring (prop evaluation + funnel)
// -> display selection and no-picks diagnosis.
//
// Three states must be distinguishable at every layer:
//   1. a valid qualifying pick (genuine positive edge, priced),
//   2. unavailable data (provider outage, named as such),
//   3. negative-edge rejection (priced but no positive expected value).

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePropLine } from '../src/models/propLineEvaluation.js';
import { buildScreeningFunnel, diagnoseNoPicks } from '../src/llm/fastSlateScreenerTool.js';
import { selectDisplayableCandidates } from '../src/llm/chatClient.js';
import { getGameOdds } from '../src/providers/oddsApi.js';

// Screening gates for a 10-market slate where exactly one market survived to
// evaluation and qualified. Counts reconcile by construction.
const GATES = {
  playerMarketsConsidered: 10,
  noGameHistory: 2,
  insufficientSample: 3,
  insufficientCurrentSample: 1,
  lineOutsideProjection: 2,
  modelUnavailable: 1,
  injuryExcluded: 0,
  belowConfidence: 0,
  injuryExcludedAtRanking: 0,
  duplicatePlayer: 0,
  liveLineRejected: 0,
} as any;

test('a genuinely positive-edge pick is scored, qualified, and displayable', () => {
  // 7 of 8 recent games above 24.5 points: the model strongly favours the over,
  // which is priced at -110 (break-even 52.4%). The edge is real.
  const observations = [22, 25, 26, 28, 29, 30, 27, 26].map((value) => ({ value }));
  const result = evaluatePropLine({
    sport: 'nba', market: 'points', line: 24.5, observations,
    source: 'test', oddsOver: -110, oddsUnder: 110,
  });
  assert.ok(result.chosen, 'a positive-edge price must produce a selection');
  assert.equal(result.chosen.side, 'over');
  assert.ok(result.chosen.estimatedEdge != null && result.chosen.estimatedEdge > 0, 'chosen side must carry positive edge');
  assert.ok(result.chosen.impliedProbability != null, 'a priced pick carries its break-even implied probability');

  const funnel = buildScreeningFunnel(GATES, { evaluated: 1, qualified: 1, survivors: 1 });
  assert.equal(funnel.considered, 10);
  assert.equal(funnel.qualified, 1);
  assert.equal(funnel.reconciles, true, 'funnel counts must reconcile');
  assert.equal(funnel.dominantGate?.gate, 'insufficientSample');

  const displayable = selectDisplayableCandidates([{
    sport: 'nba',
    market: 'points',
    side: 'over',
    marketLine: 24.5,
    marketOddsOver: -110,
    marketSource: 'api.the-odds-api.com',
    marketCheckedAt: new Date().toISOString(),
    recommendationType: 'verified',
  }]);
  assert.equal(displayable.length, 1, 'a freshly priced verified pick must be displayable');
});

test('unavailable data reads as unavailable at every layer, never as "no qualifying picks"', async () => {
  // Retrieval layer: the provider says exactly why it has nothing.
  const previousKey = process.env.ODDS_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.ODDS_API_KEY = 'test-server-only-key';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Invalid or missing API key.' }), { status: 401 })) as typeof fetch;
  try {
    const odds = await getGameOdds('Toronto Maple Leafs', 'Detroit Red Wings', 'nhl', ['h2h']);
    assert.equal(odds.available, false);
    assert.match(odds.reason ?? '', /HTTP 401/, 'retrieval must name the failure');

    // Diagnosis layer: an unavailable price feed is named as the cause of a
    // zero-pick result, distinct from candidates that simply missed the floor.
    const diagnosis = diagnoseNoPicks(buildScreeningFunnel(GATES, { evaluated: 0, qualified: 0, survivors: 0 }), {
      stage: 'NO_CANDIDATES',
      sport: 'nba',
      priceProviderAvailable: false,
      priceProviderReason: odds.reason,
    });
    assert.ok(diagnosis.providerNote, 'unavailable prices must produce a provider note');
    assert.match(diagnosis.providerNote ?? '', /unavailable/i);

    // The same funnel without a feed problem reads as a quality outcome instead.
    const qualityDiagnosis = diagnoseNoPicks(
      buildScreeningFunnel(GATES, { evaluated: 0, qualified: 0, survivors: 0 }),
      { stage: 'NO_QUALIFIED', sport: 'nba' },
    );
    assert.equal(qualityDiagnosis.providerNote, undefined);
    assert.match(qualityDiagnosis.message, /confidence floor/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.ODDS_API_KEY;
    else process.env.ODDS_API_KEY = previousKey;
  }
});

test('a priced line with no positive edge is never selected', () => {
  // All recent games below the line: the model favours the under, so the over
  // at -110 carries negative edge and must not be chosen.
  const observations = [8, 10, 12, 14, 9, 11, 10, 13].map((value) => ({ value }));
  const result = evaluatePropLine({
    sport: 'nba', market: 'points', line: 24.5, observations,
    source: 'test', oddsOver: -110, oddsUnder: 110,
  });
  if (result.chosen) {
    assert.ok(
      (result.chosen.estimatedEdge ?? 0) > 0,
      'a chosen side must never carry non-positive edge',
    );
  } else {
    assert.ok(true, 'no selection is the honest outcome for a negative-edge board');
  }
});
