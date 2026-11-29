/**
 * The HTTP client side of the durable quota store, plus the rule that decides
 * which store an environment gets.
 *
 * The rule matters more than the plumbing. A quota guard that silently falls
 * back to an in-process counter in a shared environment is worse than no quota
 * at all: it looks enforced, reports a healthy budget, and lets every instance
 * spend the full daily limit. So:
 *
 * - `QUOTA_STORE=durable` builds the real store; missing URL or secret is a
 *   configuration error that becomes a **refusing** store, never memory.
 * - In a shared environment (`SPORTSEDGE_SHARED_ENV=true`, or Vercel production)
 *   an unset `QUOTA_STORE` also becomes a refusing store.
 * - Only outside a shared environment does the in-process store remain, which is
 *   what tests and local development already rely on.
 *
 * A refusing store does not crash the app: every reservation throws, the guard
 * catches it and refuses **that provider read** with `degraded: true`. The rest
 * of the API keeps working, and the refusal is visible in `/api/data-engine`.
 */

import { createHmac } from 'node:crypto';
import {
  DurableObjectQuotaStore,
  QuotaConfigurationError,
  type QuotaLimits,
  type QuotaObjectStub,
  type QuotaStore,
  type QuotaUsage,
  type ReservationRequest,
} from './quotaStore.js';
import {
  QUOTA_REQUEST_ID_HEADER,
  QUOTA_SIGNATURE_HEADER,
  QUOTA_TIMESTAMP_HEADER,
  quotaSignaturePayload,
} from './quotaSignature.js';

export type QuotaStoreKind = QuotaStore['kind'];
export type QuotaStoreMode = 'durable' | 'memory' | 'refusing';

export interface HttpQuotaStubOptions {
  /** Worker origin, e.g. `https://sportsedge-quota.<account>.workers.dev`. */
  baseUrl: string;
  /** Shared secret; also held as a Worker secret. Never sent in a URL. */
  secret: string;
  clock?: { now(): number };
  /** Bound on a single reservation round trip. A hung store must not hang a read. */
  timeoutMs?: number;
}

/**
 * The credential never travels in a URL or body: only the HMAC does. The key is
 * imported per request because `crypto.subtle` keys are cheap here and keeping
 * no module-level secret makes the lifecycle obvious.
 */
export class HttpQuotaStub implements QuotaObjectStub {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly clock: { now(): number };
  private readonly timeoutMs: number;

  constructor(opts: HttpQuotaStubOptions) {
    if (!opts.baseUrl || !/^https?:\/\//.test(opts.baseUrl)) {
      throw new QuotaConfigurationError('QUOTA_WORKER_URL', `must be an absolute http(s) URL, received "${opts.baseUrl}"`);
    }
    if (!opts.secret || opts.secret.length < 16) {
      throw new QuotaConfigurationError('QUOTA_SHARED_SECRET', 'must be at least 16 characters');
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.secret = opts.secret;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.timeoutMs = opts.timeoutMs ?? 3000;
  }

  private sign(timestamp: number, method: string, path: string, requestId: string, body: string): string {
    const payload = quotaSignaturePayload({ timestamp, method, path, requestId, body });
    return createHmac('sha256', this.secret).update(payload).digest('hex');
  }

  async fetch(
    input: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ): Promise<Response> {
    const url = new URL(input);
    const path = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = method === 'GET' ? '' : (init?.body ?? '');
    const requestId = method === 'GET' ? '' : (init?.headers?.[QUOTA_REQUEST_ID_HEADER] ?? '');
    if (method !== 'GET' && !requestId) {
      // A reservation without an idempotency key cannot be safely retried, and
      // the Worker would reject it anyway. Fail here, before anything is spent.
      throw new QuotaConfigurationError('requestId', 'a reservation requires a request id');
    }
    const timestamp = Math.floor(this.clock.now() / 1000);

    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        [QUOTA_TIMESTAMP_HEADER]: String(timestamp),
        [QUOTA_SIGNATURE_HEADER]: this.sign(timestamp, method, path, requestId, body),
        ...(requestId ? { [QUOTA_REQUEST_ID_HEADER]: requestId } : {}),
        ...(init?.headers ?? {}),
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}

/**
 * A store that always refuses. Used when durable enforcement was asked for but
 * cannot be honoured — the honest answer is "no spend", not "spend per process".
 */
export class RefusingQuotaStore implements QuotaStore {
  readonly kind = 'refusing' as const;
  readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }

  private fail(): never {
    throw new QuotaConfigurationError('QUOTA_STORE', this.reason);
  }

  read(): QuotaUsage | null {
    return this.fail();
  }

  write(): void {
    return this.fail();
  }

  reserve(_req: ReservationRequest): Promise<never> {
    return this.fail();
  }
}

export interface QuotaStoreResolution {
  mode: QuotaStoreMode;
  /** Absent for `memory`: the guard creates its own in-process store. */
  store?: QuotaStore;
  /** Present on every resolution, for `/api/data-engine` and logs. */
  reason: string;
  shared: boolean;
}

const isSharedEnvironment = (env: Record<string, string | undefined>): boolean =>
  (env.SPORTSEDGE_SHARED_ENV ?? '').trim().toLowerCase() === 'true' ||
  (env.VERCEL_ENV ?? '').trim().toLowerCase() === 'production';

/**
 * Decide the quota backend for one account.
 *
 * Never throws: a misconfiguration resolves to a refusing store so the failure
 * is visible per request (`degraded: true`) and in the engine report, instead of
 * taking the whole API down at import time.
 */
export function resolveQuotaStore(
  env: Record<string, string | undefined>,
  opts: { accountId: string; clock?: { now(): number }; timeoutMs?: number } = { accountId: '' },
): QuotaStoreResolution {
  const shared = isSharedEnvironment(env);
  const requested = (env.QUOTA_STORE ?? '').trim().toLowerCase();
  const url = (env.QUOTA_WORKER_URL ?? '').trim();
  const secret = (env.QUOTA_SHARED_SECRET ?? '').trim();

  if (requested === 'durable') {
    if (!url || !secret) {
      const why =
        'QUOTA_STORE=durable requires QUOTA_WORKER_URL and QUOTA_SHARED_SECRET; ' +
        'refusing to spend rather than enforce the account budget per process';
      return { mode: 'refusing', store: new RefusingQuotaStore(why), reason: why, shared };
    }
    try {
      const store = new DurableObjectQuotaStore(
        new HttpQuotaStub({
          baseUrl: url,
          secret,
          ...(opts.clock ? { clock: opts.clock } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        }),
        opts.accountId,
      );
      return {
        mode: 'durable',
        store,
        reason: `durable quota store for account "${opts.accountId}" at ${new URL(url).host}`,
        shared,
      };
    } catch (error) {
      const why =
        `durable quota store is misconfigured (${(error as Error).message}); ` +
        'refusing to spend rather than enforce the account budget per process';
      return { mode: 'refusing', store: new RefusingQuotaStore(why), reason: why, shared };
    }
  }

  if (shared) {
    const why =
      'shared environment without QUOTA_STORE=durable; refusing to enforce the ' +
      'account budget with an in-process counter';
    return { mode: 'refusing', store: new RefusingQuotaStore(why), reason: why, shared };
  }

  return {
    mode: 'memory',
    reason: 'in-process quota store (development only — not shared across instances)',
    shared,
  };
}

/** Convenience for callers that only need the limits shape. */
export type { QuotaLimits };
