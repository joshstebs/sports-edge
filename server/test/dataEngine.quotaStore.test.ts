/**
 * The store-resolution rule, the HTTP quota client, and the parsers that stand
 * between persisted/remote data and a spend decision — tested without Cloudflare.
 *
 * These tests exist because the dangerous failure here is silent: a guard that
 * falls back to an in-process counter in production looks healthy and spends the
 * account budget once per instance. Each case below pins one part of "that
 * cannot happen", including the two that Codex's review flagged:
 *
 * - malformed **persisted** state must not read as a fresh budget, and
 * - a duplicate authenticated request must not consume quota twice.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { HttpQuotaStub, RefusingQuotaStore, resolveQuotaStore } from '../src/lib/dataEngine/quotaHttp.js';
import { QuotaGuard } from '../src/lib/dataEngine/rateLimit.js';
import {
  DurableObjectQuotaStore,
  QuotaConfigurationError,
  QuotaStoreError,
  applyReservation,
  effectiveLimits,
  parseAccountLimits,
  parseStoredUsage,
  type QuotaLimits,
  type QuotaUsage,
} from '../src/lib/dataEngine/quotaStore.js';
import { isQuotaRequestId, quotaSignaturePayload } from '../src/lib/dataEngine/quotaSignature.js';

const LIMITS: QuotaLimits = { dailyRequests: 2, dailyCredits: 2, creditsPerRequest: 1 };
const DAY = '2026-11-28';
const SECRET = 'shared-secret-for-tests-32-chars';

const startServer = async (
  handler: (req: http.IncomingMessage, body: string) => { status: number; body: unknown },
): Promise<{ url: string; close: () => Promise<void> }> => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const result = handler(req, body);
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

test('development without configuration keeps the in-process store', () => {
  const resolved = resolveQuotaStore({}, { accountId: 'the-odds-api' });
  assert.equal(resolved.mode, 'memory');
  assert.equal(resolved.store, undefined);
  assert.equal(resolved.shared, false);
});

test('a shared environment without a durable store refuses — never memory', async () => {
  const resolved = resolveQuotaStore({ SPORTSEDGE_SHARED_ENV: 'true' }, { accountId: 'the-odds-api' });
  assert.equal(resolved.mode, 'refusing');
  assert.equal(resolved.store?.kind, 'refusing');
  assert.match(resolved.reason, /refusing/i);

  const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store: resolved.store });
  const decision = await guard.reserve(1, 'mlb');
  assert.equal(decision.allowed, false);
  assert.equal(decision.degraded, true);
  assert.match(decision.message ?? '', /QUOTA_STORE/);
});

test('Vercel production is treated as shared', () => {
  const resolved = resolveQuotaStore({ VERCEL_ENV: 'production' }, { accountId: 'the-odds-api' });
  assert.equal(resolved.mode, 'refusing');
});

test('a durable request without a URL or secret refuses instead of degrading to memory', () => {
  const noUrl = resolveQuotaStore({ QUOTA_STORE: 'durable' }, { accountId: 'the-odds-api' });
  assert.equal(noUrl.mode, 'refusing');
  assert.match(noUrl.reason, /QUOTA_WORKER_URL|QUOTA_SHARED_SECRET/);

  const shortSecret = resolveQuotaStore(
    { QUOTA_STORE: 'durable', QUOTA_WORKER_URL: 'https://quota.example.com', QUOTA_SHARED_SECRET: 'short' },
    { accountId: 'the-odds-api' },
  );
  assert.equal(shortSecret.mode, 'refusing');
  assert.match(shortSecret.reason, /at least 16/);
});

test('a configured durable store is atomic and account-scoped', () => {
  const resolved = resolveQuotaStore(
    {
      QUOTA_STORE: 'durable',
      QUOTA_WORKER_URL: 'https://sportsedge-quota.example.workers.dev',
      QUOTA_SHARED_SECRET: 'a'.repeat(32),
    },
    { accountId: 'the-odds-api' },
  );
  assert.equal(resolved.mode, 'durable');
  assert.equal(resolved.store?.kind, 'atomic');
});

test('the client signs the request id as well as the body', async () => {
  const seen: { method: string; url: string; requestId: string }[] = [];
  let verified = 0;
  const server = await startServer((req, body) => {
    const timestamp = Number(req.headers['x-quota-timestamp']);
    const requestId = String(req.headers['x-quota-request-id'] ?? '');
    const signature = String(req.headers['x-quota-signature'] ?? '');
    const expected = createHmac('sha256', SECRET)
      .update(quotaSignaturePayload({ timestamp, method: req.method!, path: req.url!, requestId, body }))
      .digest('hex');
    seen.push({ method: req.method ?? '', url: req.url ?? '', requestId });
    if (Math.abs(Date.now() / 1000 - timestamp) > 60) return { status: 401, body: { error: 'stale' } };
    if (signature !== expected) return { status: 401, body: { error: 'bad_signature' } };
    verified += 1;
    return { status: 200, body: { allowed: true, usage: { day: DAY, requests: 1, credits: 1 } } };
  });

  try {
    const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
    const result = await store.reserve({ day: DAY, requests: 1, limits: LIMITS });
    assert.equal(result.allowed, true);
    assert.equal(verified, 1);
    assert.deepEqual(
      seen.map((entry) => `${entry.method} ${entry.url}`),
      ['POST /accounts/the-odds-api/reserve'],
    );
    assert.ok(isQuotaRequestId(seen[0]!.requestId), 'the client sends a bounded request id');
  } finally {
    await server.close();
  }
});

test('a wrong secret, a stale clock and a 5xx all make the store throw (fail closed)', async () => {
  const rejecting = await startServer(() => ({ status: 401, body: { error: 'bad_signature' } }));
  const failing = await startServer(() => ({ status: 503, body: { error: 'limits_not_configured' } }));
  try {
    const wrongSecret = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: rejecting.url, secret: SECRET }), 'the-odds-api');
    await assert.rejects(() => wrongSecret.reserve({ day: DAY, requests: 1, limits: LIMITS }), /HTTP 401/);

    const staleClock = { now: () => Date.now() - 10 * 60 * 1000 };
    const stale = new DurableObjectQuotaStore(
      new HttpQuotaStub({ baseUrl: rejecting.url, secret: SECRET, clock: staleClock }),
      'the-odds-api',
    );
    await assert.rejects(() => stale.reserve({ day: DAY, requests: 1, limits: LIMITS }), /HTTP 401/);

    const broken = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: failing.url, secret: SECRET }), 'the-odds-api');
    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store: broken });
    const decision = await guard.reserve(1, 'nba');
    assert.equal(decision.allowed, false);
    assert.equal(decision.degraded, true);
    assert.match(decision.message ?? '', /quota store unavailable/i);
  } finally {
    await rejecting.close();
    await failing.close();
  }
});

test('an unreachable store refuses that read instead of allowing it', async () => {
  const store = new DurableObjectQuotaStore(
    new HttpQuotaStub({ baseUrl: 'http://127.0.0.1:9', secret: 'c'.repeat(32), timeoutMs: 400 }),
    'the-odds-api',
  );
  const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });
  const decision = await guard.reserve(1, 'mlb');
  assert.equal(decision.allowed, false);
  assert.equal(decision.degraded, true);
  assert.match(decision.message ?? '', /quota store unavailable/i);
  await assert.rejects(async () => store.read());

  const snapshot = await guard.snapshot();
  assert.equal(snapshot.storeReadable, false);
});

test('a durable endpoint and the pure decision agree on every reservation', async () => {
  let usage: QuotaUsage | null = null;
  const server = await startServer((_req, body) => {
    const request = JSON.parse(body) as { day: string; requests: number; limits: QuotaLimits };
    const result = applyReservation(usage, request);
    if (result.allowed) usage = result.usage;
    return { status: 200, body: result };
  });

  try {
    const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });

    assert.equal((await guard.reserve(1, 'mlb')).allowed, true);
    assert.equal((await guard.reserve(1, 'nba')).allowed, true);
    const third = await guard.reserve(1, 'nfl');
    assert.equal(third.allowed, false);
    assert.equal(third.code, 'quota_exhausted');
    assert.equal(usage!.requests, 2);
  } finally {
    await server.close();
  }
});

test('a refusing store is reported as unreadable, not as a healthy budget', async () => {
  const guard = new QuotaGuard({
    providerId: 'the-odds-api',
    limits: LIMITS,
    store: new RefusingQuotaStore('no durable store configured'),
  });
  const snapshot = await guard.snapshot();
  assert.equal(snapshot.storeKind, 'refusing');
  assert.equal(snapshot.storeReadable, false);
  assert.equal(snapshot.usage.requests, 0);
});

test('malformed persisted state is refused, never treated as a fresh budget', () => {
  const corrupt: unknown[] = [
    { day: DAY, requests: -40, credits: -40 },
    { day: DAY, requests: 1, credits: -1 },
    { day: DAY, requests: 1.5, credits: 1 },
    { day: DAY, requests: Number.NaN, credits: 1 },
    { day: DAY, requests: 1, credits: Number.POSITIVE_INFINITY },
    { day: 'yesterday', requests: 1, credits: 1 },
    { day: '2026-13-45', requests: 1, credits: 1 },
    { requests: 1, credits: 1 },
    { day: DAY, requests: '1', credits: 1 },
    [],
    'usage',
  ];

  for (const raw of corrupt) {
    assert.throws(() => parseStoredUsage(raw), QuotaConfigurationError, `should reject ${JSON.stringify(raw)}`);
    const result = applyReservation(raw as QuotaUsage, { day: DAY, requests: 1, limits: LIMITS });
    assert.equal(result.allowed, false, `must not allow with ${JSON.stringify(raw)}`);
    assert.equal(result.degraded, true);
    assert.equal(result.code, 'guard_blocked');
    assert.match(result.message ?? '', /stored quota state is unusable/);
  }

  // A day ahead of today cannot be a legitimate write.
  assert.throws(() => parseStoredUsage({ day: '2099-01-01', requests: 0, credits: 0 }, DAY));

  // Absent state is legitimately empty; a well-formed state is accepted.
  assert.equal(parseStoredUsage(null), null);
  assert.deepEqual(parseStoredUsage({ day: DAY, requests: 3, credits: 2.5 }), { day: DAY, requests: 3, credits: 2.5 });
});

test('the authoritative account limits cannot be raised by a reservation', () => {
  const config = JSON.stringify({
    'the-odds-api': { dailyRequests: 200, dailyCredits: 200, creditsPerRequest: 1, reserveCredits: 10 },
  });
  const authoritative = parseAccountLimits(config, 'the-odds-api');
  assert.deepEqual(authoritative, { dailyRequests: 200, dailyCredits: 200, creditsPerRequest: 1, reserveCredits: 10 });

  const greedy = effectiveLimits(authoritative, { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 });
  assert.equal(greedy.dailyRequests, 200);
  assert.equal(greedy.dailyCredits, 200);

  const free = effectiveLimits(authoritative, { creditsPerRequest: 0 });
  assert.equal(free.creditsPerRequest, 1, 'the configured price is a floor');

  const stricter = effectiveLimits(authoritative, { dailyRequests: 5, reserveCredits: 2 });
  assert.equal(stricter.dailyRequests, 5, 'a caller may ask to be stricter');
  assert.equal(stricter.reserveCredits, 10, 'the reserve is a floor too');

  // Unlimited in the configuration stays unlimited; the caller cannot widen past it.
  const unlimited = parseAccountLimits(
    JSON.stringify({ x: { dailyRequests: null, dailyCredits: null, creditsPerRequest: 0.5 } }),
    'x',
  );
  assert.equal(effectiveLimits(unlimited, { dailyRequests: 10 }).dailyRequests, 10);

  assert.throws(() => parseAccountLimits(undefined, 'x'), QuotaConfigurationError);
  assert.throws(() => parseAccountLimits('{not json', 'x'), QuotaConfigurationError);
  assert.throws(() => parseAccountLimits(config, 'someone-else'), /no entry/);
  assert.throws(
    () => parseAccountLimits(JSON.stringify({ x: { dailyRequests: 10 } }), 'x'),
    /must set dailyCredits/,
  );
});

test('an invalid durable-store response is rejected rather than trusted', async () => {
  const responses = [
    { status: 200, body: { allowed: true, usage: { day: DAY, requests: -10, credits: -10 } } },
    { status: 200, body: { allowed: true, usage: { day: DAY, requests: 1, credits: Number.POSITIVE_INFINITY } } },
    { status: 200, body: { allowed: true, usage: { requests: 1, credits: 1 } } },
    { status: 200, body: { allowed: 'yes', usage: { day: DAY, requests: 1, credits: 1 } } },
    { status: 200, body: { usage: { day: DAY, requests: 1, credits: 1 } } },
  ];

  for (const response of responses) {
    const server = await startServer(() => response);
    try {
      const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
      await assert.rejects(() => store.reserve({ day: DAY, requests: 1, limits: LIMITS }), QuotaStoreError);
      const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });
      const decision = await guard.reserve(1, 'mlb');
      assert.equal(decision.allowed, false, `must refuse for ${JSON.stringify(response.body)}`);
      assert.equal(decision.degraded, true);
    } finally {
      await server.close();
    }
  }
});

test('an unreadable usage response is an error, not an empty budget', async () => {
  const server = await startServer(() => ({ status: 200, body: { day: DAY, requests: -1, credits: 1 } }));
  try {
    const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
    await assert.rejects(() => store.read(), /unusable|whole number/);
    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });
    const snapshot = await guard.snapshot();
    assert.equal(snapshot.storeReadable, false);
  } finally {
    await server.close();
  }
});

test('a retry after a committed reservation is answered from the idempotency ledger', async () => {
  // The hard case: the object committed, then the connection died. The client
  // retries the same request id and must not be charged twice.
  let usage: QuotaUsage | null = null;
  const seenIds: string[] = [];
  const responses = new Map<string, unknown>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const requestId = String(req.headers['x-quota-request-id'] ?? '');
      seenIds.push(requestId);
      const request = JSON.parse(body) as { day: string; requests: number; limits: QuotaLimits };
      if (!responses.has(requestId)) {
        const result = applyReservation(usage, request);
        if (result.allowed) usage = result.usage;
        responses.set(requestId, result);
        // Commit, then lose the connection before the client sees the answer.
        req.socket.destroy();
        return;
      }
      const cached = responses.get(requestId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...(cached as object), replayed: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: `http://127.0.0.1:${port}`, secret: SECRET }), 'the-odds-api');
    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });
    const decision = await guard.reserve(1, 'mlb');
    assert.equal(decision.allowed, true);
    assert.equal(seenIds.length, 2, 'exactly one retry');
    assert.equal(seenIds[0], seenIds[1], 'the retry reuses the request id');
    assert.equal(usage!.requests, 1, 'one reservation was charged, not two');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('two independent stores share one account-level budget', async () => {
  // Two clients = two app instances: separate stubs, separate connections, one
  // account. The shared counter is the server's, keyed by the account in the URL.
  let usage: QuotaUsage | null = null;
  const server = await startServer((req, body) => {
    const action = req.url?.split('/').pop();
    if (action === 'usage') return { status: 200, body: usage };
    const request = JSON.parse(body) as { day: string; requests: number; limits: QuotaLimits };
    const result = applyReservation(usage, request);
    if (result.allowed) usage = result.usage;
    return { status: 200, body: result };
  });

  try {
    const instanceA = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
    const instanceB = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret: SECRET }), 'the-odds-api');
    const guardA = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store: instanceA });
    const guardB = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store: instanceB });

    const results = await Promise.all([
      guardA.reserve(1, 'mlb'),
      guardB.reserve(1, 'edgeboard'),
      guardA.reserve(1, 'nba'),
      guardB.reserve(1, 'nfl'),
    ]);
    assert.equal(results.filter((result) => result.allowed).length, 2, 'the limit is account-wide, not per instance');
    assert.equal(usage!.requests, 2);
  } finally {
    await server.close();
  }
});
