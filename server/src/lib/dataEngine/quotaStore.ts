/**
 * Quota storage: validation, atomic reservation, and durable backends.
 *
 * Why this file exists: a read → check → write sequence is **not** safe. Two
 * concurrent requests both read `credits: 9` against a limit of 10, both decide
 * they fit, and the day ends at 11. Reserving must be a single serialized or
 * atomic operation, and it must have a durable home, because a process-local
 * counter resets on every deploy, cold start and crash — which is exactly when
 * an over-spend is most likely to be noticed.
 *
 * Three layers here:
 *
 * 1. `applyReservation` — the pure decision function. No I/O, fully testable,
 *    and the single definition of "does this fit" used by every backend.
 * 2. `AtomicQuotaStore` — the contract for a backend that can apply that
 *    function under a lock of its own. `DurableObjectQuotaStore` is the
 *    Cloudflare implementation: a Durable Object serializes requests for one
 *    provider, so reservations are atomic across isolates.
 * 3. `validateQuotaLimits` / `validateReservation` — configuration and input
 *    validation, so a NaN or negative limit cannot turn into "unlimited".
 *
 * KV alone is **not** a correct quota backend: it has no compare-and-set, so
 * two isolates can both read the same value and both write. Use it for the cache
 * (idempotent, best effort) and a Durable Object for quota.
 */

import type { ProviderErrorKind } from './errors.js';

export interface QuotaUsage {
  /** UTC day the counters belong to, `YYYY-MM-DD`. */
  day: string;
  requests: number;
  credits: number;
}

export interface QuotaLimits {
  /** Max provider requests per UTC day. `null` = unlimited. */
  dailyRequests: number | null;
  /** Max estimated credits per UTC day. `null` = unlimited (no spend protection). */
  dailyCredits: number | null;
  /** Conservative estimate of what one call costs, in provider credits. */
  creditsPerRequest: number;
  /** Refuse once remaining credits fall below this, so the tail is never spent. */
  reserveCredits?: number;
}

export type QuotaDenialCode = Extract<ProviderErrorKind, 'quota_exhausted' | 'guard_blocked'>;

export interface ReservationResult {
  allowed: boolean;
  usage: QuotaUsage;
  remainingCredits: number | null;
  remainingRequests: number | null;
  /** Present only when `allowed` is false. */
  code?: QuotaDenialCode;
  message?: string;
  /**
   * True when the decision was made without a trustworthy store read (storage
   * failure). Such a result is always a refusal.
   */
  degraded?: boolean;
}

export class QuotaConfigurationError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(`invalid quota configuration (${field}): ${message}`);
    this.name = 'QuotaConfigurationError';
    this.field = field;
  }
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Validate limits once, at construction. Rejecting here is what stops a typo
 * (`dailyCredits: -1`, `creditsPerRequest: NaN`) from disabling the guard: with
 * `NaN` every comparison is false, which silently means "always allowed".
 */
export function validateQuotaLimits(limits: QuotaLimits): void {
  const checkLimit = (field: 'dailyRequests' | 'dailyCredits', value: number | null | undefined) => {
    if (value === null || value === undefined) return;
    if (!isFiniteNumber(value)) throw new QuotaConfigurationError(field, `must be a finite number or null, received ${String(value)}`);
    if (value < 0) throw new QuotaConfigurationError(field, `must be >= 0, received ${value}`);
    if (!Number.isInteger(value)) throw new QuotaConfigurationError(field, `must be a whole number, received ${value}`);
    if (value === 0) throw new QuotaConfigurationError(field, 'must be > 0 or null; use null to disable this limit explicitly');
  };
  checkLimit('dailyRequests', limits.dailyRequests);
  checkLimit('dailyCredits', limits.dailyCredits);

  if (!isFiniteNumber(limits.creditsPerRequest)) {
    throw new QuotaConfigurationError('creditsPerRequest', `must be a finite number, received ${String(limits.creditsPerRequest)}`);
  }
  if (limits.creditsPerRequest < 0) {
    throw new QuotaConfigurationError('creditsPerRequest', `must be >= 0, received ${limits.creditsPerRequest}`);
  }

  const reserve = limits.reserveCredits;
  if (reserve !== undefined) {
    if (!isFiniteNumber(reserve)) throw new QuotaConfigurationError('reserveCredits', `must be a finite number, received ${String(reserve)}`);
    if (reserve < 0) throw new QuotaConfigurationError('reserveCredits', `must be >= 0, received ${reserve}`);
    if (limits.dailyCredits !== null && reserve >= limits.dailyCredits) {
      throw new QuotaConfigurationError(
        'reserveCredits',
        `reserve (${reserve}) must be smaller than dailyCredits (${limits.dailyCredits}); otherwise every call is refused`,
      );
    }
  }
}

/** Validate one reservation attempt. Requests are whole, positive and bounded. */
export function validateReservation(requests: number): void {
  if (!isFiniteNumber(requests)) {
    throw new QuotaConfigurationError('requests', `must be a finite number, received ${String(requests)}`);
  }
  if (!Number.isInteger(requests) || requests < 1) {
    throw new QuotaConfigurationError('requests', `must be a whole number >= 1, received ${requests}`);
  }
}

export interface ReservationRequest {
  day: string;
  requests: number;
  limits: QuotaLimits;
}

const utcDayOf = (day: string): string => day;

/**
 * The pure decision: given yesterday's/today's usage, does this reservation fit,
 * and what is the usage afterwards? Never mutates its input.
 */
