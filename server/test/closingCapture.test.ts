import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sportsedge-closing-'));
process.env.SPORTS_EDGE_DATA_DIR = dataDir;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const { closingProviderMarketKey, findClosingMarket, verifiedClosingSnapshot } = await import('../src/lib/closingMarket.js');
const { captureClosingLines, computeCalibration, nextClosingCaptureDelayMs, resolveClosingEvent } = await import('../src/lib/clvTracker.js');
const { fetchTheOddsAPI, normalizeMarketName } = await import('../src/providers/oddsAggregator.js');
const store = await import('../src/lib/predictionStore.js');
const { recordVerifiedClosingOdds } = await import('../src/lib/closingOdds.js');

const torontoDate = (ms: number) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(ms));

function prediction(overrides: Record<string, unknown> = {}): any {
  return {
    prediction_id: 'p1', timestamp: new Date(Date.now() - 3_600_000).toISOString(),
    sport: 'NBA', matchup: 'Hawks vs Celtics', bet_type: 'PROP', status: 'pending',
    gameDate: torontoDate(Date.now() + 600_000), gameStartTime: null, event_id: null,
    legs: [{
      leg_name: 'Joe Test Over 24.5 Points', player_name: 'Joe Test', target_line: '24.5',
      model_probability: 0.6, implied_odds: 110, market: 'points', side: 'over', line: 24.5,
    }],
    ...overrides,
  };
}

async function writePredictions(predictions: any[]) {
  await fs.writeFile(path.join(dataDir, 'predictions.json'), JSON.stringify({ predictions }));
}

function game(overrides: Record<string, unknown> = {}): any {
  return {
    gameId: 'evt1', sport: 'basketball_nba', homeTeam: 'Boston Celtics', awayTeam: 'Atlanta Hawks',
    startTime: new Date(Date.now() + 600_000).toISOString(), moneyline: { home: -120, away: 100 },
    spread: { line: 0, homeOdds: -110, awayOdds: -110 }, total: { line: 220, over: -110, under: -110 },
    playerProps: [], books: ['pinnacle'], lastUpdated: new Date().toISOString(), ...overrides,
  };
}

test('invalid, non-finite and inverted windows fail closed', async () => {
  const quoteGame = { playerProps: [{ playerName: 'Joe Test', sport: 'nba', gameId: 'e', bestLines: {}, markets: [{
    market: 'points', side: 'over' as const, line: 24.5, odds: -110, book: 'pinnacle',
    lastUpdated: new Date().toISOString(),
  }] }] };
  const selection = { player: 'Joe Test', market: 'points', side: 'over' as const, line: 24.5, sport: 'nba' };
  for (const window of [
    { from: Number.NaN, through: 1 }, { from: 0, through: Number.POSITIVE_INFINITY },
    { from: 2, through: 1 }, { from: Number.NEGATIVE_INFINITY, through: 1 },
  ]) assert.equal(findClosingMarket(quoteGame as any, selection, window), null);

  let fetches = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => { fetches++; return new Response('[]'); }) as typeof fetch;
  try {
    const result = await fetchTheOddsAPI({
      theOddsApiKey: 'test', sports: ['basketball_nba'], markets: ['player_points'], regions: ['us'],
      bookmakers: ['pinnacle'], eventWindow: { from: 2, through: 1 },
    });
    assert.deepEqual(result, []);
    assert.equal(fetches, 0);
  } finally { globalThis.fetch = previous; }
});

test('market mappings cover supported sports and reject unsupported keys', () => {
  assert.equal(closingProviderMarketKey('totalBases', 'mlb'), 'batter_total_bases');
  assert.equal(closingProviderMarketKey('points', 'nba'), 'player_points');
  assert.equal(closingProviderMarketKey('player_points', 'nba'), 'player_points');
  assert.equal(closingProviderMarketKey('passingYards', 'nfl'), 'player_pass_yds');
  assert.equal(closingProviderMarketKey('shotsOnGoal', 'nhl'), 'player_shots_on_goal');
  assert.equal(closingProviderMarketKey('hockeyPoints', 'nhl'), 'player_points');
  assert.equal(closingProviderMarketKey('points', 'nhl'), 'player_points');
  assert.equal(closingProviderMarketKey('inventedMarket', 'nba'), null);
  assert.equal(normalizeMarketName('batter_total_bases', 'baseball_mlb'), 'totalBases');
  assert.equal(normalizeMarketName('player_pass_yds', 'americanfootball_nfl'), 'passingYards');
  assert.equal(normalizeMarketName('player_shots_on_goal', 'icehockey_nhl'), 'shotsOnGoal');
});

