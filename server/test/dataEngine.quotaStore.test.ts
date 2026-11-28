/**
 * The store-resolution rule and the HTTP quota client, tested without Cloudflare.
 *
 * These tests exist because the dangerous failure here is silent: a guard that
 * falls back to an in-process counter in production looks healthy and spends the
 * account budget once per instance. Each case below pins one part of "that
 * cannot happen".
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { HttpQuotaStub, RefusingQuotaStore, resolveQuotaStore } from '../src/lib/dataEngine/quotaHttp.js';
import { QuotaGuard } from '../src/lib/dataEngine/rateLimit.js';
import { DurableObjectQuotaStore, applyReservation, type QuotaUsage } from '../src/lib/dataEngine/quotaStore.js';

const LIMITS = { dailyRequests: 2, dailyCredits: 2, creditsPerRequest: 1 } as const;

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
  const resolved = resolveQuotaStore(
    { SPORTSEDGE_SHARED_ENV: 'true' },
    { accountId: 'the-odds-api' },
  );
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

test('the client signs exactly what the Worker verifies', async () => {
  const secret = 'shared-secret-for-tests-32-chars';
  const seen: string[] = [];
  const server = await startServer((req, body) => {
    const timestamp = Number(req.headers['x-quota-timestamp']);
    const signature = String(req.headers['x-quota-signature'] ?? '');
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}\n${req.method}\n${req.url}\n${body}`)
      .digest('hex');
    seen.push(`${req.method} ${req.url}`);
    const fresh = Math.abs(Date.now() / 1000 - timestamp) <= 60;
    if (!fresh) return { status: 401, body: { error: 'stale' } };
    if (signature !== expected) return { status: 401, body: { error: 'bad_signature' } };
    return { status: 200, body: { allowed: true, usage: { day: '2026-11-28', requests: 1, credits: 1 } } };
  });

  try {
    const store = new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: server.url, secret }), 'the-odds-api');
    const result = await store.reserve({ day: '2026-11-28', requests: 1, limits: LIMITS });
    assert.equal(result.allowed, true);
    assert.deepEqual(seen, ['POST /accounts/the-odds-api/reserve']);
  } finally {
    await server.close();
  }
});

test('a wrong secret and a stale timestamp both make the store throw (fail closed)', async () => {
  const server = await startServer(() => ({ status: 401, body: { error: 'bad_signature' } }));
  try {
    const wrongSecret = new DurableObjectQuotaStore(
      new HttpQuotaStub({ baseUrl: server.url, secret: 'b'.repeat(32) }),
      'the-odds-api',
    );
    await assert.rejects(() => wrongSecret.reserve({ day: '2026-11-28', requests: 1, limits: LIMITS }), /HTTP 401/);

    const staleClock = { now: () => Date.now() - 10 * 60 * 1000 };
    const stale = new DurableObjectQuotaStore(
      new HttpQuotaStub({ baseUrl: server.url, secret: 'b'.repeat(32), clock: staleClock }),
      'the-odds-api',
    );
    await assert.rejects(() => stale.reserve({ day: '2026-11-28', requests: 1, limits: LIMITS }), /HTTP 401/);

    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store: wrongSecret });
    const decision = await guard.reserve(1, 'nba');
    assert.equal(decision.allowed, false);
    assert.equal(decision.degraded, true);
  } finally {
    await server.close();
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
});

test('a durable endpoint and the pure decision agree on every reservation', async () => {
  // The stub server applies the same pure function the Worker's object does.
  let usage: QuotaUsage | null = null;
  const server = await startServer((_req, body) => {
    const request = JSON.parse(body) as { day: string; requests: number; limits: typeof LIMITS };
    const result = applyReservation(usage, request);
    if (result.allowed) usage = result.usage;
    return { status: 200, body: result };
  });

  try {
    const store = new DurableObjectQuotaStore(
      new HttpQuotaStub({ baseUrl: server.url, secret: 'd'.repeat(32) }),
      'the-odds-api',
    );
    const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });

    const first = await guard.reserve(1, 'mlb');
    const second = await guard.reserve(1, 'nba');
    const third = await guard.reserve(1, 'nfl');

    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);
    assert.equal(third.allowed, false);
    assert.equal(third.code, 'quota_exhausted');
    assert.equal(usage!.requests, 2);
  } finally {
    await server.close();
  }
});

test('a refusing store is reported as unreadable, not as a healthy budget', async () => {
  const store = new RefusingQuotaStore('no durable store configured');
  const guard = new QuotaGuard({ providerId: 'the-odds-api', limits: LIMITS, store });
  const snapshot = await guard.snapshot();
  assert.equal(snapshot.storeKind, 'refusing');
  assert.equal(snapshot.storeReadable, false);
  assert.equal(snapshot.usage.requests, 0);
});
