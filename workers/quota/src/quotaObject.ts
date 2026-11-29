/**
 * Account-level quota Durable Object.
 *
 * One object per provider account (`idFromName(accountId)`), which is what makes
 * the budget genuinely account-wide: every league and every application that
 * holds the same Odds API key talks to the same object, so the counter and the
 * lock are shared rather than duplicated per isolate.
 *
 * Four properties matter and are deliberately not left to chance:
 *
 * - **Atomicity.** A Durable Object handles one request at a time, and the
 *   storage write is awaited before the decision is returned. Two concurrent
 *   reservations for the last credit cannot both succeed.
 * - **The same arithmetic as the caller.** `applyReservation` is imported from
 *   `server/src/lib/dataEngine/quotaStore.ts` — not copied. A second
 *   implementation that drifts is worse than no durable store at all.
 * - **Authoritative limits.** The caps come from this Worker's own
 *   `QUOTA_ACCOUNT_LIMITS`, not from the request. A caller may ask to be
 *   stricter; it can never raise the budget, and a call may never declare itself
 *   free (`creditsPerRequest` is floored at the configured value).
 * - **Idempotent.** Each reservation carries a signed request id. A duplicate —
 *   a client retry after a timeout, or a captured request replayed inside the
 *   skew window — returns the cached decision and is **not** charged again.
 *   This is separate from the timestamp check in the Worker, which rejects
 *   requests that are simply too old.
 *
 * The day is computed here, never taken from the caller: a client that could
 * choose the day could reset its own budget. `QUOTA_TEST_DAY_OVERRIDE` exists
 * only so the day-rollover test can be written, and the production config does
 * not set it. `QUOTA_TEST_SEED` opens the state-seeding route for the
 * corruption/recovery tests; it must never be set in production.
 */

import {
  applyReservation,
  effectiveLimits,
  parseAccountLimits,
  parseStoredUsage,
  validateReservation,
  QuotaConfigurationError,
  type QuotaLimits,
  type QuotaUsage,
  type ReservationResult,
} from '../../../server/src/lib/dataEngine/quotaStore';
import { isQuotaRequestId } from '../../../server/src/lib/dataEngine/quotaSignature';

export interface QuotaObjectEnv {
  /** Test-only: honours the day in the request body for the rollover test. */
  QUOTA_TEST_DAY_OVERRIDE?: string;
  /** Test-only: enables `__seed`, used to plant corrupt persisted state. */
  QUOTA_TEST_SEED?: string;
  /** Authoritative per-account limits, JSON keyed by account id. */
  QUOTA_ACCOUNT_LIMITS?: string;
}

interface ReserveBody {
  day?: string;
  requests?: number;
  limits?: Partial<QuotaLimits>;
}

interface IdempotencyEntry {
  id: string;
  at: number;
  result: ReservationResult;
}

const USAGE_KEY = 'usage';
const IDEMPOTENCY_KEY = 'idempotency';
/** Longer than any replay window, so a captured request is always covered. */
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX = 200;
const MAX_REQUESTS_PER_RESERVATION = 100;

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

export class QuotaAccount {
  private readonly state: DurableObjectState;
  private readonly env: QuotaObjectEnv;

  constructor(state: DurableObjectState, env: QuotaObjectEnv) {
    this.state = state;
    this.env = env;
  }

