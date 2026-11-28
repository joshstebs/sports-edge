// Regression coverage for the SportsGameOdds request timeout.
//
// The provider previously aborted each request after 5s. A slow-but-valid
// first response (the provider's own docs say a full walk takes 10-30s) was
// dropped and the code failed over to the next key, spending a second request
// for data it was about to receive. The timeout is now 10s: same request
// count, more patience, no extra API spending.

import assert from 'node:assert/strict';
import test from 'node:test';
import { getSgoFeaturedOdds } from '../src/providers/sportsGameOdds.js';

function sgoEvent(id: string, away: string, home: string) {
  return {
    eventID: id,
    leagueID: 'NBA',
    status: { started: false, completed: false, live: false, startsAt: '2026-08-23T00:00:00Z' },
    teams: { home: { names: { long: home, short: home } }, away: { names: { long: away, short: away } } },
    odds: {
      'points-home-game-ml-home': { bookOdds: -110, fairOdds: -108 },
      'points-away-game-ml-away': { bookOdds: '+105', fairOdds: 103 },
    },
  };
}

test('a slow-but-valid SportsGameOdds response completes instead of being abandoned at 5s', async () => {
  const previousKey = process.env.SPORTSGAMEODDS_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.SPORTSGAMEODDS_API_KEY = 'test-server-only-key';
  globalThis.fetch = (async (_input: any, init: any) => {
    const signal: AbortSignal | undefined = init?.signal;
    const slow = new Promise<Response>((resolve) => setTimeout(() => {
      resolve(new Response(JSON.stringify({ data: [sgoEvent('g1', 'Lakers', 'Celtics')], nextCursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    }, 6000));
    if (!signal) return slow;
    // Honour the caller's timeout so the test mirrors real behaviour.
    return Promise.race([
      slow,
      new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'TimeoutError')))),
    ]);
  }) as typeof fetch;

  try {
    const result = await getSgoFeaturedOdds('nba');
    assert.equal(result.available, true, `expected the 6s response to complete, got: ${result.reason ?? ''}`);
    assert.equal(result.event?.id, 'g1');
    assert.equal(typeof result.markets?.h2h?.[0]?.bookOdds, 'number');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.SPORTSGAMEODDS_API_KEY;
    else process.env.SPORTSGAMEODDS_API_KEY = previousKey;
  }
});
