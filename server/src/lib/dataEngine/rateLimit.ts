/**
 * Rate limiting and spend protection.
 *
 * Two separate limits, because they stop different things:
 *
 * - `TokenBucket` protects a provider's *request rate* so a burst does not earn
 *   a 429 that then looks like an outage.
 * - `QuotaGuard` protects *money*. It tracks estimated credits per UTC day and
 *   refuses calls that would cross the configured ceiling. It refuses by design
 *   and reports `quota_exhausted` with the remaining budget, so the caller
 *   degrades to labelled-research output instead of spending silently.
 *
 * Both read time from an injected clock and persist through an injected store,
 * so behaviour is deterministic in tests and the state can live in KV on
 * Cloudflare rather than in process memory.
 */

import type { ProviderErrorKind } from './errors.js';

export interface GuardClock {
  now(): number;
}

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

export class TokenBucket {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly clock: GuardClock;
  private tokens: number;
  private lastRefillAt: number;

  constructor(opts: TokenBucketOptions) {
    if (opts.capacity <= 0) throw new Error('TokenBucket capacity must be > 0');
    if (opts.refillPerSecond <= 0) throw new Error('TokenBucket refillPerSecond must be > 0');
    this.capacity = opts.capacity;
    this.refillPerSecond = opts.refillPerSecond;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.tokens = opts.initialTokens ?? opts.capacity;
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
  /**
   * Refuse once remaining credits fall below this, so the tail of the budget is
   * never spent on routine refreshes. Mirrors SportsEdge's `remaining < 50` rule.
   */
  reserveCredits?: number;
}

export interface QuotaStore {
  read(): Promise<QuotaUsage | null> | QuotaUsage | null;
  write(usage: QuotaUsage): Promise<void> | void;
}

export class MemoryQuotaStore implements QuotaStore {
  private usage: QuotaUsage | null = null;
  read(): QuotaUsage | null {
    return this.usage;
  }
  write(usage: QuotaUsage): void {
    this.usage = { ...usage };
  }
}

export type QuotaDecision =
  | { allowed: true; usage: QuotaUsage; remainingCredits: number | null; remainingRequests: number | null }
  | {
      allowed: false;
      code: Extract<ProviderErrorKind, 'quota_exhausted' | 'guard_blocked'>;
      message: string;
      usage: QuotaUsage;
      remainingCredits: number | null;
      remainingRequests: number | null;
    };

export interface QuotaGuardOptions {
  providerId: string;
  limits: QuotaLimits;
  store?: QuotaStore;
  clock?: GuardClock;
}

export class QuotaGuard {
  readonly providerId: string;
  private readonly limits: QuotaLimits;
  private readonly store: QuotaStore;
  private readonly clock: GuardClock;

  constructor(opts: QuotaGuardOptions) {
    this.providerId = opts.providerId;
    this.limits = opts.limits;
    this.store = opts.store ?? new MemoryQuotaStore();
    this.clock = opts.clock ?? { now: () => Date.now() };
  }

  private async currentUsage(nowMs: number): Promise<QuotaUsage> {
    const day = utcDay(nowMs);
    const stored = await this.store.read();
    if (!stored || stored.day !== day) return { day, requests: 0, credits: 0 };
    return stored;
  }

  /** Check without consuming — for dashboards and pre-flight decisions. */
  async peek(): Promise<QuotaDecision> {
    return this.evaluate(1, false);
  }

  /** Consume one call's worth of budget if it fits. */
  async reserve(requests = 1): Promise<QuotaDecision> {
    return this.evaluate(requests, true);
  }

  private async evaluate(requests: number, commit: boolean): Promise<QuotaDecision> {
    const nowMs = this.clock.now();
    const usage = await this.currentUsage(nowMs);
    const cost = requests * this.limits.creditsPerRequest;
    const reserve = this.limits.reserveCredits ?? 0;

    const remainingRequests =
      this.limits.dailyRequests === null ? null : Math.max(0, this.limits.dailyRequests - usage.requests);
    const remainingCredits =
      this.limits.dailyCredits === null ? null : Math.max(0, this.limits.dailyCredits - usage.credits);

    if (this.limits.dailyRequests !== null && usage.requests + requests > this.limits.dailyRequests) {
      return {
        allowed: false,
        code: 'quota_exhausted',
        message: `${this.providerId}: daily request budget exhausted (${usage.requests}/${this.limits.dailyRequests})`,
        usage,
        remainingCredits,
        remainingRequests,
      };
    }
    if (
      this.limits.dailyCredits !== null &&
      usage.credits + cost + reserve > this.limits.dailyCredits
    ) {
      return {
        allowed: false,
        code: 'quota_exhausted',
        message: `${this.providerId}: daily credit budget would be crossed (${usage.credits}+${cost}${
          reserve ? `+${reserve} reserve` : ''
        } > ${this.limits.dailyCredits})`,
        usage,
        remainingCredits,
        remainingRequests,
      };
    }

    const next: QuotaUsage = { day: usage.day, requests: usage.requests + requests, credits: usage.credits + cost };
    if (commit) await this.store.write(next);
    return {
      allowed: true,
      usage: commit ? next : usage,
      remainingCredits: this.limits.dailyCredits === null ? null : Math.max(0, this.limits.dailyCredits - next.credits),
      remainingRequests:
        this.limits.dailyRequests === null ? null : Math.max(0, this.limits.dailyRequests - next.requests),
    };
  }

  async snapshot(): Promise<{ providerId: string; usage: QuotaUsage; limits: QuotaLimits }> {
    const usage = await this.currentUsage(this.clock.now());
    return { providerId: this.providerId, usage, limits: this.limits };
  }
}