export function applyReservation(current: QuotaUsage | null, req: ReservationRequest): ReservationResult {
  validateQuotaLimits(req.limits);
  validateReservation(req.requests);

  const day = utcDayOf(req.day);
  const usage: QuotaUsage = current && current.day === day ? { ...current } : { day, requests: 0, credits: 0 };

  const cost = req.requests * req.limits.creditsPerRequest;
  if (!isFiniteNumber(cost)) {
    return {
      allowed: false,
      code: 'guard_blocked',
      message: `quota cost is not a finite number (requests=${req.requests}, creditsPerRequest=${req.limits.creditsPerRequest})`,
      usage,
      remainingCredits: null,
      remainingRequests: null,
      degraded: true,
    };
  }

  const remainingRequests =
    req.limits.dailyRequests === null ? null : Math.max(0, req.limits.dailyRequests - usage.requests);
  const remainingCredits =
    req.limits.dailyCredits === null ? null : Math.max(0, req.limits.dailyCredits - usage.credits);

  if (req.limits.dailyRequests !== null && usage.requests + req.requests > req.limits.dailyRequests) {
    return {
      allowed: false,
      code: 'quota_exhausted',
      message: `daily request budget exhausted (${usage.requests}/${req.limits.dailyRequests})`,
      usage,
      remainingCredits,
      remainingRequests,
    };
  }

  const reserve = req.limits.reserveCredits ?? 0;
  if (req.limits.dailyCredits !== null && usage.credits + cost + reserve > req.limits.dailyCredits) {
    return {
      allowed: false,
      code: 'quota_exhausted',
      message: `daily credit budget would be crossed (${usage.credits}+${cost}${
        reserve ? `+${reserve} reserve` : ''
      } > ${req.limits.dailyCredits})`,
      usage,
      remainingCredits,
      remainingRequests,
    };
  }

  const next: QuotaUsage = { day, requests: usage.requests + req.requests, credits: usage.credits + cost };
  return {
    allowed: true,
    usage: next,
    remainingCredits: req.limits.dailyCredits === null ? null : Math.max(0, req.limits.dailyCredits - next.credits),
    remainingRequests: req.limits.dailyRequests === null ? null : Math.max(0, req.limits.dailyRequests - next.requests),
  };
}

/**
 * A quota backend.
 *
 * `reserve` is optional but strongly preferred: when a store provides it, that
 * store is authoritative and atomic, and the guard will not read-then-write.
 * When it is absent (Map, KV), the guard serializes reservations inside this
 * process only — correct for one instance, not for a fleet.
 */
export interface QuotaStore {
  /**
   * `refusing` is a store that always throws. It exists so a shared environment
   * with no durable backend is *not* served by an in-process counter: see
   * `quotaHttp.ts`.
   */
  readonly kind: 'memory' | 'kv' | 'atomic' | 'refusing';
  read(): Promise<QuotaUsage | null> | QuotaUsage | null;
  write(usage: QuotaUsage): Promise<void> | void;
  reserve?(req: ReservationRequest): Promise<ReservationResult>;
}

/** Development / single-process store. Resets on restart — not for production. */
export class MemoryQuotaStore implements QuotaStore {
  readonly kind = 'memory' as const;
  private usage: QuotaUsage | null = null;
  read(): QuotaUsage | null {
    return this.usage ? { ...this.usage } : null;
  }
  write(usage: QuotaUsage): void {
    this.usage = { ...usage };
  }
}

/**
 * Cloudflare Durable Object client.
 *
 * The object is the lock: it serializes `reserve` calls for one provider id, so
 * two isolates cannot both spend the last credit. The Worker-side object should
 * call `applyReservation` and persist the returned usage — the same pure
 * function this file uses, so client and server cannot disagree about the math.
 *
 * ```ts
 * // worker: QuotaDurableObject
 * async fetch(request: Request) {
 *   const body = await request.json();
 *   const current = await this.state.storage.get<QuotaUsage>('usage');
 *   const result = applyReservation(current ?? null, body);
 *   if (result.allowed) await this.state.storage.put('usage', result.usage);
 *   return Response.json(result);
 * }
 * ```
 */
export interface QuotaObjectStub {
  fetch(input: string, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<Response>;
}

export class DurableObjectQuotaStore implements QuotaStore {
  readonly kind = 'atomic' as const;
  private readonly stub: QuotaObjectStub;
  private readonly providerId: string;

  constructor(stub: QuotaObjectStub, providerId: string) {
    this.stub = stub;
    this.providerId = providerId;
  }

  async reserve(req: ReservationRequest): Promise<ReservationResult> {
    const response = await this.stub.fetch(`https://quota.internal/accounts/${encodeURIComponent(this.providerId)}/reserve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (!response.ok) {
      throw new Error(`durable quota object returned HTTP ${response.status}`);
    }
    const body = (await response.json()) as ReservationResult;
    // A malformed body must never read as "allowed".
    if (typeof body?.allowed !== 'boolean' || !body.usage) {
      throw new Error('durable quota object returned an unusable reservation result');
    }
    return body;
  }

  async read(): Promise<QuotaUsage | null> {
    const response = await this.stub.fetch(`https://quota.internal/accounts/${encodeURIComponent(this.providerId)}/usage`, {
      method: 'GET',
    });
    if (!response.ok) return null;
    return (await response.json()) as QuotaUsage | null;
  }

  write(): never {
    throw new Error('DurableObjectQuotaStore is atomic; writes happen inside reserve()');
  }
}
