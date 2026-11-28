/**
 * Regression suite for the independent review of e5144ff.
 *
 * Each test does two things, in this order:
 *   1. reproduces the pre-fix behaviour with the old algorithm inlined, so the
 *      weakness is demonstrated rather than asserted;
 *   2. asserts the hardened behaviour of the real implementation.
 *
 * If a fix is ever reverted, the second half of the test fails.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MemoryQuotaStore,
  QuotaConfigurationError,
  QuotaGuard,
  DurableObjectQuotaStore,
  TokenBucket,
  applyReservation,
  validateQuotaLimits,
  validateReservation,
  type QuotaLimits,
  type QuotaStore,
  type QuotaUsage,
  type QuotaObjectStub,
} from '../src/lib/dataEngine/rateLimit.js';
import { assessFreshness, envelopeFor, isUsable } from '../src/lib/dataEngine/state.js';
import { redactSecrets } from '../src/lib/dataEngine/errors.js';
import { createDataEngine, type EngineProvider } from '../src/lib/dataEngine/index.js';
import { DEFAULT_MAX_QUOTES_PER_RESPONSE, mapOddsApiEvents } from '../src/lib/dataEngine/adapters/theOddsApi.js';
import { theOddsApiFixture, FIXTURE_PROVIDER } from '../src/lib/dataEngine/adapters/fixtures.js';
import { createShadowReader, shadowEnabledFromEnv } from '../src/lib/dataEngine/shadow.js';
import { ProviderError } from '../src/lib/dataEngine/errors.js';
import type { MappedOddsApi } from '../src/lib/dataEngine/adapters/theOddsApi.js';
import type { LoadedData } from '../src/lib/dataEngine/provider.js';

const NOW = Date.parse('2026-11-28T18:00:00.000Z');
const RETRIEVED = '2026-11-28T18:00:00.000Z';
const DAY = '2026-11-28';

const clock = (start = NOW) => {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
};

// ---------------------------------------------------------------------------
// 1. Atomic reservation
// ---------------------------------------------------------------------------

/** The pre-fix algorithm: read, decide, write — with an await between each step. */
async function legacyReserve(store: { read(): Promise<QuotaUsage | null>; write(u: QuotaUsage): Promise<void> }, limits: QuotaLimits) {
  const current = await store.read();
  const result = applyReservation(current, { day: DAY, requests: 1, limits });
  if (result.allowed) await store.write(result.usage);
  return result;
}

test('regression 1a: the old read/check/write quota path can overspend the last credit', async () => {
  const limits: QuotaLimits = { dailyRequests: 1, dailyCredits: null, creditsPerRequest: 1 };
  let usage: QuotaUsage | null = null;
  const store = {
    async read() {
      return usage;
    },
    async write(next: QuotaUsage) {
      usage = next;
    },
  };

  // Two concurrent requests competing for one available request.
  const results = await Promise.all([legacyReserve(store, limits), legacyReserve(store, limits)]);
  const allowed = results.filter((r) => r.allowed).length;

  assert.equal(allowed, 2, 'the racy path lets both through — the weakness being fixed');
  assert.equal(usage!.requests, 1, 'and the written counter only records one, so spend is under-reported');
});

test('regression 1b: the guard serializes reservations, so exactly one wins', async () => {
  const limits: QuotaLimits = { dailyRequests: 1, dailyCredits: null, creditsPerRequest: 1 };
  const guard = new QuotaGuard({ providerId: 'the-odds-api', limits, clock: clock() });

  const results = await Promise.all(Array.from({ length: 5 }, () => guard.reserve(1)));
  const allowed = results.filter((r) => r.allowed);

  assert.equal(allowed.length, 1, 'five simultaneous requests, one request of budget');
  assert.equal(results.filter((r) => !r.allowed).length, 4);
  const strings = results.filter((r) => !r.allowed).map((r) => r.message ?? '');
  assert.ok(strings.every((m) => /daily request budget exhausted/.test(m)));
  assert.equal((await guard.snapshot()).usage.requests, 1);
});

