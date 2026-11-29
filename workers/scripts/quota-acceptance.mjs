#!/usr/bin/env node
/**
 * Acceptance suite for a deployed quota Worker (staging first).
 *
 * It is a *client* of the service — plain fetch and HMAC, no Wrangler, no
 * Cloudflare SDK — so it exercises exactly what the application will do: the
 * signature contract, the request-id contract, and the object's decision. That
 * makes it safe to run from any machine, and safe to hand to another owner.
 *
 * Usage:
 *
 *   QUOTA_BASE_URL=https://sportsedge-quota-staging.<subdomain>.workers.dev \
 *   QUOTA_SHARED_SECRET=<staging secret, not production> \
 *   node scripts/quota-acceptance.mjs --allow-seed
 *
 * `--allow-seed` is required: the suite seeds synthetic accounts to a known
 * state so it is repeatable. Staging sets QUOTA_TEST_SEED and
 * QUOTA_TEST_SEED_PREFIX=synthetic-, so seeding cannot reach a real account.
 * Without the flag the suite refuses to run rather than give false confidence.
 *
 * Exit code is 0 only when every check passes.
 */

import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.QUOTA_BASE_URL ?? '').replace(/\/+$/, '');
const SECRET = process.env.QUOTA_SHARED_SECRET ?? '';
const ALLOW_SEED = process.argv.includes('--allow-seed');

const TODAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

if (!BASE || !/^https?:\/\//.test(BASE)) {
  console.error('QUOTA_BASE_URL must be an absolute http(s) URL, e.g. https://sportsedge-quota-staging.<sub>.workers.dev');
  process.exit(2);
}
if (SECRET.length < 16) {
  console.error('QUOTA_SHARED_SECRET must be set (the staging secret, never the production one)');
  process.exit(2);
}
if (!ALLOW_SEED) {
  console.error('refusing to run without --allow-seed: every check seeds a synthetic account to a known state');
  process.exit(2);
}

/* ───────────────────────── transport ───────────────────────── */

const sign = (timestamp, method, path, requestId, body, secret = SECRET) =>
  createHmac('sha256', secret).update([timestamp, method, path, requestId ?? '', body ?? ''].join('\n')).digest('hex');

const newId = () => randomUUID().replace(/-/g, '');

async function raw(path, { method = 'GET', body = '', requestId = '', secret = SECRET, unsigned = false, timestamp, base = BASE } = {}) {
  const issuedAt = timestamp ?? Math.floor(Date.now() / 1000);
  const headers = unsigned
    ? {}
    : {
        'content-type': 'application/json',
        'x-quota-timestamp': String(issuedAt),
        'x-quota-signature': sign(issuedAt, method, path, requestId, body, secret),
        ...(requestId ? { 'x-quota-request-id': requestId } : {}),
      };
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

const call = (account, action, opts = {}) => {
  const requestId = opts.requestId ?? (action === 'reserve' ? newId() : '');
  return raw(`/accounts/${encodeURIComponent(account)}/${action}`, {
    method: action === 'reserve' ? 'POST' : 'GET',
    body: opts.body ?? '',
    requestId,
    ...opts,
  });
};

const reserve = (account, { requests = 1, limits, day, ...opts } = {}) =>
  call(account, 'reserve', {
    body: JSON.stringify({ ...(day ? { day } : {}), requests, ...(limits ? { limits } : {}) }),
    ...opts,
  });

const seed = async (account, usage) => {
  const body = JSON.stringify({ account, usage });
  return raw('/test/seed', { method: 'POST', body });
};

/* ───────────────────────── assertions ───────────────────────── */

const results = [];
let failures = 0;

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

const check = async (name, fn) => {
  try {
    await fn();
    results.push({ check: name, result: 'pass' });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    results.push({ check: name, result: 'fail', detail: error.message });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
};

/** Sign a request but send a different body: the signature must catch it. */
const tampered = async (path, requestId, signedBody, sentBody) => {
  const timestamp = Math.floor(Date.now() / 1000);
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-quota-timestamp': String(timestamp),
      'x-quota-signature': sign(timestamp, 'POST', path, requestId, signedBody),
      'x-quota-request-id': requestId,
    },
    body: sentBody,
  });
  return response.status;
};

