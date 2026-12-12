/**
 * Rate limiting and spend protection.
 *
 * Two separate limits, because they stop different things:
 *
 * - `TokenBucket` protects a provider's *request rate* so a burst does not earn
 *   a 429 that then looks like an outage.
 * - `QuotaGuard` protects *money*. It reserves against a per-UTC-day budget and
 *   refuses calls that would cross it, so the caller degrades to labelled
 *   research output instead of spending silently.
 *
 * Reservation correctness is the point of this module, so it is spelled out:
 *
 * - **No read/check/write race.** Reservations go through a single serialized
 *   critical section per guard, and delegate to the store when the store is
 *   atomic (a Durable Object). Two concurrent requests competing for the last
 *   credit produce exactly one success.
 * - **Fail closed on storage failure.** If the quota store cannot be read or
 *   written, the answer is "refuse", never "allow": an unreadable budget is not
 *   an unlimited budget. The refusal is marked `degraded`.
 * - **Validated inputs.** Limits and reservation sizes are checked, because a
 *   `NaN` limit makes every comparison false and silently disables the guard.
 * - **One guard per account.** A `QuotaGuard` may carry an `accountId` shared by
 *   every league and app that draws on the same provider key
 *   (`quotaAccount.ts`). Leases tag who spent what; they never divide the budget.
 */

import type { ProviderErrorKind } from './errors.js';
import {
  MemoryQuotaStore,
  applyReservation,
  validateQuotaLimits,
  validateReservation,
  type QuotaLimits,
  type QuotaStore,
  type QuotaUsage,
  type ReservationResult,
} from './quotaStore.js';

export type GuardClock = {
  now(): number;
};

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface TokenBucketOptions {
  /** Maximum burst. */
  capacity: number;
  /** Sustained rate. Must be > 0. */
  refillPerSecond: number;
  clock?: GuardClock;
  /** Starting tokens; defaults to a full bucket. */
  initialTokens?: number;
}

export interface TokenTakeResult {
  allowed: boolean;
  /** Milliseconds until enough tokens exist when denied. */
  retryAfterMs: number | null;
  remaining: number;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export class TokenBucket {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly clock: GuardClock;
  private tokens: number;
  private lastRefillAt: number;

  constructor(opts: TokenBucketOptions) {
    if (!isFiniteNumber(opts.capacity) || opts.capacity <= 0) {
      throw new RangeError(`TokenBucket capacity must be a finite number > 0, received ${String(opts.capacity)}`);
    }
    if (!isFiniteNumber(opts.refillPerSecond) || opts.refillPerSecond <= 0) {
      throw new RangeError(
        `TokenBucket refillPerSecond must be a finite number > 0, received ${String(opts.refillPerSecond)}`,
      );
    }
    this.capacity = opts.capacity;
    this.refillPerSecond = opts.refillPerSecond;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.tokens = opts.initialTokens ?? opts.capacity;
    if (!isFiniteNumber(this.tokens) || this.tokens < 0) {
      throw new RangeError(`TokenBucket initialTokens must be a finite number >= 0, received ${String(opts.initialTokens)}`);
    }
    this.lastRefillAt = this.clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.lastRefillAt) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
      this.lastRefillAt = now;
    }
  }

  take(tokens = 1): TokenTakeResult {
    if (!isFiniteNumber(tokens) || tokens <= 0) {
      throw new RangeError(`TokenBucket.take requires a finite number > 0, received ${String(tokens)}`);
    }
    this.refill();
    if (this.tokens >= tokens) {
      this.tokens -= tokens;
      return { allowed: true, retryAfterMs: null, remaining: Math.floor(this.tokens * 1000) / 1000 };
    }
    const deficit = tokens - this.tokens;
    return {
      allowed: false,
      retryAfterMs: Math.ceil((deficit / this.refillPerSecond) * 1000),
      remaining: Math.floor(this.tokens * 1000) / 1000,
    };
  }

  snapshot(): { tokens: number; capacity: number; refillPerSecond: number } {
    this.refill();
    return { tokens: this.tokens, capacity: this.capacity, refillPerSecond: this.refillPerSecond };
  }
}

export interface QuotaGuardOptions {
  providerId: string;
  /**
   * Provider account this budget belongs to. Defaults to `providerId` (one
   * budget per provider). Set it to the *account* when several providers/leagues
   * share one metered key.
   */
  accountId?: string;
  limits: QuotaLimits;
  store?: QuotaStore;
  clock?: GuardClock;
}

export type QuotaDecision = ReservationResult;

export interface QuotaGuardSnapshot {
  providerId: string;
  accountId: string;
  usage: QuotaUsage;
  limits: QuotaLimits;
  storeKind: QuotaStore['kind'];
  storeReadable: boolean;
  /** Request counts per lease. Attribution only — not sub-budgets. */
  leases: Record<string, number>;
}

