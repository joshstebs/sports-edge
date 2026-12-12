/**
 * Empty-response breaker.
 *
 * An empty answer is not cached (see `cache.ts`), which is correct — a transient
 * outage must not become a 60-second "no games today". The cost of that
 * correctness is that a provider which keeps returning nothing is asked again on
 * every single call, and each of those asks is a metered request against the
 * account budget. A quiet slate plus a polling client is enough to drain a day's
 * credits and never produce a row.
 *
 * So repeated empties are treated as a signal, not a result:
 *
 *   - the first `threshold` empties for a key are answered normally (they may be
 *     genuine — an off-season league really is empty);
 *   - the next attempt is refused *without contacting the provider*, with the
 *     retry delay attached;
 *   - any real data resets the count immediately.
 *
 * The key is the provider+query cache key, so an empty NBA slate cannot pause
 * MLB, and the breaker is per finding rather than per global outage.
 */

import type { GuardClock } from './rateLimit.js';

export interface EmptyResponseBreakerOptions {
  /** Consecutive empties tolerated before pausing. Default 3. */
  threshold?: number;
  /** How long the key stays paused. Default 60 s. */
  cooldownMs?: number;
  clock?: GuardClock;
}

export interface BreakerDecision {
  allowed: boolean;
  consecutive: number;
  /** Milliseconds until the key may be tried again; null when allowed. */
  retryAfterMs: number | null;
}

export interface BreakerSnapshot {
  key: string;
  consecutive: number;
  blockedUntil: number | null;
}

interface BreakerEntry {
  consecutive: number;
  blockedUntil: number | null;
}

export class EmptyResponseBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly clock: GuardClock;
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(opts: EmptyResponseBreakerOptions = {}) {
    const threshold = opts.threshold ?? 3;
    const cooldownMs = opts.cooldownMs ?? 60_000;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError(`EmptyResponseBreaker threshold must be a whole number >= 1, received ${String(opts.threshold)}`);
    }
    if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError(`EmptyResponseBreaker cooldownMs must be a finite number >= 0, received ${String(opts.cooldownMs)}`);
    }
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.clock = opts.clock ?? { now: () => Date.now() };
  }

  /** May this key call the provider right now? Never mutates the count. */
  canAttempt(key: string): BreakerDecision {
    const entry = this.entries.get(key);
    if (!entry || entry.blockedUntil === null) {
      return { allowed: true, consecutive: entry?.consecutive ?? 0, retryAfterMs: null };
    }
    const remaining = entry.blockedUntil - this.clock.now();
    if (remaining <= 0) {
      // Cooldown served: allow the probe, keeping the count so one more empty
      // re-pauses instead of granting a fresh full threshold of requests.
      return { allowed: true, consecutive: entry.consecutive, retryAfterMs: null };
    }
    return { allowed: false, consecutive: entry.consecutive, retryAfterMs: remaining };
  }

  /** Record an empty answer. Returns the state after the recording. */
  recordEmpty(key: string): BreakerDecision {
    const previous = this.entries.get(key) ?? { consecutive: 0, blockedUntil: null };
    const consecutive = previous.consecutive + 1;
    const blockedUntil =
      consecutive >= this.threshold ? this.clock.now() + this.cooldownMs : previous.blockedUntil;
    this.entries.set(key, { consecutive, blockedUntil });
    const retryAfterMs = blockedUntil === null ? null : Math.max(0, blockedUntil - this.clock.now());
    return { allowed: blockedUntil === null || retryAfterMs === 0, consecutive, retryAfterMs };
  }

  /** Real data: the provider is healthy for this key, so forget the streak. */
  recordData(key: string): void {
    this.entries.delete(key);
  }

  snapshot(): BreakerSnapshot[] {
    return [...this.entries.entries()].map(([key, entry]) => ({
      key,
      consecutive: entry.consecutive,
      blockedUntil: entry.blockedUntil,
    }));
  }

  clear(): void {
    this.entries.clear();
  }
}
