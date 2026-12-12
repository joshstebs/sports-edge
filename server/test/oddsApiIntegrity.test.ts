import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventProps, getGameOdds, getFeaturedOdds, quotaRemaining } from '../src/providers/oddsApi.js';
import { findPlayer } from '../src/providers/espn.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function withOddsKey(run: () => Promise<void>) {
  return async () => {
    const previousKey = process.env.ODDS_API_KEY;
    const previousFetch = globalThis.fetch;
    process.env.ODDS_API_KEY = 'test-server-only-key';
    try {
      await run();
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.ODDS_API_KEY;
      else process.env.ODDS_API_KEY = previousKey;
    }
  };
}

// --- getEventProps: availability must mean "at least one real market" ---------

test('getEventProps treats an object response with no bookmakers as unavailable', withOddsKey(async () => {
  // The Odds API event-odds endpoint returns a single OBJECT. An empty
  // bookmakers array must read as unavailable, never available with zero markets.
  globalThis.fetch = (async () =>
    jsonResponse({ id: 'ev1', sport_key: 'basketball_nba', home_team: 'Celtics', away_team: 'Lakers', bookmakers: [] })) as typeof fetch;
  const result = await getEventProps('basketball_nba', 'ev1');
  assert.equal(result.available, false);
  assert.match(result.reason ?? '', /no prop markets/i);
}));

test('getEventProps treats a bookmaker with an empty markets array as unavailable', withOddsKey(async () => {
  globalThis.fetch = (async () =>
    jsonResponse({
      id: 'ev1',
      bookmakers: [{ key: 'draftkings', title: 'DraftKings', markets: [] }],
    })) as typeof fetch;
  const result = await getEventProps('basketball_nba', 'ev1');
  assert.equal(result.available, false);
  assert.match(result.reason ?? '', /no prop markets/i);
}));

test('getEventProps skips bookmakers with no markets and uses one that has markets', withOddsKey(async () => {
  globalThis.fetch = (async () =>
    jsonResponse({
      id: 'ev1',
      bookmakers: [
        { key: 'empty', title: 'EmptyBook', markets: [] },
        {
          key: 'draftkings',
          title: 'DraftKings',
          markets: [{ key: 'batter_hits', outcomes: [{ name: 'Over', point: 1.5, price: -120 }, { name: 'Under', point: 1.5, price: 100 }] }],
        },
      ],
    })) as typeof fetch;
  const result = await getEventProps('baseball_mlb', 'ev1');
  assert.equal(result.available, true);
  assert.match(result.reason ?? '', /DraftKings/);
  assert.equal(result.markets?.[0].key, 'batter_hits');
  assert.equal(result.markets?.[0].outcomes[0].price, -120);
}));

test('getEventProps treats a malformed bookmakers payload as unavailable', withOddsKey(async () => {
  globalThis.fetch = (async () =>
    jsonResponse({ id: 'ev1', bookmakers: 'not-a-list' })) as typeof fetch;
  const result = await getEventProps('basketball_nba', 'ev1');
  assert.equal(result.available, false);
  assert.match(result.reason ?? '', /no prop markets/i);
}));

// --- NHL sport key ------------------------------------------------------------

const NHL_EVENTS = [
  {
    id: 'ev-nhl-1',
    sport_key: 'icehockey_nhl',
    sport_title: 'NHL',
    home_team: 'Detroit Red Wings',
    away_team: 'Toronto Maple Leafs',
    commence_time: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
    bookmakers: [
      {
        key: 'draftkings',
        title: 'DraftKings',
        last_update: new Date().toISOString(),
        markets: [
          { key: 'h2h', outcomes: [{ name: 'Detroit Red Wings', price: 130 }, { name: 'Toronto Maple Leafs', price: -150 }] },
          { key: 'spreads', outcomes: [{ name: 'Detroit Red Wings', price: -110, point: 1.5 }, { name: 'Toronto Maple Leafs', price: -110, point: -1.5 }] },
          { key: 'totals', outcomes: [{ name: 'Over', price: -115, point: 6.5 }, { name: 'Under', price: -105, point: 6.5 }] },
        ],
      },
    ],
  },
];

test('getGameOdds maps the NHL to the real Odds API sport key instead of a guaranteed 404', withOddsKey(async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    urls.push(String(input));
    return jsonResponse({ message: 'Sport icehockey_nhl is not found' }, 404);
  }) as typeof fetch;
  const result = await getGameOdds('Toronto Maple Leafs', 'Detroit Red Wings', 'nhl');
  assert.equal(result.available, false);
  // The request must use the Odds API's real NHL key, not the bare league code.
  assert.match(urls[0], /\/sports\/icehockey_nhl\/odds\//);
}));

test('getGameOdds retrieves and parses realistic NHL odds end to end', withOddsKey(async () => {
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/events/') && url.includes('/odds/')) {
      // NHL prop keys are not batter markets; a 400 here is the honest answer.
      return jsonResponse({ error_code: 'INVALID_MARKET', message: 'Invalid market' }, 400);
    }
    return jsonResponse(NHL_EVENTS);
  }) as typeof fetch;
  const result = await getGameOdds('Toronto Maple Leafs', 'Detroit Red Wings', 'nhl');
  assert.equal(result.available, true);
  assert.equal(result.sport, 'icehockey_nhl');
  assert.equal(result.event?.home, 'Detroit Red Wings');
  assert.equal(result.event?.away, 'Toronto Maple Leafs');
  const h2h = result.markets?.h2h ?? [];
  assert.equal(h2h.length, 2);
  assert.deepEqual(h2h.map((o: any) => o.teamSide).sort(), ['away', 'home']);
  assert.equal(h2h.find((o: any) => o.teamSide === 'home').price, 130);
  assert.equal(h2h.find((o: any) => o.teamSide === 'home').impliedProbPct, 43.5);
  assert.equal(h2h.find((o: any) => o.teamSide === 'away').impliedProbPct, 60);
  const spreads = result.markets?.spreads ?? [];
  assert.equal(spreads[0].point, 1.5);
  const totals = result.markets?.totals ?? [];
  assert.equal(totals.find((o: any) => o.name === 'Over').point, 6.5);
  assert.equal(totals.find((o: any) => o.name === 'Over').price, -115);
  // Props are a separate call; an unsupported-market answer must read as
  // unavailable, never as fake data.
  assert.equal(result.props?.available, false);
}));

