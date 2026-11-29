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
import { isQuotaRequestId, newQuotaRequestId } from './quotaSignature.js';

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
  /**
   * True when this is the cached answer to an already-applied request id. The
   * budget was **not** charged again; the caller may treat it as the original
   * decision.
   */
  replayed?: boolean;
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
  /**
   * Client-generated idempotency key. An atomic store uses it to answer a
   * retried or captured request from its cached decision instead of charging
   * the budget twice. Optional only for in-process stores.
   */
  requestId?: string;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const isIsoDay = (value: unknown): value is string =>
  typeof value === 'string' && ISO_DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

/**
 * Validate persisted counters before they are trusted.
 *
 * A stored `requests: -40` would otherwise *raise* the remaining budget (the
 * comparison `usage.requests + 1 > limit` stays false), and a stored
 * `credits: NaN` makes every credit comparison false — i.e. unlimited. Both are
 * money bugs, so malformed state is an error, never a fresh day.
 *
 * `today` is optional; when supplied, a stored day in the future is rejected
 * too, because no legitimate write can produce one.
 */
export function parseStoredUsage(raw: unknown, today?: string): QuotaUsage | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new QuotaConfigurationError('usage', 'stored quota state is not an object');
  }
  const value = raw as Partial<QuotaUsage>;
  if (!isIsoDay(value.day)) {
    throw new QuotaConfigurationError('usage', `stored quota day is not a valid YYYY-MM-DD date (${JSON.stringify(value.day)})`);
  }
  if (!isFiniteNumber(value.requests) || !Number.isInteger(value.requests) || value.requests < 0) {
    throw new QuotaConfigurationError('usage', `stored request count is not a whole number >= 0 (${String(value.requests)})`);
  }
  if (!isFiniteNumber(value.credits) || value.credits < 0) {
    throw new QuotaConfigurationError('usage', `stored credit count is not a finite number >= 0 (${String(value.credits)})`);
  }
  if (today !== undefined && value.day > today) {
    throw new QuotaConfigurationError('usage', `stored quota day ${value.day} is in the future relative to ${today}`);
  }
  return { day: value.day, requests: value.requests, credits: value.credits };
}

/**
 * Authoritative per-account limits, as configured on the Worker itself.
 *
 * The caller's limits are an *estimate* (what this call costs) and a request to
 * be *stricter*; they are never the budget. Otherwise a reservation request
 * could simply send `dailyCredits: 1e9` and spend the provider account dry.
 */