/* ─────────────────── lost-response proxy ─────────────────── */
/**
 * Forwards a reservation to the real Worker, waits for the Worker's answer — so
 * the object has definitely committed — and then kills the client socket
 * without replying. That is exactly "the reservation succeeded but the response
 * was lost", which no in-process fake can reproduce.
 */
const startLossyProxy = async (dropResponses = 1) => {
  let remaining = dropResponses;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['content-length'];
        const upstream = await fetch(`${BASE}${req.url}`, {
          method: req.method,
          headers,
          ...(body ? { body } : {}),
          signal: AbortSignal.timeout(15_000),
        });
        const text = Buffer.from(await upstream.arrayBuffer());
        if (remaining > 0) {
          remaining -= 1;
          req.socket.destroy(); // committed upstream, never answered downstream
          return;
        }
        res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(text);
      } catch {
        req.socket.destroy();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
};

/* ───────────────────────── suite ───────────────────────── */

console.log(`target  ${BASE}`);
console.log(`day     ${TODAY} (UTC)\n`);

await check('health is public and carries no budget data', async () => {
  const response = await fetch(`${BASE}/health`);
  expect(response.status === 200, `expected 200, got ${response.status}`);
  const body = await response.json();
  expect(body.status === 'ok' && body.service === 'sportsedge-quota', `unexpected health body: ${JSON.stringify(body)}`);
});

await check('unauthenticated callers are rejected before anything else', async () => {
  const unsigned = await call('synthetic-odds-primary', 'reserve', { body: '{}', unsigned: true });
  expect(unsigned.status === 401, `unsigned: expected 401, got ${unsigned.status}`);
  const wrong = await call('synthetic-odds-primary', 'reserve', { body: '{}', secret: 'wrong-secret-value-32-characters' });
  expect(wrong.status === 401 && wrong.body.error === 'bad_signature', `wrong secret: ${wrong.status} ${JSON.stringify(wrong.body)}`);
  const usage = await call('synthetic-odds-primary', 'usage', { unsigned: true });
  expect(usage.status === 401, `unauthenticated usage: expected 401, got ${usage.status}`);
});

await check('stale requests are rejected as stale, not mistaken for duplicates', async () => {
  const stale = await call('synthetic-odds-primary', 'reserve', {
    body: JSON.stringify({ requests: 1 }),
    timestamp: Math.floor(Date.now() / 1000) - 300,
  });
  expect(stale.status === 401 && stale.body.error === 'stale', `expected 401 stale, got ${stale.status} ${JSON.stringify(stale.body)}`);
});

await check('a tampered body is rejected by the signature', async () => {
  const path = '/accounts/synthetic-odds-primary/reserve';
  const requestId = newId();
  const status = await tampered(path, requestId, JSON.stringify({ requests: 1 }), JSON.stringify({ requests: 100 }));
  expect(status === 401, `tampered body: expected 401, got ${status}`);
});

await check('a reservation without a request id is refused', async () => {
  // requestId:'' keeps the signature valid (the Worker signs an empty id) but
  // omits the header, so the shape check — not authentication — must stop it.
  const result = await call('synthetic-odds-primary', 'reserve', { body: JSON.stringify({ requests: 1 }), requestId: '' });
  expect(result.status === 400 && result.body.error === 'missing_request_id', `${result.status} ${JSON.stringify(result.body)}`);
});

await check('staging cannot reserve against the real provider account', async () => {
  const result = await reserve('the-odds-api', { requests: 1 });
  expect(result.status === 503 && result.body.error === 'limits_not_configured', `${result.status} ${JSON.stringify(result.body)}`);
});

await check('an unconfigured synthetic account cannot be spent from', async () => {
  const result = await reserve('synthetic-not-configured', { requests: 1, limits: { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 } });
  expect(result.status === 503, `expected 503, got ${result.status}`);
});

await check('the test seed route refuses non-synthetic accounts', async () => {
  const result = await seed('the-odds-api', { day: TODAY, requests: 0, credits: 0 });
  expect(result.status === 403 && result.body.error === 'forbidden_account', `${result.status} ${JSON.stringify(result.body)}`);
});

