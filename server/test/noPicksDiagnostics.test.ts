import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScreeningFunnel,
  dedupeCandidatesByPlayer,
  diagnoseNoPicks,
  orderCandidatesForSelection,
  type ScreeningGates,
} from '../src/llm/fastSlateScreenerTool.js';
import { renderScreenerSummaryBlocks } from '../src/llm/screenerRenderer.js';

function gates(overrides: Partial<ScreeningGates> = {}): ScreeningGates {
  return {
    playerMarketsConsidered: 0,
    noGameHistory: 0,
    insufficientSample: 0,
    insufficientCurrentSample: 0,
    lineOutsideProjection: 0,
    modelUnavailable: 0,
    belowConfidence: 0,
    injuryExcluded: 0,
    injuryExcludedAtRanking: 0,
    duplicatePlayer: 0,
    liveLineRejected: 0,
    playersWithoutSupportedMarkets: 0,
    ...overrides,
  };
}

function row(player: string, team: string, market: string, probability: number) {
  return { player: { name: player, team }, market, model: { probability } };
}

test('a priced candidate keeps its slot ahead of an unpriced higher-probability row', () => {
  const priced = row('Priced Player', 'AAA', 'points', 0.58);
  const unpriced = row('Unpriced Player', 'BBB', 'points', 0.71);
  const ordered = orderCandidatesForSelection([unpriced, priced], {
    isPriced: (candidate) => candidate.player.name === 'Priced Player',
    inLineup: () => false,
    probabilityOf: (candidate) => candidate.model.probability,
  });
  assert.equal(ordered[0].player.name, 'Priced Player', 'a verified offer must rank first');

  const { kept, dropped } = dedupeCandidatesByPlayer(ordered);
  assert.equal(kept.length, 2);
  assert.equal(dropped.length, 0, 'different players must not collapse into one leg');
});

test('de-duplication keeps the priority winner, not the first row seen', () => {
  const unpriced = row('Same Player', 'AAA', 'rebounds', 0.70);
  const priced = row('Same Player', 'AAA', 'points', 0.60);
  const ordered = orderCandidatesForSelection([unpriced, priced], {
    isPriced: (candidate) => candidate.market === 'points',
    inLineup: () => false,
    probabilityOf: (candidate) => candidate.model.probability,
  });
  const { kept, dropped } = dedupeCandidatesByPlayer(ordered);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].market, 'points', 'the player is represented by the priced market');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].market, 'rebounds');
});

test('every considered player-market is accounted for, and a silent drop is detected', () => {
  const reconciled = buildScreeningFunnel(
    gates({
      playerMarketsConsidered: 40,
      noGameHistory: 3,
      insufficientSample: 12,
      insufficientCurrentSample: 2,
      lineOutsideProjection: 5,
      modelUnavailable: 1,
      injuryExcluded: 2,
      belowConfidence: 9,
      injuryExcludedAtRanking: 1,
      duplicatePlayer: 4,
      liveLineRejected: 1,
    }),
    { evaluated: 15, qualified: 12, survivors: 6 },
  );
  // 3 + 12 + 2 + 5 + 1 + 2 = 25 pre-model rejects; 25 + 15 evaluated = 40 considered.
  assert.equal(reconciled.reconciles, true);
  assert.equal(reconciled.discrepancy, 0);
  assert.equal(reconciled.rejected, 3 + 12 + 2 + 5 + 1 + 2 + 9 + 1 + 4 + 1);
  assert.equal(reconciled.survivors, 6);

  const leaky = buildScreeningFunnel(
    gates({ playerMarketsConsidered: 40, insufficientSample: 12 }),
    { evaluated: 15, qualified: 12, survivors: 6 },
  );
  assert.equal(leaky.reconciles, false);
  assert.equal(leaky.discrepancy, 13, '13 unaccounted markets must be visible, not hidden');
});

test('the no-picks diagnosis names the dominant gate and the provider gap', () => {
  const funnel = buildScreeningFunnel(
    gates({ playerMarketsConsidered: 30, insufficientSample: 11, noGameHistory: 2, modelUnavailable: 1 }),
    { evaluated: 16, qualified: 0, survivors: 0 },
  );
  assert.equal(funnel.reconciles, true);
  assert.equal(funnel.dominantGate?.gate, 'insufficientSample');

  const diagnosis = diagnoseNoPicks(funnel, {
    stage: 'NO_QUALIFIED', sport: 'mlb', date: '2026-11-28', minimumSample: 8,
    priceProviderAvailable: false, priceProviderReason: 'SHARPAPI_API_KEY not configured',
  });
  assert.match(diagnosis.message, /no MLB candidate reached the confidence floor/);
  assert.match(diagnosis.message, /sample below the per-sport minimum \(11 of 30/);
  assert.match(diagnosis.message, /Live prices were unavailable \(SHARPAPI_API_KEY not configured\)/);
  assert.equal(diagnosis.dominantGate, 'insufficientSample');
});

test('a zero-pick shortfall renders the newly counted gates', () => {
  const rendered = renderScreenerSummaryBlocks([], 5, {
    minimumSample: 8,
    priceProviderAvailable: false,
    priceProviderReason: 'not configured',
    gates: { lineOutsideProjection: 3, injuryExcludedAtRanking: 2, liveLineRejected: 1 },
  });
  assert.match(rendered, /3 had a model line too far from the player's own projection/);
  assert.match(rendered, /2 were dropped at ranking because the player is out\/inactive/);
  assert.match(rendered, /1 fell below the confidence floor after re-scoring at the live sportsbook line/);
  assert.match(rendered, /Shortfall/);
});