  /** The only day a reservation may be booked against. */
  private resolveDay(requested: unknown): string {
    const today = isoDay(Date.now());
    // Test-only, and only when the local config turns it on.
    if (this.env.QUOTA_TEST_DAY_OVERRIDE === 'true' && typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested)) {
      return requested;
    }
    return today;
  }

  /**
   * Previously applied request ids, newest last.
   *
   * A corrupt list is discarded rather than trusted: it can only cost replay
   * protection, never budget. Expired entries are dropped, and the list is
   * bounded so storage does not grow with traffic.
   */
  private async loadIdempotency(now: number): Promise<IdempotencyEntry[]> {
    const raw = await this.state.storage.get<unknown>(IDEMPOTENCY_KEY);
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) return [];
    const entries: IdempotencyEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<IdempotencyEntry>;
      if (!isQuotaRequestId(entry.id)) continue;
      if (typeof entry.at !== 'number' || !Number.isFinite(entry.at)) continue;
      if (now - entry.at > IDEMPOTENCY_TTL_MS) continue;
      if (!entry.result || typeof entry.result.allowed !== 'boolean' || !entry.result.usage) continue;
      entries.push({ id: entry.id, at: entry.at, result: entry.result });
    }
    return entries.slice(-IDEMPOTENCY_MAX);
  }

  private async remember(entries: IdempotencyEntry[], id: string, result: ReservationResult, now: number): Promise<void> {
    const next = [...entries.filter((entry) => entry.id !== id), { id, at: now, result }].slice(-IDEMPOTENCY_MAX);
    await this.state.storage.put(IDEMPOTENCY_KEY, next);
  }

  /** Test-only: write arbitrary state so corruption handling can be tested. */
  private async seed(body: { usage?: unknown }): Promise<Response> {
    if (this.env.QUOTA_TEST_SEED !== 'true') return json({ error: 'not_found' }, 404);
    await this.state.storage.put(USAGE_KEY, body?.usage ?? null);
    // A seeded state must not be masked by a cached decision.
    await this.state.storage.delete(IDEMPOTENCY_KEY);
    return json({ seeded: true });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const action = parts[parts.length - 1];
    const accountId = parts.length >= 2 ? decodeURIComponent(parts[1] ?? '') : '';

    if (action === 'usage' && request.method === 'GET') {
      const raw = await this.state.storage.get<unknown>(USAGE_KEY);
      try {
        // Corrupt counters are reported as unreadable, never as "zero spent".
        return json(parseStoredUsage(raw, isoDay(Date.now())));
      } catch (error) {
        console.error(JSON.stringify({ event: 'quota.state_unusable', account: accountId, message: (error as Error).message }));
        return json({ error: 'unusable_state', message: (error as Error).message }, 500);
      }
    }

    if (action === '__seed' && request.method === 'POST') {
      let body: { usage?: unknown };
      try {
        body = (await request.json()) as { usage?: unknown };
      } catch {
        return json({ error: 'invalid_body', message: 'body must be JSON' }, 400);
      }
      return this.seed(body);
    }

    if (action !== 'reserve' || request.method !== 'POST') {
      return json({ error: 'not_found' }, 404);
    }

    let body: ReserveBody;
    try {
      body = (await request.json()) as ReserveBody;
    } catch {
      return json({ error: 'invalid_body', message: 'body must be JSON' }, 400);
    }

    const requestId = request.headers.get('x-quota-request-id') ?? '';
    if (!isQuotaRequestId(requestId)) {
      return json({ error: 'invalid_request', message: 'a request id is required for a reservation' }, 400);
    }

    // Authority first: without configured limits there is no budget to enforce,
    // so the answer is "no spend", not "spend whatever the caller asked for".
    let authoritative: QuotaLimits;
    try {
      authoritative = parseAccountLimits(this.env.QUOTA_ACCOUNT_LIMITS, accountId);
    } catch (error) {
      console.error(JSON.stringify({ event: 'quota.limits_unconfigured', account: accountId, message: (error as Error).message }));
      return json({ error: 'limits_not_configured', message: (error as Error).message }, 503);
    }

    let limits: QuotaLimits;
    let requests: number;
    try {
      limits = effectiveLimits(authoritative, body?.limits ?? null);
      requests = body?.requests ?? 1;
      validateReservation(requests);
      if (requests > MAX_REQUESTS_PER_RESERVATION) {
        return json({ error: 'invalid_body', message: `requests per reservation is capped at ${MAX_REQUESTS_PER_RESERVATION}` }, 400);
      }
    } catch (error) {
      return json({ error: 'invalid_body', message: (error as Error).message }, 400);
    }

    const now = Date.now();
    const previous = await this.loadIdempotency(now);
    const duplicate = previous.find((entry) => entry.id === requestId);
    if (duplicate) {
      // The decision was already applied and (if allowed) already charged.
      return json({ ...duplicate.result, replayed: true });
    }

    // Read → decide → write inside one serialized turn of this object.
    const current = (await this.state.storage.get<unknown>(USAGE_KEY)) ?? null;
    const result: ReservationResult = applyReservation(current, {
      day: this.resolveDay(body?.day),
      requests,
      limits,
    });
    if (result.allowed) {
      await this.state.storage.put(USAGE_KEY, result.usage);
    }
    await this.remember(previous, requestId, result, now);
    return json(result);
  }
}

/** Exported so a future route can reuse the validation without the class. */
export { QuotaConfigurationError };