test('legacy date-only identity is unique, Toronto based and never uses gamePk', () => {
  const start = Date.parse('2026-08-20T03:00:00Z'); // Aug 20 UTC, Aug 19 Toronto
  const now = start - 30 * 60_000;
  const candidate = game({ startTime: new Date(start).toISOString() });
  assert.equal(resolveClosingEvent(prediction({ gameDate: '2026-08-19' }), [candidate], now, 3_600_000)?.gameId, 'evt1');
  assert.equal(resolveClosingEvent(prediction({ gameDate: '2026-08-20' }), [candidate], now, 3_600_000), null);
  const doubleheader = [candidate, game({ gameId: 'evt2', startTime: new Date(start + 1_800_000).toISOString() })];
  assert.equal(resolveClosingEvent(prediction({ gameDate: '2026-08-19' }), doubleheader, now, 3_600_000), null);
  assert.equal(resolveClosingEvent(prediction({ gameDate: '2026-08-19', event_id: 'evt2' }), doubleheader, now, 3_600_000)?.gameId, 'evt2');
  assert.equal(resolveClosingEvent(
    prediction({ gameDate: '2026-08-19', matchup: 'Lakers vs Knicks', gamePk: 123 }),
    [game({ gameId: '123', startTime: new Date(start).toISOString() })], now, 3_600_000,
  ), null);
});

test('exact start time is stored separately and date-only starts are rejected', () => {
  const exact = store.normalizePrediction({
    sport: 'NBA', matchup: 'Hawks vs Celtics', game_date: '2026-08-19',
    commence_time: '2026-08-19T23:30:00-04:00',
    legs: [{ leg_name: 'Joe Test', target_line: '24.5', market: 'points', side: 'over', line: 24.5 }],
  });
  assert.equal(exact.gameDate, '2026-08-19');
  assert.equal(exact.gameStartTime, '2026-08-20T03:30:00.000Z');
  const dateOnly = store.normalizePrediction({
    sport: 'NBA', matchup: 'Hawks vs Celtics', game_date: '2026-08-19', start_time: '2026-08-19',
    legs: [{ leg_name: 'Joe Test', target_line: '24.5', market: 'points', side: 'over', line: 24.5 }],
  });
  assert.equal(dateOnly.gameStartTime, null);
});

test('scheduler delay respects window, freshness and grace expiry', () => {
  const now = Date.parse('2026-08-19T22:00:00Z');
  const future = prediction({ gameStartTime: new Date(now + 2 * 3_600_000).toISOString() });
  assert.equal(nextClosingCaptureDelayMs([future], now, { captureWindowMinutes: 60, minUpdateIntervalMinutes: 5 }), 3_600_000);
  const due = prediction({ gameStartTime: new Date(now + 30 * 60_000).toISOString() });
  assert.equal(nextClosingCaptureDelayMs([due], now, { captureWindowMinutes: 60, minUpdateIntervalMinutes: 5 }), 0);
  const fresh = prediction({
    gameStartTime: new Date(now + 30 * 60_000).toISOString(),
    legs: [{ ...prediction().legs[0], closing_odds: -110, closing_odds_source: 'book',
      closing_odds_at: new Date(now - 60_000).toISOString(), clv_captured_at: new Date(now - 60_000).toISOString() }],
  });
  assert.equal(nextClosingCaptureDelayMs([fresh], now, { captureWindowMinutes: 60, minUpdateIntervalMinutes: 5 }), 240_000);
  const stale = prediction({ gameStartTime: new Date(now - 16 * 60_000).toISOString() });
  assert.equal(nextClosingCaptureDelayMs([stale], now, { captureWindowMinutes: 60, minUpdateIntervalMinutes: 5 }), null);
  assert.equal(nextClosingCaptureDelayMs([due], Number.NaN), null);
});

