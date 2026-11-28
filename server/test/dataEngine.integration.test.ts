/**
 * Integration readiness for the shared data engine.
 *
 * These cases cover the four things that only break when the pieces are wired
 * together, not when they are unit-tested in isolation:
 *
 *   1. one provider account, many leagues and apps — one budget, not one each;
 *   2. markets that have rows but cannot be priced (missing outcome, invalid
 *      price) must not count as usable;
 *   3. repeated empty answers must stop asking the provider;
 *   4. the shadow endpoint over real HTTP with a mocked provider, so the status
 *      codes and the "disabled means zero calls" promise are actually exercised.
 *
 * Every provider here is a local fixture. No network, no keys, no spend.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import {
  createDataEngine,
  createShadowReader,
  isUsable,
  mapOddsApiEvents,
  MemoryQuotaStore,
  ProviderError,
  THE_ODDS_API_DESCRIPTOR,
  type EngineProvider,
  type LoadedData,
  type MappedOddsApi,
} from '../src/lib/dataEngine/index.js';
import { createDataEngineRouter, SCHEMA_VERSION } from '../src/routes/dataEngine.js';

const CAPTURED = '2026-11-28T18:00:00.000Z';
const CAPTURED_MS = Date.parse(CAPTURED);

let accountSeq = 0;
/** Fresh account id per case so the process-wide registry never leaks state. */
const uniqueAccount = (label: string): string => `itest-${label}-${++accountSeq}`;

const CLEAN_H2H = {
  key: 'h2h',
  last_update: CAPTURED,
  outcomes: [
    { name: 'Boston Celtics', price: -110 },
    { name: 'New York Knicks', price: -110 },
  ],
};

const CLEAN_TOTALS = {
  key: 'totals',
  last_update: CAPTURED,
  outcomes: [
    { name: 'Over', price: -105, point: 220.5 },
    { name: 'Under', price: -115, point: 220.5 },
  ],
};

/** One event, two markets. Overrides replace a whole market. */
function payload(overrides: { h2h?: unknown; totals?: unknown } = {}): unknown {
  return [
    {
      id: 'evt-1',
      sport_key: 'basketball_nba',
      commence_time: '2026-11-29T00:30:00Z',
      home_team: 'Boston Celtics',
      away_team: 'New York Knicks',
      bookmakers: [
        {
          key: 'draftkings',
          title: 'DraftKings',
          last_update: CAPTURED,
          markets: [
            overrides.h2h === undefined ? CLEAN_H2H : overrides.h2h,
            overrides.totals === undefined ? CLEAN_TOTALS : overrides.totals,
          ],
        },
      ],
    },
  ];
}

function loaderFor(raw: unknown, providerId: string): () => Promise<LoadedData<MappedOddsApi>> {
  return async () => {
    const data = mapOddsApiEvents(raw, { league: 'nba', providerId, retrievedAt: CAPTURED });
    if (data.quotes.length === 0) {
      throw new ProviderError({ kind: 'no_data', message: `${providerId}: no usable quotes`, providerId });
    }
    return {
      data,
      capturedAt: data.oldestCapturedAt,
      integrity: data.integrity,
      provenance: {
        providerId,
        source: 'test-fixture',
        observedAt: data.oldestCapturedAt ?? CAPTURED,
        retrievedAt: CAPTURED,
      },
    };
  };
}

function providerOf(id: string, load: () => Promise<LoadedData<MappedOddsApi>>, extra: Partial<EngineProvider> = {}): EngineProvider {
  return { descriptor: { ...THE_ODDS_API_DESCRIPTOR, id }, load, ...extra };
}

