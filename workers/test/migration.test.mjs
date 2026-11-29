/**
 * What the real runtime says, tested on workerd with the actual built SPA.
 *
 * The point is to replace assumptions with observed behaviour before a port is
 * estimated: assets + SPA fallback, SSE streaming, a Cron Trigger writing durable
 * state, and whether scrypt exists (every password hash in this app is scrypt).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const WORKERS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(WORKERS_DIR, '..');
const PORT = 8789;
const BASE = `http://127.0.0.1:${PORT}`;
const PERSIST = mkdtempSync(join(tmpdir(), 'sportsedge-spike-'));

let child = null;

const start = async () => {
  child = spawn(
    join(WORKERS_DIR, 'node_modules', '.bin', 'wrangler'),
    [
      'dev',
      '--config', 'migration/wrangler.jsonc',
      '--local',
      '--port', String(PORT),
      '--persist-to', PERSIST,
      '--test-scheduled',
      '--log-level', 'warn',
    ],
    { cwd: WORKERS_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('migration spike did not become ready');
};

const stop = async () => {
  if (!child) return;
  const pid = child.pid;
  child = null;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // gone
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // gone
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
};

before(async () => {
  assert.ok(existsSync(join(REPO_ROOT, 'dist', 'index.html')), 'run `npm run build` before this suite');
  await start();
});

after(async () => {
  await stop();
});

test('the built SPA is served, including the client-side fallback', async () => {
  const index = await fetch(`${BASE}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /<div id="root"/);

  const deepLink = await fetch(`${BASE}/performance`);
  assert.equal(deepLink.status, 200);
  assert.match(await deepLink.text(), /<div id="root"/, 'SPA fallback serves index.html for client routes');

  const asset = await fetch(`${BASE}/favicon.svg`);
  assert.equal(asset.status, 200);
});

test('API routes run on the same origin as the assets', async () => {
  const response = await fetch(`${BASE}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, runtime: 'workerd', service: 'sportsedge-migration-spike' });

  const missing = await fetch(`${BASE}/api/does-not-exist`);
  assert.equal(missing.status, 404, 'an unknown API path must not fall through to the SPA');
});

test('server-sent events stream incrementally', async () => {
  const response = await fetch(`${BASE}/api/stream`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.match(text, /event: open/);
  assert.match(text, /event: token/);
  assert.match(text, /event: done/);
});

test('the scheduled handler writes durable state on workerd', async () => {
  const before = await (await fetch(`${BASE}/api/cron-status`)).json();
  assert.equal(before.runs, 0);

  // The assets binding owns the SPA fallback, so wrangler's `/__scheduled`
  // endpoint is served as HTML and cannot reach the trigger locally. The same
  // handler body is exposed as a probe instead; Cloudflare fires the real
  // trigger in staging, where `wrangler tail` confirms it.
  const run = await fetch(`${BASE}/api/cron/run-now`, { method: 'POST' });
  assert.equal(run.status, 200);
  const result = await run.json();
  assert.equal(result.runs, 1);
  assert.ok(result.lastRunAt);

  const after = await (await fetch(`${BASE}/api/cron-status`)).json();
  assert.equal(after.runs, 1);
  assert.equal(after.lastRunAt, result.lastRunAt, 'KV state is read back by a later request');
});

test('node compatibility is measured, not assumed', async () => {
  const diagnostics = await (await fetch(`${BASE}/api/diagnostics`)).json();
  assert.equal(diagnostics.runtime.hasProcess, true);
  // Recorded rather than asserted positively: whether scrypt works decides how
  // the auth migration must be planned.
  assert.equal(typeof diagnostics.nodeCompat.scrypt.available, 'boolean');
  console.log('scrypt on workerd:', JSON.stringify(diagnostics.nodeCompat.scrypt));
});
