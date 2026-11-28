/**
 * Integration tests for the quota Worker, run against real workerd locally.
 *
 * `wrangler dev --local` starts the same runtime that serves production, with a
 * local SQLite-backed Durable Object. Nothing here touches Cloudflare, spends a
 * credit, or needs an account: that is the point — the properties being tested
 * (atomicity, persistence, replay rejection) are runtime properties, and a fake
 * in-process object would not prove them.
 *
 * Prerequisites: `cd workers && npm ci` (wrangler + workerd).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const WORKERS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'test-secret-value-32-characters-long';
const PERSIST = mkdtempSync(join(tmpdir(), 'sportsedge-quota-'));

let child = null;

const start = async () => {
  child = spawn(
    join(WORKERS_DIR, 'node_modules', '.bin', 'wrangler'),
    [
      'dev',
      '--config', 'quota/wrangler.jsonc',
      '--local',
      '--port', String(PORT),
      '--persist-to', PERSIST,
      '--var', `QUOTA_SHARED_SECRET:${SECRET}`,
      '--var', 'QUOTA_TEST_DAY_OVERRIDE:true',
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

const sign = (timestamp, method, path, body, secret = SECRET) =>
  createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n${body}`).digest('hex');

const call = async (account, action, opts = {}) => {
  const path = `/accounts/${encodeURIComponent(account)}/${action}`;
  const body = opts.body ?? '';
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = opts.secret ?? SECRET;
  const headers = {
    'content-type': 'application/json',
    'x-quota-timestamp': String(timestamp),
    'x-quota-signature': sign(timestamp, opts.method ?? (action === 'reserve' ? 'POST' : 'GET'), path, body, secret),
  };
  const response = await fetch(`${BASE}${path}`, {
    method: opts.method ?? (action === 'reserve' ? 'POST' : 'GET'),
    headers: opts.unsigned ? {} : headers,
    ...(action === 'reserve' ? { body } : {}),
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

const reserve = (account, day, requests = 1, limits = { dailyRequests: 10, dailyCredits: 10, creditsPerRequest: 1 }) =>
  call(account, 'reserve', { body: JSON.stringify({ day, requests, limits }) });

before(async () => {
  await start();
});

after(async () => {
  await stop();
});

test('health is public and carries no budget data', async () => {
  const response = await fetch(`${BASE}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, { status: 'ok', service: 'sportsedge-quota' });
});

test('unsigned, wrongly signed and stale requests are rejected', async () => {
  const unsigned = await call('auth-a', 'reserve', {
    body: JSON.stringify({ day: '2026-11-28', requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } }),
    unsigned: true,
  });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.body.error, 'missing');

  const wrongSecret = await call('auth-a', 'reserve', {
    body: JSON.stringify({ day: '2026-11-28', requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } }),
    secret: 'not-the-secret-32-characters-long',
  });
  assert.equal(wrongSecret.status, 401);
  assert.equal(wrongSecret.body.error, 'bad_signature');

  const stale = await call('auth-a', 'reserve', {
    body: JSON.stringify({ day: '2026-11-28', requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } }),
    timestamp: Math.floor(Date.now() / 1000) - 300,
  });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error, 'stale');

  const tampered = await (async () => {
    const path = '/accounts/auth-a/reserve';
    const timestamp = Math.floor(Date.now() / 1000);
    const signedBody = JSON.stringify({ day: '2026-11-28', requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } });
    const signature = sign(timestamp, 'POST', path, signedBody);
    const response = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-quota-timestamp': String(timestamp), 'x-quota-signature': signature },
      body: JSON.stringify({ day: '2026-11-28', requests: 5, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } }),
    });
    return { status: response.status, body: await response.json() };
  })();
  assert.equal(tampered.status, 401);
});

test('a valid reservation is recorded and the usage endpoint agrees', async () => {
  const limits = { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 };
  const first = await reserve('unit-a', '2026-11-28', 1, limits);
  assert.equal(first.status, 200);
  assert.equal(first.body.allowed, true);
  assert.equal(first.body.usage.requests, 1);
  assert.equal(first.body.usage.day, '2026-11-28');

  const usage = await call('unit-a', 'usage');
  assert.equal(usage.status, 200);
  assert.equal(usage.body.requests, 1);
});

test('the last credit has exactly one winner', async () => {
  const limits = { dailyRequests: null, dailyCredits: 1, creditsPerRequest: 1 };
  const results = await Promise.all(
    Array.from({ length: 10 }, () => reserve('unit-race', '2026-11-28', 1, limits)),
  );
  const allowed = results.filter((result) => result.body?.allowed === true);
  assert.equal(allowed.length, 1, 'exactly one reservation may win the last credit');
  const usage = await call('unit-race', 'usage');
  assert.equal(usage.body.credits, 1);
});

test('the budget refuses beyond its limits with a reason, not silently', async () => {
  const limits = { dailyRequests: 2, dailyCredits: 2, creditsPerRequest: 1 };
  const first = await reserve('unit-b', '2026-11-28', 1, limits);
  const second = await reserve('unit-b', '2026-11-28', 1, limits);
  const third = await reserve('unit-b', '2026-11-28', 1, limits);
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

  const afterRollover = await reserve('unit-day', '2026-11-28', 1, limits);
  assert.equal(afterRollover.body.allowed, true);
  assert.equal(afterRollover.body.usage.day, '2026-11-28');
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
  await reserve('unit-persist', '2026-11-28', 2, limits);
  const before = await call('unit-persist', 'usage');
  assert.equal(before.body.requests, 2);

  await stop();
  await start();

  const afterRestart = await call('unit-persist', 'usage');
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.requests, 2, 'durable storage must survive the runtime restart');

  const next = await reserve('unit-persist', '2026-11-28', 1, limits);
  assert.equal(next.body.allowed, true);
  assert.equal(next.body.usage.requests, 3);
});