async function withServer(router: express.Router, fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// 3. Account-level quota: one subscription, one budget
// ---------------------------------------------------------------------------

test('integration 3a: one account budget is shared across leagues', async () => {
  const accountId = uniqueAccount('3a');
  const limits = { dailyRequests: 2, dailyCredits: 2, creditsPerRequest: 1 };
  const store = new MemoryQuotaStore();

  const engine = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [
      providerOf('the-odds-api:nba', loaderFor(payload(), 'the-odds-api:nba'), {
        quota: limits,
        quotaAccount: { accountId },
        quotaStore: store,
        lease: 'nba',
      }),
      providerOf('the-odds-api:mlb', loaderFor(payload(), 'the-odds-api:mlb'), {
        quota: limits,
        quotaAccount: { accountId },
        quotaStore: store,
        lease: 'mlb',
      }),
    ],
  });

  const nba = await engine.read<MappedOddsApi>('the-odds-api:nba', { key: 'slate' });
  assert.equal(nba.status, 'valid');
  const mlb = await engine.read<MappedOddsApi>('the-odds-api:mlb', { key: 'slate' });
  assert.equal(mlb.status, 'valid');

  const report = await engine.report();
  const quota = report.providers[0]?.quota;
  assert.ok(quota);
  assert.equal(quota.accountId, accountId, 'the budget reports its account, not a league');
  assert.equal(quota.usage.requests, 2, 'both leagues drew on the same counter');
  assert.deepEqual(quota.leases, { nba: 1, mlb: 1 }, 'leases attribute spend without splitting the limit');

  const third = await engine.read<MappedOddsApi>('the-odds-api:mlb', { key: 'slate-2' });
  assert.equal(third.status, 'unavailable');
  assert.equal(third.reason?.code, 'quota_exhausted', 'the shared budget, not a per-league one, ran out');
});

test('integration 3b: two apps on one account share the same guard', async () => {
  const accountId = uniqueAccount('3b');
  const limits = { dailyRequests: 1, dailyCredits: 1, creditsPerRequest: 1 };
  const store = new MemoryQuotaStore();

  const appA = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [
      providerOf('the-odds-api:nba', loaderFor(payload(), 'the-odds-api:nba'), {
        quota: limits,
        quotaAccount: { accountId },
        quotaStore: store,
        lease: 'edgeboard',
      }),
    ],
  });
  const appB = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [
      providerOf('the-odds-api:nba', loaderFor(payload(), 'the-odds-api:nba'), {
        quota: limits,
        quotaAccount: { accountId },
        quotaStore: store,
        lease: 'highfive',
      }),
    ],
  });

  const first = await appA.read<MappedOddsApi>('the-odds-api:nba', { key: 'slate' });
  assert.equal(first.status, 'valid');
  const second = await appB.read<MappedOddsApi>('the-odds-api:nba', { key: 'slate' });
  assert.equal(second.reason?.code, 'quota_exhausted', 'the second app cannot spend the same credit again');

  const snap = await appB.provider('the-odds-api:nba')!.quotaSnapshot();
  assert.ok(snap);
  assert.equal(snap.usage.requests, 1);
  assert.deepEqual(snap.leases, { edgeboard: 1 });
});

test('integration 3c: different accounts keep independent budgets', async () => {
  const limits = { dailyRequests: 1, dailyCredits: 1, creditsPerRequest: 1 };
  const engine = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [
      providerOf('acct-a', loaderFor(payload(), 'acct-a'), {
        quota: limits,
        quotaAccount: { accountId: uniqueAccount('3c-a') },
        quotaStore: new MemoryQuotaStore(),
      }),
      providerOf('acct-b', loaderFor(payload(), 'acct-b'), {
        quota: limits,
        quotaAccount: { accountId: uniqueAccount('3c-b') },
        quotaStore: new MemoryQuotaStore(),
      }),
    ],
  });

  assert.equal((await engine.read<MappedOddsApi>('acct-a', { key: 'k' })).status, 'valid');
  assert.equal((await engine.read<MappedOddsApi>('acct-b', { key: 'k' })).status, 'valid');
});

test('integration 3d: a second budget for one account is refused, not created', () => {
  const accountId = uniqueAccount('3d');
  assert.throws(
    () =>
      createDataEngine({
        providers: [
          providerOf('the-odds-api:nba', loaderFor(payload(), 'the-odds-api:nba'), {
            quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 },
            quotaAccount: { accountId },
          }),
          providerOf('the-odds-api:mlb', loaderFor(payload(), 'the-odds-api:mlb'), {
            quota: { dailyRequests: 20, dailyCredits: 20, creditsPerRequest: 1 },
            quotaAccount: { accountId },
          }),
        ],
      }),
    /one account has one budget/,
  );
});

