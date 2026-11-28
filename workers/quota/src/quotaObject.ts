/**
 * Account-level quota Durable Object.
 *
 * One object per provider account (`idFromName(accountId)`), which is what makes
 * the budget genuinely account-wide: every league and every application that
 * holds the same Odds API key talks to the same object, so the counter and the
 * lock are shared rather than duplicated per isolate.
 *
 * Two properties matter and are deliberately not left to chance:
 *
 * - **Atomicity.** A Durable Object handles one request at a time, and the
 *   storage write is awaited before the decision is returned. Two concurrent
 *   reservations for the last credit cannot both succeed.
 * - **The same arithmetic as the caller.** `applyReservation` is imported from
 *   `server/src/lib/dataEngine/quotaStore.ts` — not copied. A second
 *   implementation that drifts is worse than no durable store at all.
 *
 * The day is computed here, never taken from the caller: a client that could
 * choose the day could reset its own budget. `QUOTA_TEST_DAY_OVERRIDE` exists
 * only so the day-rollover test can be written, and the production config does
 * not set it.
 */

import {
  applyReservation,
  validateQuotaLimits,
  validateReservation,
  type QuotaLimits,
  type QuotaUsage,
  type ReservationResult,
} from '../../../server/src/lib/dataEngine/quotaStore';

export interface QuotaObjectEnv {
  QUOTA_TEST_DAY_OVERRIDE?: string;
}

interface ReserveBody {
  day?: string;
  requests?: number;
  limits?: QuotaLimits;
}

const USAGE_KEY = 'usage';
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const isIsoDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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
    if (this.env.QUOTA_TEST_DAY_OVERRIDE === 'true' && isIsoDay(requested)) return requested;
    return today;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.split('/').filter(Boolean).pop();

    if (action === 'usage' && request.method === 'GET') {
      const usage = (await this.state.storage.get<QuotaUsage>(USAGE_KEY)) ?? null;
      return json(usage);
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

    if (!body?.limits || typeof body.limits !== 'object') {
      return json({ error: 'invalid_body', message: 'limits are required' }, 400);
    }

    try {
      validateQuotaLimits(body.limits);
      const requests = body.requests ?? 1;
      validateReservation(requests);
      if (requests > 100) {
        return json({ error: 'invalid_body', message: 'requests per reservation is capped at 100' }, 400);
      }

      // Read → decide → write inside one serialized turn of this object.
      const current = (await this.state.storage.get<QuotaUsage>(USAGE_KEY)) ?? null;
      const result: ReservationResult = applyReservation(current, {
        day: this.resolveDay(body.day),
        requests,
        limits: body.limits,
      });
      if (result.allowed) {
        await this.state.storage.put(USAGE_KEY, result.usage);
      }
      return json(result);
    } catch (error) {
      // A malformed request must not read as "allowed".
      return json({ error: 'invalid_request', message: (error as Error).message }, 400);
    }
  }
}