test('capture updates to latest pregame quote, ignores post-start and is idempotent when fresh', async () => {
  const start = Date.now() + 10 * 60_000;
  const existingAt = new Date(Date.now() - 20 * 60_000).toISOString();
  await writePredictions([prediction({
    gameDate: torontoDate(start),
    legs: [{ ...prediction().legs[0], closing_odds: 100, closing_odds_source: 'The Odds API: pinnacle',
      closing_odds_at: existingAt, clv_captured_at: existingAt }],
  })]);
  let quoteAt = Date.now() - 60_000;
  let quoteOdds = -120;
  let fetches = 0;
  const urls: string[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    fetches++;
    const url = String(input);
    urls.push(url);
    if (url.includes('/events?')) {
      return Response.json([{ id: 'evt1', sport_key: 'basketball_nba', home_team: 'Boston Celtics',
        away_team: 'Atlanta Hawks', commence_time: new Date(start).toISOString() }]);
    }
    return Response.json({ bookmakers: [{ key: 'pinnacle', last_update: new Date(quoteAt).toISOString(), markets: [
      { key: 'player_points', last_update: new Date(quoteAt).toISOString(), outcomes: [
        { name: 'Over', description: 'Joe Test', point: 24.5, price: quoteOdds },
        { name: 'Under', description: 'Joe Test', point: 24.5, price: -110 },
      ] },
      { key: 'player_points', last_update: new Date(start + 1000).toISOString(), outcomes: [
        { name: 'Over', description: 'Joe Test', point: 24.5, price: -200 },
      ] },
    ] }] });
  }) as typeof fetch;
  const config = { oddsApiKey: 'test', sports: ['basketball_nba'], captureWindowMinutes: 60,
    minSampleForCalibration: 1, minUpdateIntervalMinutes: 5, maxProviderRequests: 10, quotaReserve: 0 };
  try {
    const captured = await captureClosingLines(config);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].closingOdds, -120);
    assert.ok(urls.some(url => url.includes('markets=player_points')));
    let stored = (await store.getAllPredictions())[0];
    assert.equal(stored.gameStartTime, new Date(start).toISOString());
    assert.equal(stored.legs[0].closing_odds, -120);

    const fetchesAfterCapture = fetches;
    assert.deepEqual(await captureClosingLines(config), []);
    assert.equal(fetches, fetchesAfterCapture, 'fresh snapshot must not burn provider quota');

    // Make the attempt stale, then offer an older quote: monotonicity keeps -120.
    stored.legs[0].clv_captured_at = new Date(Date.now() - 10 * 60_000).toISOString();
    await writePredictions([stored]);
    quoteAt = Date.now() - 5 * 60_000;
    quoteOdds = -105;
    assert.deepEqual(await captureClosingLines(config), []);
    stored = (await store.getAllPredictions())[0];
    assert.equal(stored.legs[0].closing_odds, -120);
  } finally { globalThis.fetch = previous; }
});

test('provider quota safeguards cap requests, dedupe and stop on reserve or 429', async () => {
  const previous = globalThis.fetch;
  try {
    let fetches = 0;
    globalThis.fetch = (async (input: any) => {
      fetches++;
      const url = String(input);
      if (url.includes('/events?')) {
        return Response.json([1, 2, 3].map(i => ({ id: `e${i}`, sport_key: 'basketball_nba',
          home_team: 'Celtics', away_team: 'Hawks', commence_time: new Date(Date.now() + i * 60_000).toISOString() })));
      }
      return Response.json({ bookmakers: [] });
    }) as typeof fetch;
    await fetchTheOddsAPI({ theOddsApiKey: 'test', sports: ['basketball_nba', 'basketball_nba'],
      markets: ['player_points', 'player_points'], regions: ['us'], bookmakers: ['pinnacle'], maxRequests: 2, quotaReserve: 0 });
    assert.equal(fetches, 2);

    fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return new Response(JSON.stringify([{ id: 'e1', sport_key: 'basketball_nba', home_team: 'Celtics',
        away_team: 'Hawks', commence_time: new Date(Date.now() + 60_000).toISOString() }]),
        { headers: { 'content-type': 'application/json', 'x-requests-remaining': '50' } });
    }) as typeof fetch;
    await fetchTheOddsAPI({ theOddsApiKey: 'test', sports: ['basketball_nba'], markets: ['player_points'],
      regions: ['us'], bookmakers: ['pinnacle'], maxRequests: 10, quotaReserve: 50 });
    assert.equal(fetches, 1);

    fetches = 0;
    globalThis.fetch = (async () => { fetches++; return new Response('quota', { status: 429 }); }) as typeof fetch;
    await fetchTheOddsAPI({ theOddsApiKey: 'test', sports: ['basketball_nba', 'baseball_mlb'],
      markets: ['player_points'], regions: ['us'], bookmakers: ['pinnacle'], maxRequests: 10, quotaReserve: 0 });
    assert.equal(fetches, 1);
  } finally { globalThis.fetch = previous; }
});