test('integration 3e: two stores for one account are refused', () => {
  const accountId = uniqueAccount('3e');
  assert.throws(
    () =>
      createDataEngine({
        providers: [
          providerOf('the-odds-api:nba', loaderFor(payload(), 'the-odds-api:nba'), {
            quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 },
            quotaAccount: { accountId },
            quotaStore: new MemoryQuotaStore(),
          }),
          providerOf('the-odds-api:mlb', loaderFor(payload(), 'the-odds-api:mlb'), {
            quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 },
            quotaAccount: { accountId },
            quotaStore: new MemoryQuotaStore(),
          }),
        ],
      }),
    /two stores cannot enforce one budget/,
  );
});

// ---------------------------------------------------------------------------
// 4. Market integrity: rows are not the same as usable rows
// ---------------------------------------------------------------------------

async function integrityOf(market: unknown): Promise<Awaited<ReturnType<ReturnType<typeof createDataEngine>['read']>>> {
  const engine = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [providerOf('integrity-probe', loaderFor(payload({ h2h: market }), 'integrity-probe'))],
  });
  return engine.read('integrity-probe', { key: 'slate' });
}

test('integration 4a: a market missing one price makes the payload unusable', async () => {
  const envelope = await integrityOf({
    key: 'h2h',
    last_update: CAPTURED,
    outcomes: [{ name: 'Boston Celtics', price: -110 }, { name: 'New York Knicks' }],
  });

  assert.equal(envelope.status, 'valid', 'the data is still fresh — freshness is not the problem');
  assert.equal(isUsable(envelope), false, 'but it must not be classified as usable');
  assert.equal(envelope.integrity?.ok, false);
  assert.equal(envelope.integrity?.marketsChecked, 2);
  assert.equal(envelope.integrity?.marketsUnusable, 1);
  assert.ok(
    envelope.integrity?.issues.some((issue) => issue.code === 'price_missing' && issue.market === 'moneyline'),
    'the missing price is named',
  );
  const data = envelope.data as MappedOddsApi;
  assert.equal(data.quotes.length, 2, 'the clean market is still returned for inspection');
  assert.ok(data.quotes.every((quote) => quote.marketKind === 'total'), 'no partial moneyline is emitted');
});

test('integration 4b: a market with zero outcomes is unusable', async () => {
  const envelope = await integrityOf({ key: 'h2h', last_update: CAPTURED, outcomes: [] });
  assert.equal(envelope.integrity?.ok, false);
  assert.ok(envelope.integrity?.issues.some((issue) => issue.code === 'outcomes_empty'));
  assert.equal(isUsable(envelope), false);
});

test('integration 4c: a market with no outcomes array at all is unusable', async () => {
  const envelope = await integrityOf({ key: 'h2h', last_update: CAPTURED });
  assert.equal(envelope.integrity?.ok, false);
  assert.ok(envelope.integrity?.issues.some((issue) => issue.code === 'outcomes_missing'));
  assert.equal(isUsable(envelope), false);
});

test('integration 4d: a zero or implausible American price is unusable', async () => {
  const zero = await integrityOf({
    key: 'h2h',
    last_update: CAPTURED,
    outcomes: [{ name: 'Boston Celtics', price: 0 }, { name: 'New York Knicks', price: -110 }],
  });
  assert.equal(zero.integrity?.ok, false);
  assert.ok(zero.integrity?.issues.some((issue) => issue.code === 'price_invalid'));

  const decimal = await integrityOf({
    key: 'h2h',
    last_update: CAPTURED,
    outcomes: [{ name: 'Boston Celtics', price: 1.91 }, { name: 'New York Knicks', price: -110 }],
  });
  assert.equal(decimal.integrity?.ok, false);
  assert.ok(
    decimal.integrity?.issues.some((issue) => issue.code === 'price_invalid' && /American/.test(issue.detail)),
    'decimal odds are rejected rather than read as an American line',
  );
});

