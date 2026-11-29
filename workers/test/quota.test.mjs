/**
 * Integration tests for the quota Worker, run against real workerd locally.
 *
 * `wrangler dev --local` starts the same runtime that serves production, with a
 * local SQLite-backed Durable Object. Nothing here touches Cloudflare, spends a
 * credit, or needs an account: that is the point — the properties being tested
 * (atomicity, persistence, authoritative limits, idempotent duplicates,
 * corruption handling) are runtime properties, and a fake in-process object
 * would not prove them.
 *
 * Prerequisites: `cd workers && npm ci` (wrangler + workerd).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const WORKERS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = 'test/fixtures/quota.test.wrangler.jsonc';
const PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'test-secret-value-32-characters-long';
const PERSIST = mkdtempSync(join(tmpdir(), 'sportsedge-quota-'));
const DAY = '2026-11-28';

let child = null;

const start = async () => {
  child = spawn(
    join(WORKERS_DIR, 'node_modules', '.bin', 'wrangler'),
    [
      'dev',
      '--config', CONFIG,
      '--local',
      '--port', String(PORT),
      '--persist-to', PERSIST,
      '--var', `QUOTA_SHARED_SECRET:${SECRET}`,
      '--log-level', 'warn',
    ],
    { cwd: WORKERS_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('quota worker did not become ready on port ' + PORT);
};

const stop = async () => {
  if (!child) return;
  const pid = child.pid;
  child = null;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // already gone
  }
  await new Promise((resolve) => setTimeout(resolve, 2500));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
};

const sign = (timestamp, method, path, requestId, body, secret = SECRET) =>
  createHmac('sha256', secret)
    .update([timestamp, method, path, requestId ?? '', body ?? ''].join('\n'))
    .digest('hex');

const newId = () => randomUUID().replace(/-/g, '');

const raw = async (path, { method = 'GET', body = '', requestId = '', secret = SECRET, unsigned = false, timestamp } = {}) => {
  const issuedAt = timestamp ?? Math.floor(Date.now() / 1000);
  const headers = {
    'content-type': 'application/json',
    'x-quota-timestamp': String(issuedAt),
    'x-quota-signature': sign(issuedAt, method, path, requestId, body, secret),
    ...(requestId ? { 'x-quota-request-id': requestId } : {}),
  };
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: unsigned ? {} : headers,
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
};

const call = async (account, action, opts = {}) => {
  const requestId = opts.requestId ?? (action === 'reserve' ? newId() : '');
  return raw(`/accounts/${encodeURIComponent(account)}/${action}`, {
    method: action === 'reserve' ? 'POST' : 'GET',
    body: opts.body ?? '',
    requestId,
    ...opts,
  });
};

/** Calls `reserve` without the request-id header, to test rejection. */
const reserveWithoutId = (account, body) => raw(`/accounts/${account}/reserve`, { method: 'POST', body });

const reserve = (account, day, requests = 1, limits, opts = {}) =>
  call(account, 'reserve', {
    body: JSON.stringify({ day, requests, ...(limits ? { limits } : {}) }),
    ...opts,
  });

const seed = (account, usage) => {
  const body = JSON.stringify({ account, usage });
  return raw('/test/seed', { method: 'POST', body });
};

before(async () => {
  await start();
});

after(async () => {
  await stop();
});