export function parseAccountLimits(raw: string | undefined, accountId: string): QuotaLimits {
  const source = (raw ?? '').trim();
  if (!source) {
    throw new QuotaConfigurationError(
      'QUOTA_ACCOUNT_LIMITS',
      `no authoritative limits configured for account "${accountId}"; refusing to spend on caller-supplied limits`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new QuotaConfigurationError('QUOTA_ACCOUNT_LIMITS', `is not valid JSON (${(error as Error).message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QuotaConfigurationError('QUOTA_ACCOUNT_LIMITS', 'must be a JSON object keyed by account id');
  }
  const entry = (parsed as Record<string, unknown>)[accountId];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new QuotaConfigurationError('QUOTA_ACCOUNT_LIMITS', `has no entry for account "${accountId}"`);
  }
  const config = entry as Record<string, unknown>;
  for (const field of ['dailyRequests', 'dailyCredits', 'creditsPerRequest'] as const) {
    if (!(field in config)) {
      throw new QuotaConfigurationError(
        'QUOTA_ACCOUNT_LIMITS',
        `entry for "${accountId}" must set ${field} explicitly (use null for an explicit unlimited cap)`,
      );
    }
  }
  const limits: QuotaLimits = {
    dailyRequests: config.dailyRequests as number | null,
    dailyCredits: config.dailyCredits as number | null,
    creditsPerRequest: config.creditsPerRequest as number,
    ...(config.reserveCredits !== undefined ? { reserveCredits: config.reserveCredits as number } : {}),
  };
  validateQuotaLimits(limits);
  return limits;
}

/**
 * Merge the authoritative budget with what the caller asked for.
 *
 * Caps can only get *tighter*: `min(authoritative, requested)`, with `null`
 * meaning unlimited. The per-call cost is the opposite — `max(...)` — so a
 * caller cannot make a call free by declaring `creditsPerRequest: 0`.
 */
export function effectiveLimits(authoritative: QuotaLimits, requested?: Partial<QuotaLimits> | null): QuotaLimits {
  const cap = (field: 'dailyRequests' | 'dailyCredits'): number | null => {
    const value = requested?.[field];
    if (value !== undefined && value !== null && (!isFiniteNumber(value) || value < 0)) {
      throw new QuotaConfigurationError(field, `must be a finite number >= 0 or null, received ${String(value)}`);
    }
    const narrowed = value === undefined || value === null ? authoritative[field] : value;
    if (narrowed === null || authoritative[field] === null) return narrowed;
    return Math.min(narrowed, authoritative[field]);
  };

  const requestedCost = requested?.creditsPerRequest;
  if (requestedCost !== undefined && (!isFiniteNumber(requestedCost) || requestedCost < 0)) {
    throw new QuotaConfigurationError('creditsPerRequest', `must be a finite number >= 0, received ${String(requestedCost)}`);
  }
  const requestedReserve = requested?.reserveCredits;
  if (requestedReserve !== undefined && (!isFiniteNumber(requestedReserve) || requestedReserve < 0)) {
    throw new QuotaConfigurationError('reserveCredits', `must be a finite number >= 0, received ${String(requestedReserve)}`);
  }

  const limits: QuotaLimits = {
    dailyRequests: cap('dailyRequests'),
    dailyCredits: cap('dailyCredits'),
    creditsPerRequest: Math.max(authoritative.creditsPerRequest, requestedCost ?? 0),
  };
  const reserve = Math.max(authoritative.reserveCredits ?? 0, requestedReserve ?? 0);
  if (reserve > 0) limits.reserveCredits = reserve;
  validateQuotaLimits(limits);
  return limits;
}

/**
 * The pure decision: given yesterday's/today's usage, does this reservation fit,
 * and what is the usage afterwards? Never mutates its input.
 */
export function applyReservation(current: unknown, req: ReservationRequest): ReservationResult {
  validateQuotaLimits(req.limits);
  validateReservation(req.requests);
  if (!isIsoDay(req.day)) {
    throw new QuotaConfigurationError('day', `must be a YYYY-MM-DD date, received ${JSON.stringify(req.day)}`);
  }

  const day = req.day;
  let stored: QuotaUsage | null;
  try {
    stored = parseStoredUsage(current, day);
  } catch (error) {
    // Corrupt counters could raise the remaining budget; refuse instead of
    // resetting them to zero. An operator fixes the state (the runbook says how).
    return {
      allowed: false,
      code: 'guard_blocked',
      message: `stored quota state is unusable — refusing to spend (${(error as Error).message})`,
      usage: { day, requests: 0, credits: 0 },
      remainingCredits: null,
      remainingRequests: null,
      degraded: true,
    };
  }
  const usage: QuotaUsage = stored && stored.day === day ? stored : { day, requests: 0, credits: 0 };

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

/** A transport or protocol failure talking to the durable store. */
export class QuotaStoreError extends Error {
  /** True when the failure may have happened after the object committed. */
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'QuotaStoreError';
    this.retryable = retryable;
  }
}

const storePath = (accountId: string, action: 'reserve' | 'usage'): string =>
  `https://quota.internal/accounts/${encodeURIComponent(accountId)}/${action}`;

export class DurableObjectQuotaStore implements QuotaStore {
  readonly kind = 'atomic' as const;
  private readonly stub: QuotaObjectStub;
  private readonly providerId: string;

  constructor(stub: QuotaObjectStub, providerId: string) {
    this.stub = stub;
    this.providerId = providerId;
  }

  private async send(req: ReservationRequest, requestId: string): Promise<ReservationResult> {
    let response: Response;
    try {
      response = await this.stub.fetch(storePath(this.providerId, 'reserve'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-quota-request-id': requestId },
        body: JSON.stringify({ ...req, requestId }),
      });
    } catch (error) {
      throw new QuotaStoreError(`quota store unreachable: ${(error as Error).message}`, true);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new QuotaStoreError(
        `durable quota object returned HTTP ${response.status}${detail ? ` (${detail.slice(0, 200)})` : ''}`,
        response.status >= 500,
      );
    }

    let body: ReservationResult;
    try {
      body = (await response.json()) as ReservationResult;
    } catch {
      throw new QuotaStoreError('durable quota object returned a non-JSON reservation result', false);
    }
    // A malformed answer must never read as "allowed". The counters are checked
    // with the same parser used for persisted state, so `-1` or `NaN` over the
    // wire is rejected here instead of being trusted by the guard.
    if (typeof body?.allowed !== 'boolean' || !body.usage) {
      throw new QuotaStoreError('durable quota object returned an unusable reservation result', false);
    }
    try {
      parseStoredUsage(body.usage);
    } catch (error) {
      throw new QuotaStoreError(
        `durable quota object returned unusable usage (${(error as Error).message})`,
        false,
      );
    }
    return body;
  }

  async reserve(req: ReservationRequest): Promise<ReservationResult> {
    const requestId = isQuotaRequestId(req.requestId) ? req.requestId : newQuotaRequestId();
    try {
      return await this.send(req, requestId);
    } catch (error) {
      // One retry, same id. If the first attempt committed, the object returns
      // its cached decision (replayed: true) instead of charging again; if it
      // did not, the retry is a normal reservation. Anything else is a real
      // failure and is reported as such.
      if (error instanceof QuotaStoreError && error.retryable) {
        return this.send(req, requestId);
      }
      throw error;
    }
  }

  async read(): Promise<QuotaUsage | null> {
    let response: Response;
    try {
      response = await this.stub.fetch(storePath(this.providerId, 'usage'), { method: 'GET' });
    } catch (error) {
      // A transport failure is a store failure, not an unexpected crash: callers
      // switch on QuotaStoreError to decide between "unavailable" and "bug".
      throw new QuotaStoreError(`quota store unreachable: ${(error as Error).message}`, true);
    }
    if (!response.ok) {
      // "Cannot read the budget" must not look like "no spend yet".
      throw new QuotaStoreError(`durable quota object returned HTTP ${response.status} for usage`, true);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new QuotaStoreError('durable quota object returned a non-JSON usage body', false);
    }
    return parseStoredUsage(body);
  }

  write(): never {
    throw new Error('DurableObjectQuotaStore is atomic; writes happen inside reserve()');
  }
}
