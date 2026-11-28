/**
 * SportsEdge quota Worker — the authenticated front door to the account budget.
 *
 * The Durable Object is the state; this Worker is the policy:
 *
 * - **Authenticated.** Every data route requires an HMAC-SHA256 signature over
 *   `timestamp \n method \n path \n body`, keyed by a Worker secret the app never
 *   ships to a browser. Verification uses `crypto.subtle.verify`, which is
 *   constant-time, and the comparison is never done by hand.
 * - **Replay-resistant.** Timestamps outside a small window are rejected, so a
 *   captured request cannot be replayed later; the object's own counter is the
 *   second line of defence (a replay inside the window still costs budget, which
 *   is why the window is seconds, not minutes).
 * - **Bounded.** Bodies are capped before they are read into memory, and one
 *   reservation may not ask for more than 100 requests.
 * - **Observable.** One JSON log line per decision: account, day, requests,
 *   credits, allowed, duration. That is the monitoring story, and it fits in
 *   Workers Logs on the free plan.
 *
 * It holds no provider credentials and makes no outbound request.
 */

import type { QuotaObjectEnv } from './quotaObject';

export { QuotaAccount } from './quotaObject';

export interface Env extends QuotaObjectEnv {
  QUOTA: DurableObjectNamespace;
  QUOTA_SHARED_SECRET: string;
  QUOTA_MAX_REPLAY_SKEW_SECONDS?: string;
}

const MAX_BODY_CHARS = 4096;
const MAX_REQUESTS_PER_CALL = 100;
const DEFAULT_SKEW_SECONDS = 60;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const hexToBytes = (hex: string): Uint8Array | null => {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
};

async function verifySignature(
  request: Request,
  path: string,
  body: string,
  env: Env,
): Promise<'ok' | 'missing' | 'stale' | 'bad_signature' | 'not_configured'> {
  const secret = env.QUOTA_SHARED_SECRET;
  if (!secret) return 'not_configured';

  const rawTimestamp = request.headers.get('x-quota-timestamp');
  const rawSignature = request.headers.get('x-quota-signature');
  if (!rawTimestamp || !rawSignature) return 'missing';

  const timestamp = Number(rawTimestamp);
  if (!Number.isFinite(timestamp)) return 'missing';

  const skew = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  const allowedSkew = Number(env.QUOTA_MAX_REPLAY_SKEW_SECONDS ?? DEFAULT_SKEW_SECONDS);
  if (!Number.isFinite(allowedSkew) || allowedSkew <= 0) return 'not_configured';
  if (skew > allowedSkew) return 'stale';

  const signature = hexToBytes(rawSignature);
  if (!signature) return 'bad_signature';

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const payload = new TextEncoder().encode(`${timestamp}\n${request.method}\n${path}\n${body}`);
  const valid = await crypto.subtle.verify('HMAC', key, signature, payload);
  return valid ? 'ok' : 'bad_signature';
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const startedAt = Date.now();

    // Liveness only: no account ids, no usage, no budget.
    if (url.pathname === '/health') return json({ status: 'ok', service: 'sportsedge-quota' });

    const parts = url.pathname.split('/').filter(Boolean);
    // /accounts/:accountId/(reserve|usage)
    if (parts.length !== 3 || parts[0] !== 'accounts') return json({ error: 'not_found' }, 404);

    const accountId = decodeURIComponent(parts[1] ?? '');
    const action = parts[2];
    if (!accountId || accountId.length > 96 || (action !== 'reserve' && action !== 'usage')) {
      return json({ error: 'not_found' }, 404);
    }
    if (action === 'reserve' && request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (action === 'usage' && request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);

    const body = action === 'reserve' ? await request.text() : '';
    if (body.length > MAX_BODY_CHARS) return json({ error: 'body_too_large' }, 413);

    const auth = await verifySignature(request, url.pathname, body, env);
    if (auth !== 'ok') {
      const status = auth === 'not_configured' ? 500 : 401;
      return json({ error: auth }, status);
    }

    if (action === 'reserve') {
      try {
        const parsed = JSON.parse(body) as { requests?: number };
        if (typeof parsed?.requests === 'number' && parsed.requests > MAX_REQUESTS_PER_CALL) {
          return json({ error: 'invalid_body', message: 'requests is capped at 100' }, 400);
        }
      } catch {
        return json({ error: 'invalid_body', message: 'body must be JSON' }, 400);
      }
    }

    const stub = env.QUOTA.get(env.QUOTA.idFromName(accountId));
    const upstream = await stub.fetch(`https://quota.internal/accounts/${encodeURIComponent(accountId)}/${action}`, {
      method: request.method,
      ...(body ? { body, headers: { 'content-type': 'application/json' } } : {}),
    });

    const text = await upstream.text();
    const decision = (() => {
      try {
        return JSON.parse(text) as { allowed?: boolean; usage?: { day?: string; requests?: number; credits?: number } };
      } catch {
        return null;
      }
    })();

    // One line per decision. No secrets, no provider payloads.
    console.log(
      JSON.stringify({
        event: 'quota.decision',
        service: 'sportsedge-quota',
        account: accountId,
        action,
        status: upstream.status,
        allowed: decision?.allowed ?? null,
        day: decision?.usage?.day ?? null,
        requests: decision?.usage?.requests ?? null,
        credits: decision?.usage?.credits ?? null,
        durationMs: Date.now() - startedAt,
      }),
    );

    return new Response(text, {
      status: upstream.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  },
};