test('calibration excludes missing and unverified closing prices from CLV denominators', async () => {
  const start = '2026-08-19T23:30:00.000Z';
  const baseLeg = { ...prediction().legs[0], outcome: 'won' };
  const legs = [
    { ...baseLeg, closing_odds: -120, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:20:00Z', clv_percent: 999 },
    { ...baseLeg, outcome: 'lost', closing_odds: 130, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:20:00Z' },
    { ...baseLeg, closing_odds: -200 },
    { ...baseLeg, closing_odds: -200, closing_odds_source: 'book' },
    { ...baseLeg, closing_odds: -200, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:30:00Z' },
  ];
  await writePredictions([prediction({ status: 'evaluated', gameStartTime: start, legs })]);
  const result = await computeCalibration({ sports: ['basketball_nba'], captureWindowMinutes: 60, minSampleForCalibration: 1 });
  assert.equal(result.length, 1);
  assert.equal(result[0].overall.totalSample, 5);
  assert.equal(result[0].overall.overallClvSampleSize, 2);
  assert.equal(result[0].overall.overallClvBeatRate, 50);
  assert.ok(result[0].overall.overallAvgClvPercent < 10, 'stored clv_percent must not be trusted');
  assert.equal(result[0].buckets[0].clvSampleSize, 2);
});

test('verified snapshot requires provenance, timestamp and strictly pregame capture', () => {
  const start = Date.parse('2026-08-19T23:30:00Z');
  assert.ok(verifiedClosingSnapshot({ closing_odds: -110, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:29:59Z' }, start));
  for (const leg of [
    { closing_odds: -110 },
    { closing_odds: -110, closing_odds_source: 'book' },
    { closing_odds: -110, closing_odds_at: '2026-08-19T23:29:59Z' },
    { closing_odds: -110, closing_odds_source: 'book', closing_odds_at: 'not-a-date' },
    { closing_odds: -110, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:30:00Z' },
    { closing_odds: 1.91, closing_odds_source: 'book', closing_odds_at: '2026-08-19T23:29:59Z' },
  ]) assert.equal(verifiedClosingSnapshot(leg, start), null);
});

test('concurrent closing merges preserve other legs and unrelated fields', async () => {
  const p = prediction({ legs: [prediction().legs[0], { ...prediction().legs[0], leg_name: 'Other' }] });
  await writePredictions([p]);
  const snapshot = (legIndex: number, odds: number) => ({
    legIndex, closing_odds: odds, closing_implied: 0.52, closing_odds_source: 'book',
    closing_odds_at: new Date().toISOString(), clv_percent: 1, beat_closing: true,
    clv_captured_at: new Date().toISOString(),
  });
  await Promise.all([
    store.mergeClosingSnapshots('p1', [snapshot(0, -110)]),
    store.mergeClosingSnapshots('p1', [snapshot(1, -115)]),
    store.updatePrediction('p1', { evaluationNote: 'concurrent note' }),
  ]);
  const stored = (await store.getAllPredictions())[0];
  assert.equal(stored.legs[0].closing_odds, -110);
  assert.equal(stored.legs[1].closing_odds, -115);
  assert.equal(stored.evaluationNote, 'concurrent note');
});

test('manual closing odds reject invalid, post-start and stale snapshots', async () => {
  const start = Date.now() + 10 * 60_000;
  await writePredictions([prediction({ gameStartTime: new Date(start).toISOString() })]);
  await assert.rejects(recordVerifiedClosingOdds({ predictionId: 'p1', legIndex: 0, odds: -110, source: 'book' }), /capturedAt/);
  await assert.rejects(recordVerifiedClosingOdds({ predictionId: 'p1', legIndex: 0, odds: -110, source: 'book',
    capturedAt: new Date(start).toISOString() }), /before the event start/);
  const accepted = await recordVerifiedClosingOdds({ predictionId: 'p1', legIndex: 0, odds: -115, source: 'book',
    capturedAt: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(accepted.closingOdds, -115);
  await assert.rejects(recordVerifiedClosingOdds({ predictionId: 'p1', legIndex: 0, odds: -105, source: 'book',
    capturedAt: new Date(Date.now() - 120_000).toISOString() }), /newer/);
});