// --- 401 handling: invalid key vs quota exhaustion -----------------------------

test('an invalid-key 401 backs off briefly instead of disabling the provider until restart', withOddsKey(async () => {
  globalThis.fetch = (async () =>
    jsonResponse({ message: 'Invalid or missing API key.' }, 401)) as typeof fetch;
  const failed = await getFeaturedOdds('nba');
  assert.equal(failed.available, false);
  assert.match(failed.reason ?? '', /HTTP 401/);
  // A bad key must NOT be recorded as permanent quota exhaustion.
  assert.notEqual(quotaRemaining(), 0);

  // After the short backoff the provider must call again and recover.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    globalThis.fetch = (async () =>
      jsonResponse([{ id: 'ev1', home_team: 'Celtics', away_team: 'Lakers', commence_time: new Date().toISOString(), bookmakers: [] }], 200, { 'x-requests-remaining': '250' })) as typeof fetch;
    const recovered = await getFeaturedOdds('nba');
    assert.equal(recovered.available, true);
    assert.equal(quotaRemaining(), 250);
  } finally {
    Date.now = realNow;
  }
}));

test('a quota-exhaustion 401 still records the quota as exhausted', withOddsKey(async () => {
  // Jump past the backoff the preceding invalid-key test left behind.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    globalThis.fetch = (async () =>
      jsonResponse({ message: 'Usage quota reached for this plan.' }, 401)) as typeof fetch;
    await getFeaturedOdds('nba');
    assert.equal(quotaRemaining(), 0);
  } finally {
    Date.now = realNow;
  }
}));

// --- espn.findPlayer: unavailable vs inconclusive vs genuine miss --------------

function stubEspn(rosters: Record<string, 'ok' | 'fail'>) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/roster')) {
      const teamId = url.split('/teams/')[1]?.split('/')[0] ?? '';
      if (rosters[teamId] === 'fail') return new Response('Server Error', { status: 503 });
      return jsonResponse({ athletes: [
        { id: 'a1', displayName: teamId === 'n1' ? 'Fixture Netminder' : 'Fixture Skater', position: { abbreviation: 'C' } },
      ] });
    }
    if (url.includes('/teams')) {
      const teamIds = Object.keys(rosters);
      return jsonResponse({ sports: [{ leagues: [{ teams: teamIds.map((id) => ({ team: { id, displayName: `Team ${id}`, abbreviation: id.toUpperCase() } })) }] }] });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;
  return () => { globalThis.fetch = previousFetch; };
}

test('findPlayer reports a full roster outage as unavailable data, not a miss', async () => {
  const restore = stubEspn({ n1: 'fail', n2: 'fail' });
  try {
    const result = await findPlayer('Fixture Player', 'hockey/nhl');
    assert.equal(result.available, false);
    assert.equal(result.inconclusive, true);
    assert.match(result.reason ?? '', /roster data unavailable/i);
    assert.match(result.reason ?? '', /0 of 2/);
    assert.equal(result.coverage?.succeeded, 0);
    assert.equal(result.coverage?.failed, 2);
  } finally {
    restore();
  }
});

test('findPlayer returns an inconclusive lookup when coverage is incomplete', async () => {
  const restore = stubEspn({ n1: 'fail', n2: 'ok' });
  try {
    const result = await findPlayer('Nobody Real', 'hockey/nhl');
    assert.equal(result.available, false);
    assert.equal(result.inconclusive, true);
    assert.match(result.reason ?? '', /inconclusive/i);
    assert.match(result.reason ?? '', /1 of 2 team rosters/);
    assert.equal(result.coverage?.succeeded, 1);
    assert.equal(result.coverage?.failed, 1);
  } finally {
    restore();
  }
});

test('findPlayer succeeds despite a partial roster outage', async () => {
  const restore = stubEspn({ n1: 'fail', n2: 'ok' });
  try {
    // One team's roster is down; the player sits on the team that answered.
    const result = await findPlayer('Fixture Skater', 'hockey/nhl');
    assert.equal(result.available, true);
    assert.equal(result.player?.displayName, 'Fixture Skater');
    assert.equal(result.coverage?.succeeded, 1);
    assert.equal(result.coverage?.failed, 1);
  } finally {
    restore();
  }
});

test('findPlayer still reports a genuine miss when all rosters loaded', async () => {
  const restore = stubEspn({ n1: 'ok', n2: 'ok' });
  try {
    const result = await findPlayer('Nobody Real', 'hockey/nhl');
    assert.equal(result.available, false);
    assert.equal(result.inconclusive, undefined);
    assert.match(result.reason ?? '', /no "Nobody Real" found/);
    assert.match(result.reason ?? '', /2 of 2 team rosters fetched/);
    assert.equal(result.coverage?.succeeded, 2);
  } finally {
    restore();
  }
});
