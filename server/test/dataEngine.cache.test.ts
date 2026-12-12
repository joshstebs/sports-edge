import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryCacheStore, TtlCache, isEmptyResult } from '../src/lib/dataEngine/cache.js';

function makeCache(startMs = Date.parse('2026-11-28T18:00:00.000Z')) {
  let now = startMs;
  const store = new MemoryCacheStore();
  const cache = new TtlCache(store, { now: () => now });
  return {
    cache,
    store,
    advance(ms: number) {
      now += ms;
    },
  };
}

test('entries expire at the TTL and not before', async () => {
  const { cache, advance } = makeCache();
  await cache.set('k', { rows: [1] }, { ttlMs: 1000 });
  assert.ok(await cache.get('k', 1000), 'valid immediately');
  advance(999);
  assert.ok(await cache.get('k', 1000));
  advance(2);
  assert.equal(await cache.get('k', 1000), null);
});

test('an expired entry can still be read inside the stale window, flagged not fresh', async () => {
  const { cache, advance } = makeCache();
  await cache.set('k', { rows: [1] }, { ttlMs: 1000 });
  advance(5000);
  const stale = await cache.get('k', 1000, 10_000);
  assert.ok(stale);
  assert.equal(stale.fresh, false);
  assert.equal(stale.ageMs, 5000);
  advance(10_000);
  assert.equal(await cache.get('k', 1000, 10_000), null, 'past the stale window it is gone');
});

test('empty results are not cached, so an outage cannot become "no games"', async () => {
  const { cache } = makeCache();
  assert.equal(isEmptyResult([]), true);
  assert.equal(isEmptyResult(null), true);
  assert.equal(isEmptyResult({ ok: false }), true);
  assert.equal(await cache.set('k', [], { ttlMs: 60_000 }), false);
  assert.equal(await cache.get('k', 60_000), null);
});

test('negative caching only happens when explicitly asked for', async () => {
  const { cache } = makeCache();
  assert.equal(await cache.set('k', [], { ttlMs: 60_000, allowNegative: true }), true);
  const hit = await cache.get<unknown[]>('k', 60_000);
  assert.equal(hit?.value.length, 0);
  assert.equal(hit?.entry.negative, true);
});

test('concurrent identical loads run once and share the result', async () => {
  const { cache } = makeCache();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));

  const first = cache.singleFlight('same-key', async () => {
    calls += 1;
    await gate;
    return { rows: [1, 2] };
  });
  const second = cache.singleFlight('same-key', async () => {
    calls += 1;
    return { rows: [9] };
  });

  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1, 'the second caller must not issue its own load');
  assert.deepEqual(a, b);
  assert.deepEqual(a, { rows: [1, 2] });
});

test('a failed load is not remembered, so the next call retries', async () => {
  const { cache } = makeCache();
  let calls = 0;
  await assert.rejects(() =>
    cache.singleFlight('k', async () => {
      calls += 1;
      throw new Error('boom');
    }),
  );
  const ok = await cache.singleFlight('k', async () => {
    calls += 1;
    return 'recovered';
  });
  assert.equal(ok, 'recovered');
  assert.equal(calls, 2);
  assert.equal(cache.inFlightCount, 0);
});

test('the in-process store is bounded so a long-lived process cannot grow forever', async () => {
  const store = new MemoryCacheStore({ maxEntries: 2 });
  store.write({ key: 'a', value: 1, storedAt: 0, ttlMs: 1000, negative: false });
  store.write({ key: 'b', value: 2, storedAt: 0, ttlMs: 1000, negative: false });
  store.write({ key: 'c', value: 3, storedAt: 0, ttlMs: 1000, negative: false });
  assert.equal(store.size, 2);
  assert.equal(store.read('a'), null, 'the least-recently-written entry is evicted');
  assert.ok(store.read('c'));
});
