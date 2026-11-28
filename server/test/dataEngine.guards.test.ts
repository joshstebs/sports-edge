import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryQuotaStore, QuotaGuard, TokenBucket } from '../src/lib/dataEngine/rateLimit.js';
import { ProviderHealthMonitor } from '../src/lib/dataEngine/health.js';
import {
  ProviderError,
  bodySignalsQuota,
  classifyHttpStatus,
  toProviderError,
} from '../src/lib/dataEngine/errors.js';

const START = Date.parse('2026-11-28T18:00:00.000Z');

function clockFrom(start = START) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test('the token bucket allows the burst, then refuses with a wait time', () => {
  const clock = clockFrom();
  const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 1, clock });
  assert.equal(bucket.take().allowed, true);
  assert.equal(bucket.take().allowed, true);
  const denied = bucket.take();
  assert.equal(denied.allowed, false);
  assert.ok((denied.retryAfterMs ?? 0) >= 900, 'about one second until a token returns');

  clock.advance(1000);
  assert.equal(bucket.take().allowed, true, 'refilled after the wait');
});

test('the daily request budget refuses the call that would cross it', async () => {
  const clock = clockFrom();
  const guard = new QuotaGuard({
    providerId: 'the-odds-api',
    limits: { dailyRequests: 2, dailyCredits: null, creditsPerRequest: 1 },
    clock,
  });
  assert.equal((await guard.reserve()).allowed, true);
  assert.equal((await guard.reserve()).allowed, true);
  const third = await guard.reserve();
  assert.equal(third.allowed, false);
  if (!third.allowed) {
    assert.equal(third.code, 'quota_exhausted');
    assert.match(third.message, /daily request budget exhausted \(2\/2\)/);
  }
});

test('credit protection keeps a reserve so routine refreshes cannot spend the tail', async () => {
  const clock = clockFrom();
  const guard = new QuotaGuard({
    providerId: 'the-odds-api',
    limits: { dailyRequests: null, dailyCredits: 10, creditsPerRequest: 4, reserveCredits: 2 },
    clock,
  });
  const first = await guard.reserve();
  assert.equal(first.allowed, true);
  const second = await guard.reserve();
  assert.equal(second.allowed, true);
  // 8 spent, 4 more would exceed 10 - 2 reserve.
  const third = await guard.reserve();
  assert.equal(third.allowed, false);
  if (!third.allowed) assert.match(third.message, /daily credit budget/);
});

test('budgets roll over at UTC midnight', async () => {
  const clock = clockFrom(Date.parse('2026-11-28T23:59:00.000Z'));
  const guard = new QuotaGuard({
    providerId: 'p',
    limits: { dailyRequests: 1, dailyCredits: null, creditsPerRequest: 1 },
    store: new MemoryQuotaStore(),
    clock,
  });
  assert.equal((await guard.reserve()).allowed, true);
  assert.equal((await guard.reserve()).allowed, false);
  clock.advance(2 * 60 * 1000);
  const nextDay = await guard.reserve();
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.allowed && nextDay.usage.day, '2026-11-29');
});

test('the circuit opens after repeated failures, waits, then allows one trial', () => {
  const clock = clockFrom();
  const monitor = new ProviderHealthMonitor({ providerId: 'p', openAfterFailures: 3, cooldownMs: 60_000, clock });
  assert.equal(monitor.canAttempt().allowed, true);
  monitor.recordFailure('server_error');
  monitor.recordFailure('server_error');
  assert.equal(monitor.canAttempt().state, 'closed');
  monitor.recordFailure('server_error');
  const open = monitor.canAttempt();
  assert.equal(open.allowed, false);
  assert.equal(open.state, 'open');
  assert.ok((open.retryAfterMs ?? 0) > 0);

  clock.advance(60_000);
  const trial = monitor.canAttempt();
  assert.equal(trial.allowed, true);
  assert.equal(trial.state, 'half_open');
  assert.equal(monitor.canAttempt().allowed, false, 'only one trial at a time');

  monitor.recordSuccess(120);
  assert.equal(monitor.canAttempt().state, 'closed');
  assert.equal(monitor.snapshot().consecutiveFailures, 0);
});

test('a half-open trial that fails re-opens the circuit immediately', () => {
  const clock = clockFrom();
  const monitor = new ProviderHealthMonitor({ providerId: 'p', openAfterFailures: 1, cooldownMs: 1000, clock });
  monitor.recordFailure('timeout');
  clock.advance(1000);
  assert.equal(monitor.canAttempt().allowed, true);
  monitor.recordFailure('timeout');
  assert.equal(monitor.canAttempt().state, 'open');
});

test('"no data" and "not configured" are not health problems', () => {
  const monitor = new ProviderHealthMonitor({ providerId: 'p', openAfterFailures: 2 });
  for (let i = 0; i < 5; i++) monitor.recordFailure('no_data');
  monitor.recordFailure('not_configured');
  assert.equal(monitor.canAttempt().allowed, true, 'off-season or a missing key must not disable the provider');
  assert.equal(monitor.snapshot().failures, 6);
  assert.equal(monitor.snapshot().consecutiveFailures, 0);
});

test('HTTP statuses map to the kinds that decide fallback behaviour', () => {
  assert.equal(classifyHttpStatus(401), 'auth');
  assert.equal(classifyHttpStatus(403), 'auth');
  assert.equal(classifyHttpStatus(401, true), 'quota_exhausted');
  assert.equal(classifyHttpStatus(402), 'quota_exhausted');
  assert.equal(classifyHttpStatus(404), 'not_found');
  assert.equal(classifyHttpStatus(429), 'rate_limited');
  assert.equal(classifyHttpStatus(503), 'server_error');
});

test('a quota signal inside an auth error is not read as a bad key', () => {
  assert.equal(bodySignalsQuota({ error_code: 'REQUEST_LIMIT_REACHED' }), true);
  assert.equal(bodySignalsQuota({ message: 'Usage quota reached' }), true);
  assert.equal(bodySignalsQuota({ message: 'Invalid API key' }), false);
  assert.equal(bodySignalsQuota(null), false);
});

test('thrown runtime errors become timeouts and network errors, not unknowns', () => {
  const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  assert.equal(toProviderError(abort, 'p').kind, 'timeout');
  assert.equal(toProviderError(new TypeError('fetch failed'), 'p').kind, 'network');
  const known = new ProviderError({ kind: 'invalid_payload', message: 'bad body', providerId: 'p' });
  assert.equal(toProviderError(known, 'p'), known);
  assert.equal(toProviderError(new Error('something odd'), 'p').kind, 'unknown');
});
