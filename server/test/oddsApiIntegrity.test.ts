import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventProps, getGameOdds } from '../src/providers/oddsApi.js';
import { findPlayer } from '../src/providers/espn.js';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// --- oddsApi.getEventProps ---------------------------------------------------

test('getEventProps treats an object response with no bookmakers as unavailable', async () => {
  // The Odds API event-odds endpoint returns a single OBJECT. Before this
  // regression test, an object with an empty bookmakers array returned
  // available:true with zero markets.
  const previousKey = process.env.ODDS_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.ODDS_API_KEY = 'test-server-only-key';
  globalThis.fetch = (async () =>
    jsonResponse({ id: 'ev1', sport_key: 'basketball_nba', home_team: 'Celtics', away_team: 'Lakers', bookmakers: [] })) as typeof fetch;
  try {
    const result = await getEventProps('basketball_nba', 'ev1');
    assert.equal(result.available, false);
    assert.match(result.reason ?? '', /no prop markets/i);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.ODDS_API_KEY;
    else process.env.ODDS_API_KEY = previousKey;
  }
});

test('getEventProps maps props from a real bookmaker payload', async () => {
  const previousKey = process.env.ODDS_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.ODDS_API_KEY = 'test-server-only-key';
  globalThis.fetch = (async () =>
    jsonResponse({
      id: 'ev1',
      bookmakers: [
        {
          title: 'DraftKings',
          markets: [
            { key: 'batter_hits', outcomes: [{ name: 'Over', point: 1.5, price: -120 }, { name: 'Under', point: 1.5, price: 100 }] },
          ],
        },
      ],
    })) as typeof fetch;
  try {
    const result = await getEventProps('baseball_mlb', 'ev1');
    assert.equal(result.available, true);
    assert.match(result.reason ?? '', /DraftKings/);
    assert.equal(result.markets?.[0].key, 'batter_hits');
    assert.equal(result.markets?.[0].outcomes[0].price, -120);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.ODDS_API_KEY;
    else process.env.ODDS_API_KEY = previousKey;
  }
});

// --- oddsApi NHL sport key ---------------------------------------------------

test('getGameOdds maps the NHL to the real Odds API sport key instead of a guaranteed 404', async () => {
  const previousKey = process.env.ODDS_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.ODDS_API_KEY = 'test-server-only-key';
  const urls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    urls.push(String(input));
    return jsonResponse({ message: 'Sport icehockey_nhl is not found' }, 404);
  }) as typeof fetch;
  try {
    const result = await getGameOdds('Raptors', 'Celtics', 'nhl');
    assert.equal(result.available, false);
    // The request must use the Odds API's real NHL key, not the bare league code.
    assert.match(urls[0], /\/sports\/icehockey_nhl\/odds\//);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.ODDS_API_KEY;
    else process.env.ODDS_API_KEY = previousKey;
  }
});

// --- espn.findPlayer: unavailable vs not-found --------------------------------

function stubEspn(teamIds: string[], rosterStatus: 'ok' | 'fail') {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/roster')) {
      if (rosterStatus === 'fail') return new Response('Server Error', { status: 503 });
      const teamId = url.split('/teams/')[1]?.split('/')[0] ?? '';
      return jsonResponse({ athletes: [
        { id: 'a1', displayName: teamId === 'n1' ? 'Fixture Netminder' : 'Fixture Skater', position: { abbreviation: 'C' } },
      ] });
    }
    if (url.includes('/teams')) {
      return jsonResponse({ sports: [{ leagues: [{ teams: teamIds.map((id) => ({ team: { id, displayName: `Team ${id}`, abbreviation: id.toUpperCase() } })) }] }] });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;
  return () => { globalThis.fetch = previousFetch; };
}

test('findPlayer distinguishes unavailable rosters from a genuine miss', async () => {
  const restore = stubEspn(['n1', 'n2'], 'fail');
  try {
    const result = await findPlayer('Fixture Player', 'hockey/nhl');
    assert.equal(result.available, false);
    assert.match(result.reason ?? '', /roster data unavailable/i);
    assert.match(result.reason ?? '', /0 of 2/);
    assert.equal(result.coverage?.succeeded, 0);
    assert.equal(result.coverage?.failed, 2);
  } finally {
    restore();
  }
});

test('findPlayer still reports a genuine miss when rosters loaded', async () => {
  const restore = stubEspn(['n1', 'n2'], 'ok');
  try {
    const result = await findPlayer('Nobody Real', 'hockey/nhl');
    assert.equal(result.available, false);
    assert.match(result.reason ?? '', /no "Nobody Real" found/);
    assert.match(result.reason ?? '', /2 of 2 team rosters fetched/);
    assert.equal(result.coverage?.succeeded, 2);
  } finally {
    restore();
  }
});

test('findPlayer succeeds despite a partial roster outage', async () => {
  const restore = stubEspn(['n1', 'n2'], 'ok');
  try {
    const result = await findPlayer('Fixture Netminder', 'hockey/nhl');
    assert.equal(result.available, true);
    assert.equal(result.player?.displayName, 'Fixture Netminder');
  } finally {
    restore();
  }
});