await check('one reservation is charged exactly once and is readable', async () => {
  await seed('synthetic-odds-primary', { day: TODAY, requests: 0, credits: 0 });
  const first = await reserve('synthetic-odds-primary', { requests: 1, limits: { dailyRequests: 200, dailyCredits: 200, creditsPerRequest: 1 } });
  expect(first.status === 200 && first.body.allowed === true, `${first.status} ${JSON.stringify(first.body)}`);
  expect(first.body.usage.requests === 1 && first.body.usage.credits === 1, `usage after one call: ${JSON.stringify(first.body.usage)}`);
  expect(first.body.replayed === undefined, 'a first attempt must not be labelled a replay');
  const usage = await call('synthetic-odds-primary', 'usage');
  expect(usage.status === 200 && usage.body.requests === 1, `usage endpoint: ${usage.status} ${JSON.stringify(usage.body)}`);
});

await check('a duplicate request id is answered from the ledger, not charged again', async () => {
  await seed('synthetic-odds-primary', { day: TODAY, requests: 0, credits: 0 });
  const requestId = newId();
  const body = JSON.stringify({ requests: 1, limits: { dailyRequests: 200, dailyCredits: 200, creditsPerRequest: 1 } });
  const first = await call('synthetic-odds-primary', 'reserve', { body, requestId });
  const second = await call('synthetic-odds-primary', 'reserve', { body, requestId });
  const third = await call('synthetic-odds-primary', 'reserve', { body, requestId });
  expect(first.body.replayed === undefined, 'first attempt must not be a replay');
  expect(second.body.replayed === true && third.body.replayed === true, 'duplicates must be labelled replayed');
  expect(second.body.usage.requests === 1, `duplicate changed usage: ${JSON.stringify(second.body.usage)}`);
  const usage = await call('synthetic-odds-primary', 'usage');
  expect(usage.body.requests === 1, `usage after three identical attempts: ${JSON.stringify(usage.body)}`);
});

await check('a lost response never becomes a second charge', async () => {
  await seed('synthetic-odds-primary', { day: TODAY, requests: 0, credits: 0 });
  const proxy = await startLossyProxy(1);
  const path = '/accounts/synthetic-odds-primary/reserve';
  const requestId = newId();
  const body = JSON.stringify({ requests: 1, limits: { dailyRequests: 200, dailyCredits: 200, creditsPerRequest: 1 } });
  try {
    let lost = false;
    try {
      await raw(path, { method: 'POST', body, requestId, base: proxy.base });
    } catch {
      lost = true; // the reservation was applied; the answer never arrived
    }
    expect(lost, 'the proxy was supposed to drop the response');

    // The client retries the SAME request id, as the app does on a network error.
    const retry = await raw(path, { method: 'POST', body, requestId });
    expect(retry.status === 200, `retry: expected 200, got ${retry.status}`);
    expect(retry.body.replayed === true, `retry must be served from the ledger, got ${JSON.stringify(retry.body)}`);
    const usage = await call('synthetic-odds-primary', 'usage');
    expect(usage.body.requests === 1, `lost response charged ${usage.body.requests} times`);
  } finally {
    await proxy.close();
  }
});

await check('a different request id is a different reservation', async () => {
  const before = await call('synthetic-odds-primary', 'usage');
  const result = await reserve('synthetic-odds-primary', { requests: 1 });
  expect(result.body.allowed === true && result.body.replayed === undefined, JSON.stringify(result.body));
  expect(result.body.usage.requests === before.body.requests + 1, 'a fresh id must be charged');
});

await check('the Worker limits cannot be raised by the caller', async () => {
  await seed('synthetic-tiny', { day: TODAY, requests: 0, credits: 0 });
  const greedy = { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 };
  const attempts = [];
  for (let i = 0; i < 4; i += 1) attempts.push(await reserve('synthetic-tiny', { requests: 1, limits: greedy }));
  const allowed = attempts.filter((attempt) => attempt.body.allowed === true);
  expect(allowed.length === 3, `expected 3 allowed against the configured cap, got ${allowed.length}`);
  expect(attempts[3].body.allowed === false && attempts[3].body.code === 'quota_exhausted', `4th: ${JSON.stringify(attempts[3].body)}`);
  const usage = await call('synthetic-tiny', 'usage');
  expect(usage.body.requests === 3, `usage: ${JSON.stringify(usage.body)}`);
});

