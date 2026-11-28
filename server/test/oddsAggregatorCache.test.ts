// Regression coverage: an empty odds board from a transient provider outage
// must not be cached. Before the fix, getOdds cached [] for the 60s TTL, so one
// failed pull read as "no odds available" to every later caller inside the TTL.

import assert from 'node:assert/strict';
import test from 'node:test';
import { getOdds, type OddsProviderConfig } from '../src/providers/oddsAggregator.js';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const CONFIG: OddsProviderConfig = {
  theOddsApiKey: 'test-server-only-key',
  sports: ['basketball_nba'],
  markets: ['h2h'],
  regions: ['us'],
  bookmakers: ['pinnacle'],
};

const EVENTS = [{ id: 'g1', sport_key: 'basketball_nba', home_team: 'Celtics', away_team: 'Hawks', commence_time: new Date().toISOString() }];
const ODDS = {
  bookmakers: [{
    key: 'pinnacle',
    last_update: new Date().toISOString(),
    markets: [{ key: 'h2h', outcomes: [{ name: 'Celtics', price: -120 }, { name: 'Hawks', price: 100 }] }],
  }],
};

test('a transient outage is not cached as an empty board', async () => {
  const previousFetch = globalThis.fetch;
  try {
    // Round 1: both providers fail.
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; return new Response('boom', { status: 500 }); }) as typeof fetch;
    const failed = await getOdds(CONFIG);
    assert.deepEqual(failed, []);

    // Round 2: providers recover. The empty board from round 1 must not be
    // served from cache; the network must be hit again and produce data.
    const fetchesAfterOutage = fetches;
    globalThis.fetch = (async (input: any) => {
      fetches++;
      const url = String(input);
      if (url.includes('/events?') && !url.includes('/events/g1')) return jsonResponse(EVENTS);
      if (url.includes('/events/g1/odds')) return jsonResponse(ODDS);
      return new Response('boom', { status: 500 });
    }) as typeof fetch;
    const recovered = await getOdds(CONFIG);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].gameId, 'g1');
    assert.ok(fetches > fetchesAfterOutage, 'recovery must fetch again instead of serving the cached empty board');

    // Round 3: outage again. A non-empty board IS cached, so the cached copy is
    // served instead of an empty one.
    globalThis.fetch = (async () => { fetches++; return new Response('boom', { status: 500 }); }) as typeof fetch;
    const cached = await getOdds(CONFIG);
    assert.equal(cached.length, 1);
    assert.equal(cached[0].gameId, 'g1');
  } finally {
    globalThis.fetch = previousFetch;
  }
});
