import test from 'node:test';
import assert from 'node:assert/strict';

import { createDataEngine, type EngineProvider } from '../src/lib/dataEngine/index.js';
import {
  createTheOddsApiAdapter,
  mapOddsApiEvents,
  THE_ODDS_API_DESCRIPTOR,
  type MappedOddsApi,
} from '../src/lib/dataEngine/adapters/theOddsApi.js';
import {
  FIXTURE_PROVIDER,
  FIXTURE_QUOTE_TIME,
  failingFetch,
  fixtureFetch,
  theOddsApiFixture,
} from '../src/lib/dataEngine/adapters/fixtures.js';
import { ProviderHttp, type LoadedData } from '../src/lib/dataEngine/provider.js';
import { ProviderError } from '../src/lib/dataEngine/errors.js';

const NOW = Date.parse('2026-11-28T18:00:00.000Z');
const RETRIEVED = '2026-11-28T18:00:00.000Z';

function mappedFixture(): MappedOddsApi {
  return mapOddsApiEvents(theOddsApiFixture(), { league: 'nba', retrievedAt: RETRIEVED });
}

function loaded(payload: MappedOddsApi): LoadedData<MappedOddsApi> {
  return {
    data: payload,
    capturedAt: payload.oldestCapturedAt,
    provenance: {
      providerId: 'fixture',
      source: 'fixtures.local',
      observedAt: payload.oldestCapturedAt ?? RETRIEVED,
      retrievedAt: RETRIEVED,
    },
  };
}

/**
 * One engine per test, with a call counter attached to the provider's own
 * loader. Reads go through `h.load`, which is the same function the provider
 * holds, so the counter measures real provider calls.
 */
