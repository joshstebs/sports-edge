/**
 * End-to-end quota test: the real application client against a real Worker.
 *
 * The unit tests use a stub; this file runs `wrangler dev` (the same workerd the
 * edge runs) with the **staging** configuration and drives it through
 * `HttpQuotaStub` + `DurableObjectQuotaStore` — the exact classes
 * `buildEnvironmentProviders` installs. Three properties are only provable here:
 *
 * 1. A reservation that committed but whose response was lost is retried with
 *    the *same* request id and is charged once (the ledger returns
 *    `replayed: true`). This is the failure that silently doubles spend.
 * 2. Two independent stores — two app instances — meet at one account-level
 *    counter and one set of authoritative limits.
 * 3. Corrupt persisted state and an unreachable store both refuse; neither
 *    resets the budget and neither lets the app read "0 spent".
 *
 * Excluded from `npm test` by filename (`*.e2e.ts`) because it starts a runtime;
 * run it with `npm run test:quota-e2e`. No Cloudflare account, credential or
 * provider credit is involved.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

import { DurableObjectQuotaStore, QuotaStoreError, type QuotaLimits, type QuotaObjectStub } from '../src/lib/dataEngine/quotaStore.js';
import { HttpQuotaStub } from '../src/lib/dataEngine/quotaHttp.js';
import { newQuotaRequestId } from '../src/lib/dataEngine/quotaSignature.js';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = join(SERVER_DIR, '..', 'workers');
const CONFIG = 'quota/wrangler.staging.jsonc';
const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'e2e-shared-secret-32-characters-ok';
const PERSIST = mkdtempSync(join(tmpdir(), 'sportsedge-quota-e2e-'));
const TODAY = new Date().toISOString().slice(0, 10);

const LIMITS: QuotaLimits = { dailyRequests: 3, dailyCredits: 3, creditsPerRequest: 1 };

let child: ReturnType<typeof spawn> | null = null;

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
      '--log-level', 'error',
    ],
    { cwd: WORKERS_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`quota worker did not become ready on port ${PORT}`);
};

const stop = async () => {
  if (!child) return;
  const pid = child.pid;
  child = null;
  try {
    process.kill(-pid!, 'SIGTERM');
  } catch {
    // already gone
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    process.kill(-pid!, 'SIGKILL');
  } catch {
    // already gone
  }
};

/** The audited staging seed route, signed exactly as the Worker expects. */
const seed = async (account: string, usage: unknown) => {
  const path = '/test/seed';
  const body = JSON.stringify({ account, usage });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET)
    .update([timestamp, 'POST', path, '', body].join('\n'))
    .digest('hex');
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-quota-timestamp': String(timestamp), 'x-quota-signature': signature },
    body,
  });
  assert.equal(response.status, 200, `seed failed: ${await response.text()}`);
};

const storeFor = (account: string, timeoutMs = 8000) =>
  new DurableObjectQuotaStore(new HttpQuotaStub({ baseUrl: BASE, secret: SECRET, timeoutMs }), account);

/**
 * Forwards the reservation to the real object, waits for its answer (so the
 * commit certainly happened) and then throws — the client never sees the
 * response. The store's one retry must recover without charging twice.
 */
class LossyStub implements QuotaObjectStub {
  private remaining: number;
  private readonly inner: QuotaObjectStub;

  constructor(inner: QuotaObjectStub, losses = 1) {
    this.inner = inner;
    this.remaining = losses;
  }

  async fetch(input: string, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<Response> {
    const response = await this.inner.fetch(input, init);
    if ((init?.method ?? 'GET').toUpperCase() === 'POST' && this.remaining > 0) {
      this.remaining -= 1;
      await response.text();
      throw new Error('socket hang up after the reservation was applied');
    }
    return response;
  }
}

before(async () => {
  await start();
}, { timeout: 150_000 });

after(async () => {
  await stop();
});

test('a reservation whose response is lost is retried once and charged once', async () => {
  await seed('synthetic-shared', { day: TODAY, requests: 0, credits: 0 });

  const store = new DurableObjectQuotaStore(new LossyStub(new HttpQuotaStub({ baseUrl: BASE, secret: SECRET, timeoutMs: 8000 })), 'synthetic-shared');
  const requestId = newQuotaRequestId();

  const result = await store.reserve({ day: TODAY, requests: 1, limits: LIMITS, requestId });

  assert.equal(result.allowed, true, 'the retry should return the original decision');
  assert.equal(result.replayed, true, 'the retry must be served from the idempotency ledger');
  assert.equal(result.usage.requests, 1, 'one provider request, one charge');

  const read = await store.read();
  assert.equal(read?.requests, 1, 'the durable counter agrees with the decision');
});

test('two application instances share one authoritative account budget', async () => {
  await seed('synthetic-shared', { day: TODAY, requests: 0, credits: 0 });

  // Two stores with no shared memory — what two app instances look like. Both
  // ask for a thousand credits; the Worker's own configuration is the cap.
  const instanceA = storeFor('synthetic-shared');
  const instanceB = storeFor('synthetic-shared');
  const greedy: QuotaLimits = { dailyRequests: 1000, dailyCredits: 1000, creditsPerRequest: 1 };

  const attempts = await Promise.all([
    instanceA.reserve({ day: TODAY, requests: 1, limits: greedy }),
    instanceB.reserve({ day: TODAY, requests: 1, limits: greedy }),
    instanceA.reserve({ day: TODAY, requests: 1, limits: greedy }),
    instanceB.reserve({ day: TODAY, requests: 1, limits: greedy }),
  ]);

  assert.equal(attempts.filter((result) => result.allowed).length, 3, 'the configured 3-call budget decides, not the caller');
  assert.equal((await instanceA.read())?.requests, 3);
  assert.equal((await instanceB.read())?.requests, 3, 'same account id, same counter');

  const afterCap = await instanceB.reserve({ day: TODAY, requests: 1, limits: greedy });
  assert.equal(afterCap.allowed, false);
  assert.equal(afterCap.code, 'quota_exhausted');
});

test('corrupt persisted state refuses in the app and is never read as zero', async () => {
  await seed('synthetic-corrupt', { day: TODAY, requests: -1, credits: 'many' });
  const store = storeFor('synthetic-corrupt');

  const refused = await store.reserve({ day: TODAY, requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } });
  assert.equal(refused.allowed, false);
  assert.equal(refused.degraded, true);
  assert.equal(refused.code, 'guard_blocked');

  await assert.rejects(() => store.read(), (error: unknown) => error instanceof QuotaStoreError);

  await seed('synthetic-corrupt', { day: TODAY, requests: 2, credits: 2 });
  const repaired = await store.reserve({ day: TODAY, requests: 1, limits: { dailyRequests: 5, dailyCredits: 5, creditsPerRequest: 1 } });
  assert.equal(repaired.allowed, true);
  assert.equal(repaired.usage.requests, 3, 'a repaired state is honoured, not reset');
});

test('an unreachable store fails the reservation closed', async () => {
  const store = new DurableObjectQuotaStore(
    // Nothing listens on 59999: a store outage, not a bad request.
    new HttpQuotaStub({ baseUrl: 'http://127.0.0.1:59999', secret: SECRET, timeoutMs: 1000 }),
    'synthetic-shared',
  );

  await assert.rejects(
    () => store.reserve({ day: TODAY, requests: 1, limits: LIMITS }),
    (error: unknown) => error instanceof QuotaStoreError,
    'a dead store must throw, never return an allowed decision',
  );
  await assert.rejects(() => store.read(), (error: unknown) => error instanceof QuotaStoreError);
});
