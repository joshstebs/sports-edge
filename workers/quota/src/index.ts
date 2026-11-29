/**
 * SportsEdge quota Worker — the authenticated front door to the account budget.
 *
 * The Durable Object is the state; this Worker is the policy:
 *
 * - **Authenticated.** Every data route requires an HMAC-SHA256 signature over
 *   `timestamp \n method \n path \n requestId \n body`, keyed by a Worker secret
 *   the app never ships to a browser. Verification uses `crypto.subtle.verify`,
 *   which is constant-time, and the comparison is never done by hand.
 * - **Two different replay defences, deliberately.** A stale timestamp (outside
 *   `QUOTA_MAX_REPLAY_SKEW_SECONDS`) is rejected here — that is *freshness*.
 *   A fresh duplicate is caught by the object's request-id ledger and answered
 *   from the cached decision, without charging again — that is *idempotency*.
 *   The id is inside the signature, so it cannot be swapped.
 * - **Bounded.** Bodies are capped before they are read into memory, and one
 *   reservation may not ask for more than 100 requests.
 * - **Observable.** One JSON log line per decision: account, day, requests,
 *   credits, allowed, replayed, duration. That is the monitoring story, and it
 *   fits in Workers Logs on the free plan.
 *
 * It holds no provider credentials and makes no outbound request.
 */

import type { QuotaObjectEnv } from './quotaObject';
import {
  QUOTA_REQUEST_ID_HEADER,
  QUOTA_SIGNATURE_HEADER,
  QUOTA_TIMESTAMP_HEADER,
  isQuotaRequestId,
  quotaSignaturePayload,
} from '../../../server/src/lib/dataEngine/quotaSignature';

export { QuotaAccount } from './quotaObject';

export interface Env extends QuotaObjectEnv {
  QUOTA: DurableObjectNamespace;
  QUOTA_SHARED_SECRET: string;
  QUOTA_MAX_REPLAY_SKEW_SECONDS?: string;
  /** Test-only (staging): seeding is limited to account ids with this prefix. */
  QUOTA_TEST_SEED_PREFIX?: string;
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
  requestId: string,
  body: string,
  env: Env,
): Promise<'ok' | 'missing' | 'stale' | 'bad_signature' | 'not_configured'> {
  const secret = env.QUOTA_SHARED_SECRET;
  if (!secret) return 'not_configured';

  const rawTimestamp = request.headers.get(QUOTA_TIMESTAMP_HEADER);
  const rawSignature = request.headers.get(QUOTA_SIGNATURE_HEADER);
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
  const payload = new TextEncoder().encode(
    quotaSignaturePayload({ timestamp, method: request.method, path, requestId, body }),
  );
  const valid = await crypto.subtle.verify('HMAC', key, signature, payload);
  return valid ? 'ok' : 'bad_signature';
}

const unauthorized = (auth: string): Response =>
  json({ error: auth }, auth === 'not_configured' ? 500 : 401);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const startedAt = Date.now();

    // Liveness only: no account ids, no usage, no budget.
    if (url.pathname === '/health') return json({ status: 'ok', service: 'sportsedge-quota' });

    // Test-only control route, absent unless the local test config sets the flag.
    if (url.pathname === '/test/seed' && request.method === 'POST') {
      if (env.QUOTA_TEST_SEED !== 'true') return json({ error: 'not_found' }, 404);
      const body = await request.text();
      if (body.length > MAX_BODY_CHARS) return json({ error: 'body_too_large' }, 413);
      const auth = await verifySignature(request, url.pathname, '', body, env);
      if (auth !== 'ok') return unauthorized(auth);
      let parsed: { account?: string; usage?: unknown };
      try {
        parsed = JSON.parse(body) as { account?: string; usage?: unknown };
      } catch {
        return json({ error: 'invalid_body', message: 'body must be JSON' }, 400);
      }
      const account = parsed?.account;
      if (typeof account !== 'string' || !account || account.length > 96) {
        return json({ error: 'invalid_body', message: 'account is required' }, 400);
      }
      // Staging sets this so the seed route can only ever touch synthetic state,
      // even if a real account id is added to the staging limits by mistake.
      const prefix = env.QUOTA_TEST_SEED_PREFIX;
      if (prefix && !account.startsWith(prefix)) {
        return json(
          { error: 'forbidden_account', message: `test seeding is limited to accounts prefixed "${prefix}"` },
          403,
        );
      }
      const stub = env.QUOTA.get(env.QUOTA.idFromName(account));
      const upstream = await stub.fetch(`https://quota.internal/accounts/${encodeURIComponent(account)}/__seed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ usage: parsed.usage ?? null }),
      });
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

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

    const requestId = action === 'reserve' ? (request.headers.get(QUOTA_REQUEST_ID_HEADER) ?? '') : '';

    // Authenticate first: an unauthenticated caller learns nothing, not even
    // whether its request was shaped correctly.
    const auth = await verifySignature(request, url.pathname, requestId, body, env);
    if (auth !== 'ok') return unauthorized(auth);

    if (action === 'reserve' && !isQuotaRequestId(requestId)) {
      return json({ error: 'missing_request_id', message: 'a reservation requires a request id header' }, 400);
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
      ...(body ? { body, headers: { 'content-type': 'application/json', [QUOTA_REQUEST_ID_HEADER]: requestId } } : {}),
    });

    const text = await upstream.text();
    const decision = (() => {
      try {
        return JSON.parse(text) as {
          allowed?: boolean;
          replayed?: boolean;
          usage?: { day?: string; requests?: number; credits?: number };
        };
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
        replayed: decision?.replayed ?? false,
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