function harness(
  loader: () => Promise<LoadedData<MappedOddsApi>> = async () => loaded(mappedFixture()),
  opts: { quota?: EngineProvider['quota']; requestRate?: EngineProvider['requestRate']; quoteMaxAgeSeconds?: number } = {},
) {
  let now = NOW;
  let calls = 0;
  const load = async (): Promise<LoadedData<MappedOddsApi>> => {
    calls += 1;
    return loader();
  };
  const provider: EngineProvider = {
    descriptor: {
      ...FIXTURE_PROVIDER,
      ...(opts.quoteMaxAgeSeconds ? { quoteMaxAgeSeconds: opts.quoteMaxAgeSeconds } : {}),
    },
    load,
    ...(opts.quota ? { quota: opts.quota } : {}),
    ...(opts.requestRate ? { requestRate: opts.requestRate } : {}),
  };
  const engine = createDataEngine({ providers: [provider], now: () => now });
  return {
    engine,
    load,
    client: engine.provider(provider.descriptor.id)!,
    count: () => calls,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('the provider payload maps to the shared schema without invention', () => {
  const mapped = mappedFixture();
  assert.equal(mapped.games.length, 2);
  assert.equal(mapped.quotes.length, 10, '8 quotes on the first event, 2 on the second');
  assert.equal(mapped.skipped.length, 0);
  assert.equal(mapped.timestampFallbacks, 0);
  assert.equal(mapped.oldestCapturedAt, FIXTURE_QUOTE_TIME);

  const game = mapped.games[0];
  assert.equal(game.gameId, 'fixture-event-1');
  assert.equal(game.league, 'nba');
  assert.equal(game.sport, 'basketball');
  assert.equal(game.status, 'scheduled');
  assert.equal(game.startsAt, '2026-11-29T00:30:00.000Z');
  assert.equal(game.home.teamId, 'nba:fixture home');
  assert.equal(game.provenance.providerId, 'the-odds-api');

  const firstGame = mapped.quotes.filter((q) => q.gameId === 'fixture-event-1');
  const moneyline = firstGame.filter((q) => q.marketKind === 'moneyline');
  assert.equal(moneyline.length, 4, 'two books quote h2h on the first event');
  assert.ok(moneyline.every((q) => q.line === null), 'moneyline has no line, and null is not 0');

  const totals = firstGame.filter((q) => q.marketKind === 'total');
  assert.deepEqual(totals.map((q) => q.side).sort(), ['over', 'under']);
  assert.ok(totals.every((q) => q.line === 219.5));

  const spread = firstGame.find((q) => q.marketKind === 'spread');
  assert.equal(spread?.line, -4.5);
  assert.equal(spread?.market, 'spread');
});

test('quote ids dedupe within a book and differ across books', () => {
  const mapped = mappedFixture();
  const ids = new Set(mapped.quotes.map((q) => q.quoteId));
  assert.equal(ids.size, mapped.quotes.length);

  const home = mapped.quotes.filter(
    (q) => q.gameId === 'fixture-event-1' && q.market === 'moneyline' && q.side === 'home',
  );
  assert.equal(home.length, 2, 'one home moneyline quote per book');
  assert.notEqual(home[0].quoteId, home[1].quoteId);

  const sameObservationAgain = mapOddsApiEvents(theOddsApiFixture(), { league: 'nba', retrievedAt: RETRIEVED });
  assert.deepEqual(
    sameObservationAgain.quotes.map((q) => q.quoteId),
    mapped.quotes.map((q) => q.quoteId),
    'the same observation must produce the same ids',
  );
});

test('unmappable rows are reported by name, never dropped silently', () => {
  const mapped = mapOddsApiEvents(
    [
      { id: 'missing-commence', home_team: 'A', away_team: 'B' },
      {
        id: 'ok',
        commence_time: '2026-11-29T00:30:00.000Z',
        home_team: 'Fixture Home',
        away_team: 'Fixture Away',
        bookmakers: [
          {
            title: 'B',
            last_update: FIXTURE_QUOTE_TIME,
            markets: [
              { key: 'h2h', last_update: FIXTURE_QUOTE_TIME, outcomes: [{ name: 'Nobody', price: -110 }] },
              { key: 'h2h', last_update: FIXTURE_QUOTE_TIME, outcomes: [{ name: 'Fixture Home', price: 0 }] },
              { key: 'totals', last_update: FIXTURE_QUOTE_TIME, outcomes: [] },
            ],
          },
        ],
      },
    ],
    { league: 'nba', retrievedAt: RETRIEVED },
  );

  assert.equal(mapped.games.length, 1, 'the malformed event is skipped');
  assert.equal(mapped.quotes.length, 0);
  const reasons = mapped.skipped.map((row) => row.reason).join(' | ');
  assert.match(reasons, /commence_time/);
  assert.match(reasons, /matches no team/);
  // A price of 0 is now rejected by the integrity gate with a precise reason
  // rather than the old generic "no usable price".
  assert.match(reasons, /not a plausible American price/);
  assert.match(reasons, /zero outcomes/);
});

test('a provider that omits observation times is counted, not guessed silently', () => {
  const mapped = mapOddsApiEvents(
    [
      {
        id: 'e1',
        commence_time: '2026-11-29T00:30:00.000Z',
        home_team: 'H',
        away_team: 'A',
        bookmakers: [
          { title: 'B', markets: [{ key: 'h2h', outcomes: [{ name: 'H', price: -110 }, { name: 'A', price: -110 }] }] },
        ],
      },
    ],
    { league: 'nba', retrievedAt: RETRIEVED },
  );
  assert.equal(mapped.timestampFallbacks, 1);
  assert.equal(mapped.quotes[0].capturedAt, RETRIEVED);
});

test('a non-array body is invalid payload, not an empty slate', () => {
  assert.throws(
    () => mapOddsApiEvents({ message: 'unexpected' }, { league: 'nba', retrievedAt: RETRIEVED }),
    (err: unknown) => err instanceof ProviderError && err.kind === 'invalid_payload',
  );
});

test('the live adapter maps through the same code and fails closed without a key', async () => {
  const captured: string[] = [];
  const adapter = createTheOddsApiAdapter({
    league: 'mlb',
    apiKey: 'test-key',
    fetchImpl: async (url) => {
      captured.push(url);
      return fixtureFetch(theOddsApiFixture()).fetch();
    },
  });
  const result = await adapter.load();
  assert.equal(captured.length, 1);
  assert.match(captured[0], /baseball_mlb/);
  assert.match(captured[0], /oddsFormat=american/);
  assert.equal(result.data.quotes.length, 10);

  const unconfigured = createTheOddsApiAdapter({ league: 'mlb', apiKey: null });
  await assert.rejects(
    () => unconfigured.load(),
    (err: unknown) => err instanceof ProviderError && err.kind === 'not_configured',
  );
});

test('the pipeline caches a good read and serves it without a second call', async () => {
  const h = harness();
  const first = await h.client.read(h.load, { key: 'nba:slate' });
  assert.equal(first.status, 'valid');
  assert.equal(first.data?.quotes.length, 10);
  assert.equal(h.count(), 1);

  const second = await h.client.read(h.load, { key: 'nba:slate' });
  assert.equal(second.status, 'valid');
  assert.equal(h.count(), 1, 'the cached read must not call the provider');
  assert.equal(second.provenance?.providerId, 'fixture');
});

test('data older than the window is returned as stale, not as current', async () => {
  // Observation captured right now, so age is the clock advance and nothing else.
  const h = harness(
    async () => ({
      ...loaded(mappedFixture()),
      capturedAt: new Date(NOW).toISOString(),
    }),
    { quoteMaxAgeSeconds: 5 },
  );
  const first = await h.client.read(h.load, { key: 'k', ttlMs: 1000, staleMs: 60_000 });
  assert.equal(first.status, 'valid');
  assert.equal(first.freshness.ageSeconds, 0);

  h.advance(10_000);
  const stale = await h.client.read(h.load, { key: 'k', ttlMs: 1000, staleMs: 60_000 });
  assert.equal(stale.status, 'stale');
  assert.ok((stale.freshness.ageSeconds ?? 0) > 5, 'age is measured from the observation, past the window');
  assert.equal(stale.reason, null, 'stale data is labelled by status, not by an error');
  assert.equal(h.count(), 1, 'the stale entry was served instead of a fresh call');
});

test('a "no rows" answer is reported and never cached', async () => {
  const h = harness(async () => {
    throw new ProviderError({ kind: 'no_data', message: 'no quotes offered', providerId: 'fixture' });
  });
  const env = await h.client.read(h.load, { key: 'empty' });
  assert.equal(env.status, 'unavailable');
  assert.equal(env.reason?.code, 'no_data');
  assert.equal(env.data, null);
  assert.equal(h.count(), 1);

  await h.client.read(h.load, { key: 'empty' });
  assert.equal(h.count(), 2, 'the empty answer was not cached, so it was retried');
});

test('a failing provider degrades to a reason code, then the circuit stops the calls', async () => {
  const h = harness(async () => {
    throw new ProviderError({ kind: 'server_error', message: 'upstream 503', providerId: 'fixture' });
  });

  const first = await h.client.read(h.load, { key: 'a' });
  assert.equal(first.status, 'unavailable');
  assert.equal(first.reason?.code, 'provider_error');
  assert.equal(first.reason?.errorKind, 'server_error');
  assert.equal(first.reason?.retryable, true);

  await h.client.read(h.load, { key: 'b' });
  await h.client.read(h.load, { key: 'c' });
  assert.equal(h.count(), 3);

  const tripped = await h.client.read(h.load, { key: 'd' });
  assert.equal(tripped.status, 'unavailable');
  assert.equal(tripped.reason?.code, 'guard_blocked');
  assert.equal(h.count(), 3, 'an open circuit must not spend another request');
  assert.equal(h.client.healthSnapshot().state, 'open');
});

test('the spend guard refuses the call before the provider is contacted', async () => {
  const h = harness(async () => loaded(mappedFixture()), {
    quota: { dailyRequests: 1, dailyCredits: 1, creditsPerRequest: 1 },
  });

  const ok = await h.client.read(h.load, { key: 'q1' });
  assert.equal(ok.status, 'valid');

  const denied = await h.client.read(h.load, { key: 'q2' });
  assert.equal(denied.status, 'unavailable');
  assert.equal(denied.reason?.code, 'quota_exhausted');
  assert.equal(h.count(), 1);
});

test('concurrent identical reads share one provider call and one quota charge', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = harness(
    async () => {
      await gate;
      return loaded(mappedFixture());
    },
    { quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 } },
  );

  const both = Promise.all([
    h.client.read(h.load, { key: 'shared' }),
    h.client.read(h.load, { key: 'shared' }),
  ]);
  release();
  const [a, b] = await both;
  assert.equal(h.count(), 1);
  assert.equal(a.status, 'valid');
  assert.equal(b.status, 'valid');

  const usage = await h.client.quotaSnapshot();
  assert.equal(usage?.usage.requests, 1, 'dedupe must not double-charge the daily budget');
});