export class QuotaGuard {
  readonly providerId: string;
  readonly accountId: string;
  readonly limits: QuotaLimits;
  private readonly store: QuotaStore;
  private readonly clock: GuardClock;
  /** Serializes reservations so no two critical sections can interleave. */
  private lock: Promise<unknown> = Promise.resolve();
  /** Per-lease request counts, for attributing spend. Never enforced. */
  private readonly leases = new Map<string, number>();

  constructor(opts: QuotaGuardOptions) {
    this.providerId = opts.providerId;
    this.accountId = opts.accountId ?? opts.providerId;
    this.limits = opts.limits;
    // Validate once at construction: bad limits must fail loudly here, not
    // silently make every comparison false at 3am.
    validateQuotaLimits(opts.limits);
    this.store = opts.store ?? new MemoryQuotaStore();
    this.clock = opts.clock ?? { now: () => Date.now() };
  }

  get storeKind(): QuotaStore['kind'] {
    return this.store.kind;
  }

  /** `account` when the budget is shared, `provider` when it is not. */
  get scope(): 'account' | 'provider' {
    return this.accountId === this.providerId ? 'provider' : 'account';
  }

  private get label(): string {
    return this.scope === 'account' ? `${this.accountId} [${this.providerId}]` : this.providerId;
  }

  /** Run `fn` with exclusive access to the reservation path. */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => (release = resolve));
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private recordLease(lease: string, requests: number): void {
    this.leases.set(lease, (this.leases.get(lease) ?? 0) + requests);
  }

  private refusal(day: string, message: string, code: ProviderErrorKind, usage?: QuotaUsage): ReservationResult {
    return {
      allowed: false,
      code: code === 'quota_exhausted' ? 'quota_exhausted' : 'guard_blocked',
      message: `${this.label}: ${message}`,
      usage: usage ?? { day, requests: 0, credits: 0 },
      remainingCredits: null,
      remainingRequests: null,
      degraded: true,
    };
  }

  /** Check without consuming — for dashboards and pre-flight decisions. */
  async peek(requests = 1): Promise<ReservationResult> {
    const day = utcDay(this.clock.now());
    try {
      validateReservation(requests);
      const current = await this.store.read();
      const result = applyReservation(current, { day, requests, limits: this.limits });
      return { ...result, message: result.message ? `${this.label}: ${result.message}` : undefined };
    } catch (error) {
      // A peek cannot verify the budget, so it reports that rather than guessing.
      return this.refusal(day, `quota store unavailable: ${(error as Error).message}`, 'guard_blocked');
    }
  }

  /**
   * Consume one call's worth of budget if it fits. Atomic with respect to other
   * reservations through this guard, and through the store when it is atomic.
   *
   * `lease` names the consumer (league or app) for attribution. It does not
   * create a sub-budget: every lease draws on the same account limit.
   */
  async reserve(requests = 1, lease = 'default'): Promise<ReservationResult> {
    validateReservation(requests);
    if (typeof lease !== 'string' || lease.trim() === '') {
      throw new RangeError('reserve() requires a non-empty lease label');
    }
    const day = utcDay(this.clock.now());

    return this.withLock(async () => {
      try {
        if (this.store.reserve) {
          const result = await this.store.reserve({ day, requests, limits: this.limits });
          if (result.allowed) this.recordLease(lease, requests);
          return { ...result, message: result.message ? `${this.label}: ${result.message}` : undefined };
        }

        const current = await this.store.read();
        const result = applyReservation(current, { day, requests, limits: this.limits });
        if (result.allowed) {
          await this.store.write(result.usage);
          this.recordLease(lease, requests);
        }
        return { ...result, message: result.message ? `${this.label}: ${result.message}` : undefined };
      } catch (error) {
        // Fail closed. An unreadable or unwritable budget is not an unlimited one.
        return this.refusal(day, `quota store unavailable — refusing to spend: ${(error as Error).message}`, 'guard_blocked');
      }
    });
  }

  async snapshot(): Promise<QuotaGuardSnapshot> {
    const day = utcDay(this.clock.now());
    const leases = Object.fromEntries(this.leases.entries());
    try {
      const usage = await this.store.read();
      return {
        providerId: this.providerId,
        accountId: this.accountId,
        usage: usage ?? { day, requests: 0, credits: 0 },
        limits: this.limits,
        storeKind: this.store.kind,
        storeReadable: true,
        leases,
      };
    } catch {
      return {
        providerId: this.providerId,
        accountId: this.accountId,
        usage: { day, requests: 0, credits: 0 },
        limits: this.limits,
        storeKind: this.store.kind,
        storeReadable: false,
        leases,
      };
    }
  }
}

export {
  MemoryQuotaStore,
  DurableObjectQuotaStore,
  applyReservation,
  validateQuotaLimits,
  validateReservation,
  QuotaConfigurationError,
} from './quotaStore.js';
export type {
  QuotaLimits,
  QuotaStore,
  QuotaUsage,
  ReservationResult,
  ReservationRequest,
  QuotaObjectStub,
  QuotaDenialCode,
} from './quotaStore.js';

/** Re-exported for callers that imported the type from this module before. */
export type { QuotaStore as QuotaStoreContract } from './quotaStore.js';