await check('the per-call cost cannot be declared free', async () => {
  await seed('synthetic-floor', { day: TODAY, requests: 0, credits: 0 });
  const free = { dailyRequests: null, dailyCredits: 2, creditsPerRequest: 0 };
  const first = await reserve('synthetic-floor', { requests: 1, limits: free });
  const second = await reserve('synthetic-floor', { requests: 1, limits: free });
  expect(first.body.allowed === true, `first: ${JSON.stringify(first.body)}`);
  expect(second.body.allowed === false, 'a second call must not fit in a 2-credit budget priced at 0');
  const usage = await call('synthetic-floor', 'usage');
  expect(usage.body.credits === 2, `credits charged: ${JSON.stringify(usage.body)}`);
});

await check('two application instances share one account budget', async () => {
  await seed('synthetic-shared', { day: TODAY, requests: 0, credits: 0 });
  // Two clients, no shared memory: what two app instances look like.
  const clientA = () => reserve('synthetic-shared', { requests: 1 });
  const clientB = () => reserve('synthetic-shared', { requests: 1 });
  const results = await Promise.all([clientA(), clientB(), clientA(), clientB()]);
  expect(results.filter((result) => result.body.allowed === true).length === 3, 'exactly the configured 3 calls fit');
  const usage = await call('synthetic-shared', 'usage');
  expect(usage.body.requests === 3, `one account-level counter, got ${JSON.stringify(usage.body)}`);
});

await check('corrupt persisted state refuses to spend and is reported as unreadable', async () => {
  const negative = await seed('synthetic-corrupt', { day: TODAY, requests: -5, credits: -5 });
  expect(negative.status === 200, `seed failed: ${negative.status} ${JSON.stringify(negative.body)}`);
  const refused = await reserve('synthetic-corrupt', { requests: 1 });
  expect(refused.body.allowed === false, `negative counters must refuse: ${JSON.stringify(refused.body)}`);
  expect(refused.body.degraded === true && refused.body.code === 'guard_blocked', `expected a degraded guard refusal, got ${JSON.stringify(refused.body)}`);
  const unreadable = await call('synthetic-corrupt', 'usage');
  expect(unreadable.status === 500 && unreadable.body.error === 'unusable_state', `usage must not report zero: ${unreadable.status} ${JSON.stringify(unreadable.body)}`);

  const repaired = await seed('synthetic-corrupt', { day: TODAY, requests: 1, credits: 1 });
  expect(repaired.status === 200, 'a known-good state can be restored by the audited seed route');
  const resumed = await reserve('synthetic-corrupt', { requests: 1 });
  expect(resumed.body.allowed === true && resumed.body.usage.requests === 2, `after repair: ${JSON.stringify(resumed.body)}`);
});

await check('UTC rollover starts a new day without resetting early', async () => {
  await seed('synthetic-odds-secondary', { day: YESTERDAY, requests: 199, credits: 199 });
  const result = await reserve('synthetic-odds-secondary', { requests: 1 });
  expect(result.body.allowed === true, `a yesterday-full account must be usable today: ${JSON.stringify(result.body)}`);
  expect(result.body.usage.day === TODAY, `day must be the server's UTC day, got ${result.body.usage.day}`);
  expect(result.body.usage.requests === 1, `today's counter must start fresh: ${JSON.stringify(result.body.usage)}`);
});

await check('oversized and malformed input is refused without being booked', async () => {
  const big = await call('synthetic-tiny', 'reserve', { body: JSON.stringify({ requests: 1, padding: 'x'.repeat(5000) }) });
  expect(big.status === 413, `oversized body: expected 413, got ${big.status}`);
  const tooMany = await reserve('synthetic-tiny', { requests: 101 });
  expect(tooMany.status === 400, `requests=101: expected 400, got ${tooMany.status}`);
  const zero = await reserve('synthetic-tiny', { requests: 0 });
  expect(zero.status === 400, `requests=0: expected 400, got ${zero.status}`);
});

/* ───────────────────────── summary ───────────────────────── */

console.log(`\n${results.length - failures}/${results.length} checks passed`);
if (failures > 0) {
  console.log('\nFAILED');
  for (const failure of results.filter((r) => r.result === 'fail')) console.log(`  - ${failure.check}: ${failure.detail}`);
  process.exit(1);
}
console.log('ACCEPTED');