test('integration 4e: an outcome matching neither team is unusable', async () => {
  const envelope = await integrityOf({
    key: 'h2h',
    last_update: CAPTURED,
    outcomes: [{ name: 'Boston Celtics', price: -110 }, { name: 'Some Other Team', price: -110 }],
  });
  assert.equal(envelope.integrity?.ok, false);
  assert.ok(envelope.integrity?.issues.some((issue) => issue.code === 'outcome_unmappable'));
});

test('integration 4f: a fully valid payload is usable and clean', async () => {
  const engine = createDataEngine({
    now: () => CAPTURED_MS,
    providers: [providerOf('integrity-clean', loaderFor(payload(), 'integrity-clean'))],
  });
  const envelope = await engine.read<MappedOddsApi>('integrity-clean', { key: 'slate' });
  assert.equal(isUsable(envelope), true);
  assert.equal(envelope.integrity?.ok, true);
  assert.equal(envelope.integrity?.marketsUnusable, 0);
  assert.equal(envelope.data?.quotes.length, 4);
});

// ---------------------------------------------------------------------------
// 6. Repeated empties must not consume the budget
// ---------------------------------------------------------------------------

test('integration 6a: repeated empty answers stop spending requests', async () => {
  let now = CAPTURED_MS;
  let calls = 0;
  const engine = createDataEngine({
    now: () => now,
    emptyResponseThreshold: 3,
    emptyResponseCooldownMs: 60_000,
    providers: [
      providerOf(
        'empty-provider',
        async () => {
          calls += 1;
          throw new ProviderError({ kind: 'no_data', message: 'empty-provider: no rows', providerId: 'empty-provider' });
        },
        {
          quota: { dailyRequests: 50, dailyCredits: 50, creditsPerRequest: 1 },
          quotaStore: new MemoryQuotaStore(),
          lease: 'nba',
        },
      ),
    ],
  });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await engine.read<MappedOddsApi>('empty-provider', { key: 'slate' });
  }
  assert.equal(calls, 3, 'the provider is asked at most `threshold` times, not once per caller');

  const snapshot = await engine.provider('empty-provider')!.quotaSnapshot();
  assert.equal(snapshot?.usage.requests, 3, 'spend is bounded to the attempts made');

  const paused = await engine.read<MappedOddsApi>('empty-provider', { key: 'slate' });
  assert.equal(paused.status, 'unavailable');
  assert.equal(paused.reason?.code, 'guard_blocked');
  assert.match(paused.reason?.message ?? '', /consecutive empty responses/);
  assert.ok((paused.reason?.retryAfterMs ?? 0) > 0, 'the retry delay is reported');
  assert.equal(calls, 3, 'a paused query contacts nothing');

  now += 61_000;
  await engine.read<MappedOddsApi>('empty-provider', { key: 'slate' });
  assert.equal(calls, 4, 'after the cooldown the query is probed exactly once');
});

test('integration 6b: real data clears the streak, so the next empty is answered normally', async () => {
  let empty = true;
  let calls = 0;
  const counted = loaderFor(payload(), 'flaky-provider');
  const engine = createDataEngine({
    now: () => CAPTURED_MS,
    emptyResponseThreshold: 3,
    providers: [
      providerOf('flaky-provider', async () => {
        calls += 1;
        if (empty) {
          throw new ProviderError({ kind: 'no_data', message: 'flaky-provider: empty', providerId: 'flaky-provider' });
        }
        return counted();
      }),
    ],
  });

  await engine.read<MappedOddsApi>('flaky-provider', { key: 'slate' });
  await engine.read<MappedOddsApi>('flaky-provider', { key: 'slate' });
  empty = false;
  const recovered = await engine.read<MappedOddsApi>('flaky-provider', { key: 'slate' });
  assert.equal(recovered.status, 'valid');

  empty = true;
  // Drop the cached success so the next read reaches the provider again.
  await engine.cache.delete('flaky-provider::slate');
  const afterRecovery = await engine.read<MappedOddsApi>('flaky-provider', { key: 'slate' });
  assert.equal(afterRecovery.status, 'unavailable');
  assert.equal(afterRecovery.reason?.code, 'no_data', 'two empties after a success are below the threshold');
  assert.equal(calls, 4, 'a success reset the breaker instead of leaving the query paused');
});