test('regression 1c: two guards sharing one non-atomic store can still overspend', async () => {
  // This is the cross-process case a per-instance lock cannot fix: two isolates
  // each hold their own lock but the same KV value.
  const limits: QuotaLimits = { dailyRequests: 1, dailyCredits: null, creditsPerRequest: 1 };
  let usage: QuotaUsage | null = null;
  const sharedKv: QuotaStore = {
    kind: 'kv',
    async read() {
      return usage;
    },
    async write(next: QuotaUsage) {
      usage = next;
    },
  };

  const isolateA = new QuotaGuard({ providerId: 'p', limits, store: sharedKv, clock: clock() });
  const isolateB = new QuotaGuard({ providerId: 'p', limits, store: sharedKv, clock: clock() });

  const results = await Promise.all([isolateA.reserve(1), isolateB.reserve(1)]);
  assert.equal(results.filter((r) => r.allowed).length, 2, 'KV without compare-and-set is not a quota backend');

  // Same two "isolates", now against an atomic Durable Object store.
  const stub = fakeQuotaObject();
  const doA = new QuotaGuard({ providerId: 'p', limits, store: new DurableObjectQuotaStore(stub, 'p'), clock: clock() });
  const doB = new QuotaGuard({ providerId: 'p', limits, store: new DurableObjectQuotaStore(stub, 'p'), clock: clock() });
  const atomic = await Promise.all([doA.reserve(1), doB.reserve(1)]);
  assert.equal(atomic.filter((r) => r.allowed).length, 1, 'the Durable Object is the lock across isolates');
});

/** Minimal stand-in for a Durable Object: serialized, atomic reservations. */
function fakeQuotaObject(): QuotaObjectStub {
  let usage: QuotaUsage | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async fetch(_input, init) {
      const body = init?.body ? JSON.parse(init.body) : null;
      let release!: () => void;
      const previous = queue;
      queue = new Promise<void>((resolve) => (release = resolve));
      await previous.catch(() => undefined);
      try {
        if (!body) return Response.json(usage);
        const result = applyReservation(usage, body);
        if (result.allowed) usage = result.usage;
        return Response.json(result);
      } finally {
        release();
      }
    },
  };
}

test('regression 1d: a malformed atomic-store response is refused, never read as allowed', async () => {
  const stub: QuotaObjectStub = { fetch: async () => Response.json({ ok: true }) };
  const guard = new QuotaGuard({
    providerId: 'p',
    limits: { dailyRequests: 10, dailyCredits: null, creditsPerRequest: 1 },
    store: new DurableObjectQuotaStore(stub, 'p'),
    clock: clock(),
  });
  const result = await guard.reserve(1);
  assert.equal(result.allowed, false);
  assert.equal(result.degraded, true);
  assert.match(result.message ?? '', /quota store unavailable/);
});

// ---------------------------------------------------------------------------
// 2. Fail-closed freshness
// ---------------------------------------------------------------------------

/** The pre-fix rule: no timestamp, or an unparseable one, read as valid. */
function legacyStatus(capturedAt: string | null, nowMs: number, maxAgeSeconds: number): string {
  const parsed = capturedAt ? Date.parse(capturedAt) : Number.NaN;
  if (!Number.isFinite(parsed)) return 'valid';
  const age = Math.max(0, Math.round((nowMs - parsed) / 1000));
  return age <= maxAgeSeconds ? 'valid' : 'stale';
}

test('regression 2a: a missing timestamp used to read as valid', () => {
  assert.equal(legacyStatus(null, NOW, 900), 'valid', 'the weakness');
  const freshness = assessFreshness(null, NOW, 900);
  assert.equal(freshness.problem, 'missing');
  assert.equal(freshness.ageSeconds, null);

  const env = envelopeFor([1], { capturedAt: null, nowMs: NOW, maxAgeSeconds: 900 });
  assert.equal(env.status, 'stale', 'fail closed: unprovable freshness is not valid');
  assert.equal(isUsable(env), false);
});

test('regression 2b: an unparseable timestamp used to read as valid', () => {
  assert.equal(legacyStatus('28/11/2026 18:00', NOW, 900), 'valid', 'the weakness');
  assert.equal(assessFreshness('28/11/2026 18:00', NOW, 900).problem, 'invalid');
  assert.equal(envelopeFor([1], { capturedAt: '28/11/2026 18:00', nowMs: NOW, maxAgeSeconds: 900 }).status, 'stale');
});

test('regression 2c: a future timestamp used to be clamped to age 0', () => {
  const future = new Date(NOW + 3 * 60 * 60 * 1000).toISOString();
  assert.equal(legacyStatus(future, NOW, 900), 'valid', 'the weakness: three hours ahead looked brand new');

  const freshness = assessFreshness(future, NOW, 900);
  assert.equal(freshness.problem, 'future');
  assert.equal(freshness.ageSeconds, null);
  assert.ok((freshness.clockSkewSeconds ?? 0) > 10_000);
  assert.equal(envelopeFor([1], { capturedAt: future, nowMs: NOW, maxAgeSeconds: 900 }).status, 'stale');
});

