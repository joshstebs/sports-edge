/**
 * Provider health and circuit breaking.
 *
 * A provider that is timing out should be skipped quickly and reported as
 * degraded, not retried in every code path until the page is slow and the cause
 * is invisible. The circuit opens after repeated failures, stays open for a
 * cooldown, then allows a single trial request (half-open) before closing again.
 *
 * Health is data, not logging: `snapshot()` is what the monitoring endpoint
 * reads, and it is the only place that knows a provider is down.
 */

import type { ProviderErrorKind } from './errors.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderHealthSnapshot {
  providerId: string;
  state: CircuitState;
  requests: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorKind: ProviderErrorKind | null;
  avgLatencyMs: number | null;
  /** When the circuit opened, ISO 8601 UTC. */
  openedAt: string | null;
  /** When a half-open trial is allowed, ISO 8601 UTC. */
  retryAt: string | null;
}

export interface HealthClock {
  now(): number;
}

export interface CircuitOptions {
  providerId: string;
  /** Failures in a row before the circuit opens. Default 3. */
  openAfterFailures?: number;
  /** How long the circuit stays open before a trial. Default 60s. */
  cooldownMs?: number;
  clock?: HealthClock;
}

export interface AttemptDecision {
  allowed: boolean;
  state: CircuitState;
  retryAfterMs: number | null;
}

export class ProviderHealthMonitor {
  readonly providerId: string;
  private readonly openAfterFailures: number;
  private readonly cooldownMs: number;
  private readonly clock: HealthClock;

  private state: CircuitState = 'closed';
  private requests = 0;
  private successes = 0;
  private failures = 0;
  private consecutiveFailures = 0;
  private totalLatencyMs = 0;
  private latencySamples = 0;
  private lastSuccessAtMs: number | null = null;
  private lastFailureAtMs: number | null = null;
  private lastErrorKind: ProviderErrorKind | null = null;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = false;

  constructor(opts: CircuitOptions) {
    this.providerId = opts.providerId;
    this.openAfterFailures = opts.openAfterFailures ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 60_000;
    this.clock = opts.clock ?? { now: () => Date.now() };
  }

  /** May this provider be called right now? */
  canAttempt(): AttemptDecision {
    if (this.state === 'open') {
      const elapsed = this.clock.now() - (this.openedAtMs ?? 0);
      if (elapsed >= this.cooldownMs) {
        this.state = 'half_open';
        // The trial counts as in flight immediately, otherwise every concurrent
        // caller would also be allowed through and the probe becomes a burst.
        this.halfOpenInFlight = true;
        return { allowed: true, state: 'half_open', retryAfterMs: null };
      }
      return { allowed: false, state: 'open', retryAfterMs: this.cooldownMs - elapsed };
    }
    if (this.state === 'half_open') {
      // One trial at a time; concurrent callers wait for its verdict.
      if (this.halfOpenInFlight) return { allowed: false, state: 'half_open', retryAfterMs: this.cooldownMs };
      this.halfOpenInFlight = true;
      return { allowed: true, state: 'half_open', retryAfterMs: null };
    }
    return { allowed: true, state: 'closed', retryAfterMs: null };
  }

  recordSuccess(latencyMs = 0): void {
    this.requests += 1;
    this.successes += 1;
    this.consecutiveFailures = 0;
    this.lastSuccessAtMs = this.clock.now();
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      this.totalLatencyMs += latencyMs;
      this.latencySamples += 1;
    }
    this.state = 'closed';
    this.openedAtMs = null;
    this.halfOpenInFlight = false;
  }

  recordFailure(kind: ProviderErrorKind, opts: { countsTowardCircuit?: boolean } = {}): void {
    this.requests += 1;
    this.failures += 1;
    this.lastFailureAtMs = this.clock.now();
    this.lastErrorKind = kind;
    // "No data" and "not configured" are not health problems: an off-season
    // league or a missing key must not open the circuit for everyone else.
    const counts = opts.countsTowardCircuit ?? !['no_data', 'not_configured', 'not_found'].includes(kind);
    if (!counts) {
      this.halfOpenInFlight = false;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.state === 'half_open' || this.consecutiveFailures >= this.openAfterFailures) {
      this.state = 'open';
      this.openedAtMs = this.clock.now();
    }
    this.halfOpenInFlight = false;
  }

  snapshot(): ProviderHealthSnapshot {
    return {
      providerId: this.providerId,
      state: this.state,
      requests: this.requests,
      successes: this.successes,
      failures: this.failures,
      consecutiveFailures: this.consecutiveFailures,
      lastSuccessAt: this.lastSuccessAtMs === null ? null : new Date(this.lastSuccessAtMs).toISOString(),
      lastFailureAt: this.lastFailureAtMs === null ? null : new Date(this.lastFailureAtMs).toISOString(),
      lastErrorKind: this.lastErrorKind,
      avgLatencyMs: this.latencySamples === 0 ? null : Math.round(this.totalLatencyMs / this.latencySamples),
      openedAt: this.openedAtMs === null ? null : new Date(this.openedAtMs).toISOString(),
      retryAt:
        this.state === 'open' && this.openedAtMs !== null
          ? new Date(this.openedAtMs + this.cooldownMs).toISOString()
          : null,
    };
  }
}

/** One monitor per provider id. */
export class HealthRegistry {
  private readonly monitors = new Map<string, ProviderHealthMonitor>();
  private readonly defaults: Omit<CircuitOptions, 'providerId'>;

  constructor(defaults: Omit<CircuitOptions, 'providerId'> = {}) {
    this.defaults = defaults;
  }

  get(providerId: string): ProviderHealthMonitor {
    let monitor = this.monitors.get(providerId);
    if (!monitor) {
      monitor = new ProviderHealthMonitor({ providerId, ...this.defaults });
      this.monitors.set(providerId, monitor);
    }
    return monitor;
  }

  snapshotAll(): ProviderHealthSnapshot[] {
    return [...this.monitors.values()].map((m) => m.snapshot()).sort((a, b) => a.providerId.localeCompare(b.providerId));
  }
}