test('HTTP failures are classified before any mapping runs', async () => {
  const rateLimited = new ProviderHttp('the-odds-api', { fetchImpl: failingFetch(429).fetch });
  await assert.rejects(
    () => rateLimited.json('https://example.test/odds'),
    (err: unknown) => err instanceof ProviderError && err.kind === 'rate_limited' && err.retryable === true,
  );

  const exhausted = new ProviderHttp('the-odds-api', {
    fetchImpl: failingFetch(401, { error_code: 'REQUEST_LIMIT_REACHED' }).fetch,
  });
  await assert.rejects(
    () => exhausted.json('https://example.test/odds'),
    (err: unknown) => err instanceof ProviderError && err.kind === 'quota_exhausted',
  );

  const badKey = new ProviderHttp('the-odds-api', { fetchImpl: failingFetch(401, { message: 'invalid key' }).fetch });
  await assert.rejects(
    () => badKey.json('https://example.test/odds'),
    (err: unknown) => err instanceof ProviderError && err.kind === 'auth',
  );

  const html = new ProviderHttp('the-odds-api', {
    fetchImpl: async () => new Response('<html>oops</html>', { status: 200 }),
  });
  await assert.rejects(
    () => html.json('https://example.test/odds'),
    (err: unknown) => err instanceof ProviderError && err.kind === 'invalid_payload',
  );

  const empty = new ProviderHttp('the-odds-api', { fetchImpl: async () => new Response('', { status: 200 }) });
  await assert.rejects(
    () => empty.json('https://example.test/odds'),
    (err: unknown) => err instanceof ProviderError && err.kind === 'no_data',
  );
});