test('regression 2d: small clock skew is tolerated rather than rejected', () => {
  const slightlyAhead = new Date(NOW + 30_000).toISOString();
  const freshness = assessFreshness(slightlyAhead, NOW, 900);
  assert.equal(freshness.problem, null);
  assert.equal(freshness.ageSeconds, 0);
  assert.equal(envelopeFor([1], { capturedAt: slightlyAhead, nowMs: NOW, maxAgeSeconds: 900 }).status, 'valid');

  // The tolerance is configurable, and zero tolerance rejects any future stamp.
  assert.equal(assessFreshness(slightlyAhead, NOW, 900, 0).problem, 'future');
});

test('regression 2e: expired data keeps its numeric age so the UI can show it', () => {
  const old = new Date(NOW - 3_600_000).toISOString();
  const freshness = assessFreshness(old, NOW, 900);
  assert.equal(freshness.problem, 'expired');
  assert.equal(freshness.ageSeconds, 3600);
});

// ---------------------------------------------------------------------------
// 3. Durable quota storage
// ---------------------------------------------------------------------------

test('regression 3: an in-process store resets on restart, a durable one does not', async () => {
  const limits: QuotaLimits = { dailyRequests: 1, dailyCredits: null, creditsPerRequest: 1 };

  const memory = new MemoryQuotaStore();
  const firstProcess = new QuotaGuard({ providerId: 'p', limits, store: memory, clock: clock() });
  assert.equal((await firstProcess.reserve(1)).allowed, true);
  // A redeploy replaces the object; the budget resets with it.
  const afterRestart = new QuotaGuard({ providerId: 'p', limits, store: new MemoryQuotaStore(), clock: clock() });
  assert.equal((await afterRestart.reserve(1)).allowed, true, 'the weakness: restart clears the budget');

  // A durable stub keeps its state across guard instances, like a real DO.
  const stub = fakeQuotaObject();
  const a = new QuotaGuard({ providerId: 'p', limits, store: new DurableObjectQuotaStore(stub, 'p'), clock: clock() });
  const b = new QuotaGuard({ providerId: 'p', limits, store: new DurableObjectQuotaStore(stub, 'p'), clock: clock() });
  assert.equal((await a.reserve(1)).allowed, true);
  assert.equal((await b.reserve(1)).allowed, false, 'the durable budget survives a new process');
});

// ---------------------------------------------------------------------------
// 4. Configuration and input validation
// ---------------------------------------------------------------------------

test('regression 4a: invalid limits are rejected instead of silently disabling the guard', () => {
  const base: QuotaLimits = { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 };
  validateQuotaLimits(base);

  assert.throws(() => validateQuotaLimits({ ...base, dailyCredits: -1 }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, dailyCredits: Number.NaN }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, dailyRequests: Number.POSITIVE_INFINITY }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, creditsPerRequest: Number.NaN }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, creditsPerRequest: -2 }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, dailyRequests: 1.5 }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, dailyRequests: 0 }), QuotaConfigurationError);
  assert.throws(() => validateQuotaLimits({ ...base, reserveCredits: 10 }), QuotaConfigurationError);
  assert.throws(() => new QuotaGuard({ providerId: 'p', limits: { ...base, dailyCredits: Number.NaN } }), QuotaConfigurationError);
});

test('regression 4b: reservation sizes are validated', async () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validateReservation(bad), QuotaConfigurationError);
  }
  const guard = new QuotaGuard({
    providerId: 'p',
    limits: { dailyRequests: 10, dailyCredits: null, creditsPerRequest: 1 },
    clock: clock(),
  });
  await assert.rejects(() => guard.reserve(Number.NaN), QuotaConfigurationError);
  await assert.rejects(() => guard.reserve(-1), QuotaConfigurationError);
});

test('regression 4c: a NaN-limited guard would allow everything; validation prevents that class', () => {
  // Demonstrating the failure mode the validation exists to stop.
  const racy = applyReservation; // real function validates, so show the comparison instead
  const nanLimit = Number.NaN;
  assert.equal(0 + 1 > nanLimit, false, 'a NaN ceiling compares false, i.e. "no limit" if unchecked');
  assert.throws(() =>
    racy(null, { day: DAY, requests: 1, limits: { dailyRequests: nanLimit, dailyCredits: null, creditsPerRequest: 1 } }),
  );
});

