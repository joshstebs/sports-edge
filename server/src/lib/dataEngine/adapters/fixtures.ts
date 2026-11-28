/**
 * Deterministic fixtures.
 *
 * Every test in this layer runs against these payloads: fixed team names, fixed
 * ids, fixed timestamps. No network, no keys, no clock drift, so a failure is a
 * real regression rather than an outage. The shapes mirror the provider they
 * stand in for, so the mapping code under test is the same code that runs live.
 *
 * These are obviously synthetic ("Fixture Home" / "Fixture Away") and are only
 * ever used with `provenance.fixture = true`, so they can never be mistaken for
 * real odds.
 */

import type { ProviderDescriptor } from '../types.js';

export const FIXTURE_NOW_MS = Date.parse('2026-11-28T18:00:00.000Z');
export const FIXTURE_QUOTE_TIME = '2026-11-28T17:55:00.000Z';

/** A The-Odds-API-shaped `/sports/{key}/odds` payload with two events. */
export function theOddsApiFixture(): unknown {
  return [
    {
      id: 'fixture-event-1',
      sport_key: 'basketball_nba',
      sport_title: 'NBA',
      commence_time: '2026-11-29T00:30:00.000Z',
      home_team: 'Fixture Home',
      away_team: 'Fixture Away',
      bookmakers: [
        {
          key: 'fixturebook',
          title: 'Fixture Book',
          last_update: FIXTURE_QUOTE_TIME,
          markets: [
            {
              key: 'h2h',
              last_update: FIXTURE_QUOTE_TIME,
              outcomes: [
                { name: 'Fixture Home', price: -150 },
                { name: 'Fixture Away', price: 130 },
              ],
            },
            {
              key: 'spreads',
              last_update: FIXTURE_QUOTE_TIME,
              outcomes: [
                { name: 'Fixture Home', price: -110, point: -4.5 },
                { name: 'Fixture Away', price: -110, point: 4.5 },
              ],
            },
            {
              key: 'totals',
              last_update: FIXTURE_QUOTE_TIME,
              outcomes: [
                { name: 'Over', price: -105, point: 219.5 },
                { name: 'Under', price: -115, point: 219.5 },
              ],
            },
          ],
        },
        {
          key: 'fixturebook2',
          title: 'Fixture Book 2',
          last_update: FIXTURE_QUOTE_TIME,
          markets: [
            {
              key: 'h2h',
              last_update: FIXTURE_QUOTE_TIME,
              outcomes: [
                { name: 'Fixture Home', price: -155 },
                { name: 'Fixture Away', price: 135 },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'fixture-event-2',
      sport_key: 'basketball_nba',
      sport_title: 'NBA',
      commence_time: '2026-11-29T02:00:00.000Z',
      home_team: 'Fixture Other Home',
      away_team: 'Fixture Other Away',
      bookmakers: [
        {
          key: 'fixturebook',
          title: 'Fixture Book',
          last_update: FIXTURE_QUOTE_TIME,
          markets: [
            {
              key: 'h2h',
              last_update: FIXTURE_QUOTE_TIME,
              outcomes: [
                { name: 'Fixture Other Home', price: 100 },
                { name: 'Fixture Other Away', price: -120 },
              ],
            },
          ],
        },
      ],
    },
  ];
}

/** A payload with a bookmaker but zero markets — "available with nothing in it". */
export function theOddsApiEmptyBookFixture(): unknown {
  return [
    {
      id: 'fixture-event-empty',
      sport_key: 'basketball_nba',
      commence_time: '2026-11-29T00:30:00.000Z',
      home_team: 'Fixture Home',
      away_team: 'Fixture Away',
      bookmakers: [],
    },
  ];
}

export const FIXTURE_PROVIDER: ProviderDescriptor = {
  id: 'fixture',
  source: 'fixtures.local',
  capabilities: {
    events: true,
    quotes: true,
    playerProps: false,
    playerLines: false,
    liveQuotes: false,
  },
  quoteMaxAgeSeconds: 900,
  requiresCredentials: false,
};

/** A `fetch`-shaped function serving one fixture payload, with call counting. */
export function fixtureFetch(payload: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  const state = { calls: 0 };
  const fn = async (): Promise<Response> => {
    state.calls += 1;
    const status = init.status ?? 200;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
  };
  return { fetch: fn, state };
}

/** A fetch that always fails with a given HTTP status and body. */
export function failingFetch(status: number, body: unknown = { message: 'provider failure' }) {
  const state = { calls: 0 };
  const fn = async (): Promise<Response> => {
    state.calls += 1;
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fn, state };
}

/** A fetch that rejects, as a dead socket would. */
export function throwingFetch(error: Error = new TypeError('fetch failed: ECONNRESET')) {
  const state = { calls: 0 };
  const fn = async (): Promise<Response> => {
    state.calls += 1;
    throw error;
  };
  return { fetch: fn, state };
}