test('the health report exposes state, quota and cache without making a call', async () => {
  const h = harness(async () => loaded(mappedFixture()), {
    quota: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 },
    requestRate: { capacity: 2, refillPerSecond: 1 },
  });
  await h.client.read(h.load, { key: 'report' });

  const report = await h.engine.report();
  assert.equal(report.providers.length, 1);
  const provider = report.providers[0];
  assert.equal(provider.providerId, 'fixture');
  assert.equal(provider.state, 'closed');
  assert.equal(provider.successes, 1);
  assert.equal(provider.quota?.usage.requests, 1);
  assert.equal(provider.limiter?.capacity, 2);
  assert.equal(report.cache.entries, 1);
  assert.equal(report.cache.inFlight, 0);
  assert.equal(Date.parse(report.generatedAt), NOW);
});

test('the reference descriptor documents what the provider can and cannot do', () => {
  assert.equal(THE_ODDS_API_DESCRIPTOR.requiresCredentials, true);
  assert.equal(THE_ODDS_API_DESCRIPTOR.capabilities.playerProps, false);
  assert.equal(THE_ODDS_API_DESCRIPTOR.capabilities.quotes, true);
  assert.equal(THE_ODDS_API_DESCRIPTOR.quoteMaxAgeSeconds, 900);
});