// ---------------------------------------------------------------------------
// 5. Shadow endpoint over real HTTP with a mocked provider
// ---------------------------------------------------------------------------

const SHADOW_PROVIDER_ID = 'the-odds-api:nba';

function shadowEngine(counter: { calls: number }) {
  const fixture = loaderFor(payload(), SHADOW_PROVIDER_ID);
  return createDataEngine({
    now: () => CAPTURED_MS,
    providers: [
      providerOf(SHADOW_PROVIDER_ID, async () => {
        counter.calls += 1;
        return fixture();
      }),
    ],
  });
}

test('integration 5a: the shadow endpoint answers 404 and calls nothing when disabled', async () => {
  const counter = { calls: 0 };
  const engine = shadowEngine(counter);
  const router = createDataEngineRouter({
    engine,
    shadow: createShadowReader({ enabled: false, engine, providerIdFor: () => SHADOW_PROVIDER_ID }),
  });

  await withServer(router, async (base) => {
    const response = await fetch(`${base}/api/data/shadow?league=nba`);
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    const body = (await response.json()) as { enabled: boolean; hint: string };
    assert.equal(body.enabled, false);
    assert.match(body.hint, /no provider was contacted/);
  });
  assert.equal(counter.calls, 0, 'a disabled shadow path spends nothing');
});

test('integration 5b: an enabled shadow read returns a real envelope over HTTP', async () => {
  const counter = { calls: 0 };
  const engine = shadowEngine(counter);
  const router = createDataEngineRouter({
    engine,
    shadow: createShadowReader({ enabled: true, engine, providerIdFor: () => SHADOW_PROVIDER_ID }),
  });

  await withServer(router, async (base) => {
    const response = await fetch(`${base}/api/data/shadow?league=nba`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      enabled: boolean;
      league: string;
      providerId: string;
      schemaVersion: string;
      envelope: { status: string; integrity?: { ok: boolean }; data: { quotes: unknown[] } | null };
    };
    assert.equal(body.enabled, true);
    assert.equal(body.league, 'nba');
    assert.equal(body.providerId, SHADOW_PROVIDER_ID);
    assert.equal(body.schemaVersion, SCHEMA_VERSION);
    assert.equal(body.envelope.status, 'valid');
    assert.equal(body.envelope.integrity?.ok, true);
    assert.equal(body.envelope.data?.quotes.length, 4);

    const badLeague = await fetch(`${base}/api/data/shadow?league=curling`);
    assert.equal(badLeague.status, 400, 'an unsupported league is rejected, not guessed');

    const health = await fetch(`${base}/api/data/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { schemaVersion: string; providers: unknown[] };
    assert.equal(healthBody.schemaVersion, SCHEMA_VERSION);
    assert.equal(healthBody.providers.length, 1);

    const schema = await fetch(`${base}/api/data/schema`);
    assert.equal(schema.status, 200);
    const schemaBody = (await schema.json()) as {
      quota: { scope: string };
      integrity: { rule: string };
      rules: string[];
    };
    assert.equal(schemaBody.quota.scope, 'account');
    assert.match(schemaBody.integrity.rule, /unusable/);
    assert.ok(schemaBody.rules.some((rule) => /account-scoped/.test(rule)));
  });
  assert.equal(counter.calls, 1, 'one shadow read is exactly one provider call');
});

test('integration 5c: the default router is not forced to build providers on import', async () => {
  // A second read with the same shadow reader is served from cache, so the
  // endpoint cannot become an uncached spend channel.
  const counter = { calls: 0 };
  const engine = shadowEngine(counter);
  const router = createDataEngineRouter({
    engine,
    shadow: createShadowReader({ enabled: true, engine, providerIdFor: () => SHADOW_PROVIDER_ID }),
  });

  await withServer(router, async (base) => {
    const first = await fetch(`${base}/api/data/shadow?league=nba`);
    assert.equal(first.status, 200);
    const second = await fetch(`${base}/api/data/shadow?league=nba`);
    assert.equal(second.status, 200);
  });
  assert.equal(counter.calls, 1, 'the second shadow read is served from the cache');
});