test('regression 4d: invalid rate-limit configuration is rejected', () => {
  assert.throws(() => new TokenBucket({ capacity: Number.NaN, refillPerSecond: 1 }), RangeError);
  assert.throws(() => new TokenBucket({ capacity: 1, refillPerSecond: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => new TokenBucket({ capacity: 0, refillPerSecond: 1 }), RangeError);
});

// ---------------------------------------------------------------------------
// 5. Storage failure must not bypass the safeguard
// ---------------------------------------------------------------------------

test('regression 5a: an unreadable quota store refuses the reservation', async () => {
  const broken: QuotaStore = {
    kind: 'kv',
    read() {
      throw new Error('KV unavailable');
    },
    write() {
      throw new Error('KV unavailable');
    },
  };
  const guard = new QuotaGuard({
    providerId: 'the-odds-api',
    limits: { dailyRequests: 10, dailyCredits: null, creditsPerRequest: 1 },
    store: broken,
    clock: clock(),
  });

  const result = await guard.reserve(1);
  assert.equal(result.allowed, false);
  assert.equal(result.degraded, true);
  assert.match(result.message ?? '', /refusing to spend/);
});

test('regression 5b: an unwritable store does not report a successful reservation', async () => {
  const store: QuotaStore = {
    kind: 'kv',
    read: () => null,
    write() {
      throw new Error('write rejected');
    },
  };
  const guard = new QuotaGuard({
    providerId: 'p',
    limits: { dailyRequests: 10, dailyCredits: null, creditsPerRequest: 1 },
    store,
    clock: clock(),
  });
  const result = await guard.reserve(1);
  assert.equal(result.allowed, false);
  assert.equal(result.degraded, true);
});

test('regression 5c: the pipeline never contacts the provider when the budget cannot be checked', async () => {
  const broken: QuotaStore = {
    kind: 'kv',
    read() {
      throw new Error('store offline');
    },
    write() {},
  };
  let calls = 0;
  const provider: EngineProvider = {
    descriptor: FIXTURE_PROVIDER,
    load: async () => {
      calls += 1;
      return fixtureLoaded();
    },
    quota: { dailyRequests: 10, dailyCredits: null, creditsPerRequest: 1 },
    quotaStore: broken,
  };
  const engine = createDataEngine({ providers: [provider], now: () => NOW });
  const envelope = await engine.read('fixture', { key: 'k' });
  assert.equal(envelope.status, 'unavailable');
  assert.equal(calls, 0, 'failing closed must not spend a request');
});

// ---------------------------------------------------------------------------
// 6. Cache isolation, malformed payloads, credentials, retry accounting
// ---------------------------------------------------------------------------

function fixtureLoaded(tag = 'a'): LoadedData<MappedOddsApi> {
  const data = mapOddsApiEvents(theOddsApiFixture(), { league: 'nba', retrievedAt: RETRIEVED });
  return {
    data: { ...data, oldestCapturedAt: data.oldestCapturedAt, skipped: [{ eventId: tag, market: null, reason: 'tag' }] },
    capturedAt: data.oldestCapturedAt,
    provenance: { providerId: FIXTURE_PROVIDER.id, source: 'fixtures.local', observedAt: RETRIEVED, retrievedAt: RETRIEVED, fixture: true },
  };
}

test('regression 6a: two providers cannot share a cache entry for the same caller key', async () => {
  let callsA = 0;
  let callsB = 0;
  const providers: EngineProvider[] = [
    {
      descriptor: { ...FIXTURE_PROVIDER, id: 'provider-a' },
      load: async () => {
        callsA += 1;
        return fixtureLoaded('a');
      },
    },
    {
      descriptor: { ...FIXTURE_PROVIDER, id: 'provider-b' },
      load: async () => {
        callsB += 1;
        return fixtureLoaded('b');
      },
    },
  ];
  const engine = createDataEngine({ providers, now: () => NOW });

  const a = await engine.read<MappedOddsApi>('provider-a', { key: 'same-key' });
  const b = await engine.read<MappedOddsApi>('provider-b', { key: 'same-key' });
  assert.equal(a.status, 'valid');
  assert.equal(b.status, 'valid');
  assert.equal(callsA, 1);
  assert.equal(callsB, 1, 'the second provider must not be served from the first provider cache entry');
  assert.equal(a.data?.skipped[0].eventId, 'a');
  assert.equal(b.data?.skipped[0].eventId, 'b');
});

test('regression 6b: an oversized payload is rejected rather than mapped', () => {
  assert.throws(
    () =>
      mapOddsApiEvents(theOddsApiFixture(), {
        league: 'nba',
        retrievedAt: RETRIEVED,
        maxQuotes: 3,
      }),
    (err: unknown) => err instanceof ProviderError && err.kind === 'invalid_payload',
  );
  assert.ok(DEFAULT_MAX_QUOTES_PER_RESPONSE >= 1000, 'the default cap is a sanity limit, not a tight budget');
});

test('regression 6c: credentials are redacted from anything that can be logged', () => {
  const key = 'abcd1234SECRETKEY';
  assert.equal(redactSecrets(`https://api.example.com/odds?apiKey=${key}&x=1`).includes(key), false);
  assert.match(redactSecrets(`https://api.example.com/odds?apiKey=${key}&x=1`), /apiKey=\[redacted\]/);
  assert.equal(redactSecrets('Authorization: Bearer abcdef123456789').includes('abcdef123456789'), false);
  assert.equal(redactSecrets('token=supersecretvalue').includes('supersecretvalue'), false);
  assert.match(redactSecrets('ghp_abcdefghijklmnop1234'), /\[redacted\]/);
});

test('regression 6d: every retry is charged to the budget', async () => {
  let attempts = 0;
  const provider: EngineProvider = {
    descriptor: { ...FIXTURE_PROVIDER, id: 'retrying' },
    load: async () => {
      attempts += 1;
      if (attempts < 3) throw new ProviderError({ kind: 'server_error', message: 'upstream 503', providerId: 'retrying' });
      return fixtureLoaded();
    },
    quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 },
  };
  const engine = createDataEngine({ providers: [provider], now: () => NOW });
  const envelope = await engine.read('retrying', {
    key: 'retry',
    retry: { attempts: 3, retryOn: ['server_error'] },
  });

  assert.equal(attempts, 3);
  assert.equal(envelope.status, 'valid');
  const snapshot = await engine.provider('retrying')!.quotaSnapshot();
  assert.equal(snapshot?.usage.requests, 3, 'three requests cost three units, not one');
});

test('regression 6e: retries are off by default, so a failure is one charge', async () => {
  let attempts = 0;
  const provider: EngineProvider = {
    descriptor: { ...FIXTURE_PROVIDER, id: 'no-retry' },
    load: async () => {
      attempts += 1;
      throw new ProviderError({ kind: 'server_error', message: 'upstream 503', providerId: 'no-retry' });
    },
    quota: { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 },
  };
  const engine = createDataEngine({ providers: [provider], now: () => NOW });
  const envelope = await engine.read('no-retry', { key: 'no-retry' });
  assert.equal(attempts, 1);
  assert.equal(envelope.status, 'unavailable');
  const snapshot = await engine.provider('no-retry')!.quotaSnapshot();
  assert.equal(snapshot?.usage.requests, 1);
});

// ---------------------------------------------------------------------------
// 8. Optional shadow integration path
// ---------------------------------------------------------------------------

test('regression 8a: the shadow path is disabled unless the flag is exactly true', () => {
  assert.equal(shadowEnabledFromEnv({}), false);
  assert.equal(shadowEnabledFromEnv({ DATA_ENGINE_SHADOW: 'false' }), false);
  assert.equal(shadowEnabledFromEnv({ DATA_ENGINE_SHADOW: '1' }), false);
  assert.equal(shadowEnabledFromEnv({ DATA_ENGINE_SHADOW: 'yes' }), false);
  assert.equal(shadowEnabledFromEnv({ DATA_ENGINE_SHADOW: ' TRUE ' }), true);
});

test('regression 8b: a disabled shadow read makes no provider call', async () => {
  let calls = 0;
  const engine = createDataEngine({
    providers: [
      {
        descriptor: { ...FIXTURE_PROVIDER, id: 'the-odds-api:nba' },
        load: async () => {
          calls += 1;
          return fixtureLoaded();
        },
      },
    ],
    now: () => NOW,
  });
  const reader = createShadowReader({ enabled: false, engine });
  assert.equal(await reader.read('nba'), null);
  assert.equal(calls, 0);
  assert.equal(reader.describe().enabled, false);
});

test('regression 8c: an enabled shadow read returns an envelope without touching production', async () => {
  const engine = createDataEngine({
    providers: [{ descriptor: { ...FIXTURE_PROVIDER, id: 'the-odds-api:nba' }, load: async () => fixtureLoaded() }],
    now: () => NOW,
  });
  const reader = createShadowReader({ enabled: true, engine });
  const result = await reader.read('NBA');
  assert.ok(result);
  assert.equal(result.league, 'nba');
  assert.equal(result.providerId, 'the-odds-api:nba');
  assert.equal(result.envelope.status, 'valid');

  await assert.rejects(() => reader.read('curling'), RangeError);
});