test('health is public and carries no budget data', async () => {
  const response = await fetch(`${BASE}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', service: 'sportsedge-quota' });
});

test('unsigned, badly signed, stale and tampered requests are rejected', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };
  const body = JSON.stringify({ day: DAY, requests: 1, limits });

  const unsigned = await call('auth-a', 'reserve', { body, unsigned: true });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.body.error, 'missing');

  const wrongSecret = await call('auth-a', 'reserve', { body, secret: 'not-the-secret-32-characters-long' });
  assert.equal(wrongSecret.status, 401);
  assert.equal(wrongSecret.body.error, 'bad_signature');

  const stale = await call('auth-a', 'reserve', {
    body,
    timestamp: Math.floor(Date.now() / 1000) - 300,
  });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error, 'stale', 'staleness is its own rejection, not a duplicate');

  // Body tampered after signing: the signature covers it.
  const path = '/accounts/auth-a/reserve';
  const requestId = newId();
  const timestamp = Math.floor(Date.now() / 1000);
  const tampered = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-quota-timestamp': String(timestamp),
      'x-quota-signature': sign(timestamp, 'POST', path, requestId, body),
      'x-quota-request-id': requestId,
    },
    body: JSON.stringify({ day: DAY, requests: 5, limits }),
  });
  assert.equal(tampered.status, 401);

  // Request id swapped after signing: the signature covers it too.
  const swapped = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-quota-timestamp': String(timestamp),
      'x-quota-signature': sign(timestamp, 'POST', path, newId(), body),
      'x-quota-request-id': requestId,
    },
    body,
  });
  assert.equal(swapped.status, 401);

  // No request id at all: refused before any spend.
  const missingId = await reserveWithoutId('auth-a', body);
  assert.equal(missingId.status, 400);
  assert.equal(missingId.body.error, 'missing_request_id');
});

test('a valid reservation is recorded and the usage endpoint agrees', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };
  const first = await reserve('unit-a', DAY, 1, limits);
  assert.equal(first.status, 200);
  assert.equal(first.body.allowed, true);
  assert.equal(first.body.replayed, undefined);
  assert.equal(first.body.usage.requests, 1);
  assert.equal(first.body.usage.day, DAY);

  const usage = await call('unit-a', 'usage');
  assert.equal(usage.status, 200);
  assert.equal(usage.body.requests, 1);
});

test('the last credit has exactly one winner', async () => {
  const limits = { dailyRequests: null, dailyCredits: 1, creditsPerRequest: 1 };
  const results = await Promise.all(Array.from({ length: 10 }, () => reserve('unit-race', DAY, 1, limits)));
  assert.equal(results.filter((result) => result.body?.allowed === true).length, 1);
  const usage = await call('unit-race', 'usage');
  assert.equal(usage.body.credits, 1);
});

test('the budget refuses beyond its limits with a reason, not silently', async () => {
  const limits = { dailyRequests: 2, dailyCredits: 2, creditsPerRequest: 1 };
  const first = await reserve('unit-b', DAY, 1, limits);
  const second = await reserve('unit-b', DAY, 1, limits);
  const third = await reserve('unit-b', DAY, 1, limits);
  assert.equal(first.body.allowed, true);
  assert.equal(second.body.allowed, true);
  assert.equal(third.body.allowed, false);
  assert.equal(third.status, 200, 'a refusal is a decision, not a transport error');
  assert.equal(third.body.code, 'quota_exhausted');
  assert.match(third.body.message, /daily request budget exhausted/);
});

test('a new day starts a new count', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };
  await reserve('unit-day', '2026-11-27', 2, limits);
  const before = await call('unit-day', 'usage');
  assert.equal(before.body.day, '2026-11-27');
  assert.equal(before.body.requests, 2);

  const afterRollover = await reserve('unit-day', DAY, 1, limits);
  assert.equal(afterRollover.body.allowed, true);
  assert.equal(afterRollover.body.usage.day, DAY);
  assert.equal(afterRollover.body.usage.requests, 1);
});

test('a malformed body is rejected without being booked', async () => {
  const bad = await call('unit-bad', 'reserve', { body: '{not json' });
  assert.equal(bad.status, 400);
  const usage = await call('unit-bad', 'usage');
  assert.equal(usage.body, null);
});

test('the counter survives a restart of the runtime', async () => {
  const limits = { dailyRequests: 9, dailyCredits: 9, creditsPerRequest: 1 };
  await reserve('unit-persist', DAY, 2, limits);
  assert.equal((await call('unit-persist', 'usage')).body.requests, 2);

  await stop();
  await start();

  const afterRestart = await call('unit-persist', 'usage');
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.requests, 2, 'durable storage must survive the runtime restart');

  const next = await reserve('unit-persist', DAY, 1, limits);
  assert.equal(next.body.allowed, true);
  assert.equal(next.body.usage.requests, 3);
});

test('a reservation cannot raise the authoritative account limits', async () => {
  // Configured: 2 requests / 2 credits. The caller asks for a thousand of each.
  const greedy = { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 };
  const first = await reserve('unit-authz', DAY, 1, greedy);
  const second = await reserve('unit-authz', DAY, 1, greedy);
  const third = await reserve('unit-authz', DAY, 1, greedy);
  assert.equal(first.body.allowed, true);
  assert.equal(second.body.allowed, true);
  assert.equal(third.body.allowed, false, 'the Worker caps at its own configuration');
  assert.equal(third.body.code, 'quota_exhausted');
  assert.equal((await call('unit-authz', 'usage')).body.requests, 2);
});

test('a reservation cannot declare itself free', async () => {
  // Configured: 1 credit/day, 1 credit per call. The caller claims cost 0.
  const free = { dailyRequests: null, dailyCredits: 1, creditsPerRequest: 0 };
  const first = await reserve('unit-floor', DAY, 1, free);
  const second = await reserve('unit-floor', DAY, 1, free);
  assert.equal(first.body.allowed, true);
  assert.equal(second.body.allowed, false, 'creditsPerRequest is floored at the configured price');
  assert.equal((await call('unit-floor', 'usage')).body.credits, 1);
});

test('an account with no authoritative configuration refuses rather than spending', async () => {
  const unbounded = { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 };
  const result = await reserve('unit-unconfigured', DAY, 1, unbounded);
  assert.equal(result.status, 503);
  assert.equal(result.body.error, 'limits_not_configured');
  assert.equal((await call('unit-unconfigured', 'usage')).body, null, 'a refused configuration books nothing');
});

test('the same request id is charged once, however often it arrives', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };
  const requestId = newId();
  const body = JSON.stringify({ day: DAY, requests: 1, limits });

  const first = await call('unit-replay', 'reserve', { body, requestId });
  const duplicate = await call('unit-replay', 'reserve', { body, requestId });
  const duplicateAgain = await call('unit-replay', 'reserve', { body, requestId });

  assert.equal(first.body.allowed, true);
  assert.equal(first.body.usage.requests, 1);
  assert.equal(duplicate.body.allowed, true);
  assert.equal(duplicate.body.replayed, true);
  assert.equal(duplicateAgain.body.replayed, true);
  assert.equal(duplicate.body.usage.requests, 1, 'the duplicate consumes no extra quota');
  assert.equal((await call('unit-replay', 'usage')).body.requests, 1);

  // A different id is a different reservation, so it is charged: idempotency is
  // per request id, not "identical bodies are collapsed".
  const distinct = await call('unit-replay', 'reserve', { body, requestId: newId() });
  assert.equal(distinct.body.allowed, true);
  assert.equal(distinct.body.replayed, undefined);
  assert.equal((await call('unit-replay', 'usage')).body.requests, 2);
});

test('corrupt persisted state is refused, never reset to a fresh budget', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };

  const negative = await seed('unit-corrupt', { day: DAY, requests: -40, credits: -40 });
  assert.equal(negative.status, 200);
  const afterNegative = await reserve('unit-corrupt', DAY, 1, limits);
  assert.equal(afterNegative.body.allowed, false);
  assert.equal(afterNegative.body.degraded, true);
  assert.equal(afterNegative.body.code, 'guard_blocked');
  assert.match(afterNegative.body.message, /stored quota state is unusable/);
  assert.equal((await call('unit-corrupt', 'usage')).status, 500, 'unreadable, not zero');

  const nonNumeric = await seed('unit-corrupt', { day: DAY, requests: 'lots', credits: 1 });
  assert.equal(nonNumeric.status, 200);
  assert.equal((await reserve('unit-corrupt', DAY, 1, limits)).body.allowed, false);

  const nonFinite = await seed('unit-corrupt', { day: DAY, requests: 1, credits: 1e999 });
  assert.equal(nonFinite.status, 200);
  assert.equal((await reserve('unit-corrupt', DAY, 1, limits)).body.allowed, false);

  const future = await seed('unit-corrupt', { day: '2099-01-01', requests: 1, credits: 1 });
  assert.equal(future.status, 200);
  assert.equal((await reserve('unit-corrupt', DAY, 1, limits)).body.allowed, false);

  const noDay = await seed('unit-corrupt', { requests: 1, credits: 1 });
  assert.equal(noDay.status, 200);
  assert.equal((await reserve('unit-corrupt', DAY, 1, limits)).body.allowed, false);

  // Recovery: a known-good state is honoured again without a runtime restart.
  const repaired = await seed('unit-corrupt', { day: DAY, requests: 1, credits: 1 });
  assert.equal(repaired.status, 200);
  const resumed = await reserve('unit-corrupt', DAY, 1, limits);
  assert.equal(resumed.body.allowed, true);
  assert.equal(resumed.body.usage.requests, 2);
});

test('two independent application instances share one account budget', async () => {
  const limits = { dailyRequests: 3, dailyCredits: 3, creditsPerRequest: 1 };
  // Two clients with no shared memory: separate objects, separate ids, each one
  // what a separate app instance looks like to the Worker.
  const instanceA = { reserve: () => reserve('unit-shared', DAY, 1, limits) };
  const instanceB = { reserve: () => reserve('unit-shared', DAY, 1, limits) };

  const results = await Promise.all([
    instanceA.reserve(),
    instanceB.reserve(),
    instanceA.reserve(),
    instanceB.reserve(),
  ]);
  assert.equal(results.filter((result) => result.body.allowed === true).length, 3);
  const usage = await call('unit-shared', 'usage');
  assert.equal(usage.body.requests, 3, 'one account-level counter, not one per instance');
});
