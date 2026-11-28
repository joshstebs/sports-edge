/**
 * The valid / stale / unavailable distinction.
 *
 * - `valid`       data exists, the timestamp is usable, and it is inside the
 *                 freshness window.
 * - `stale`       data exists but cannot be proven current: expired, or the
 *                 timestamp is missing, unparseable, or far in the future. It is
 *                 returned and labelled — never silently presented as current.
 * - `unavailable` no usable data. `reason` is mandatory and is a normal,
 *                 expected response.
 *
 * Freshness fails closed. The earlier behaviour — treating an absent or invalid
 * timestamp as `valid`, and clamping a future timestamp to age 0 — meant a
 * provider that stopped sending timestamps, or a clock that jumped, produced
 * data labelled current. Now an unprovable timestamp is `stale` with a
 * `freshness.problem` code, so the reason is visible in the payload.
 *
 * A small amount of future skew is tolerated (default 120 s) because provider
 * clocks drift; beyond that the timestamp is rejected rather than clamped.
 *
 * Fresh is not the same as sound. A payload can be one second old and still
 * contain a market whose outcomes or prices are malformed; `integrity` carries
 * that verdict, and `isUsable()` requires both. See `integrity.ts`.
 */

import type { ProviderErrorKind } from './errors.js';
import type { MarketIntegrity } from './integrity.js';
import type { Provenance } from './types.js';

export type DataStatus = 'valid' | 'stale' | 'unavailable';

/** Why a freshness assessment could not confirm the data is current. */
export type FreshnessProblem = 'missing' | 'invalid' | 'future' | 'expired' | null;

export const DEFAULT_CLOCK_SKEW_TOLERANCE_SECONDS = 120;

export interface Freshness {
  /** Age of the observation in seconds; `null` when no trustworthy timestamp. */
  ageSeconds: number | null;
  maxAgeSeconds: number;
  /** The observation timestamp freshness was measured from. */
  capturedAt: string | null;
  /** `null` only when the data is provably inside its window. */
  problem: FreshnessProblem;
  /** Seconds the timestamp sits in the future, when `problem === 'future'`. */
  clockSkewSeconds: number | null;
}

export type UnavailableCode =
  | 'not_configured'
  | 'provider_error'
  | 'no_data'
  | 'quota_exhausted'
  | 'guard_blocked'
  | 'invalid_payload'
  | 'not_found';

export interface UnavailableReason {
  code: UnavailableCode;
  message: string;
  providerId?: string;
  errorKind?: ProviderErrorKind;
  retryable?: boolean;
  retryAfterMs?: number;
}

export interface DegradedNote {
  providerId: string;
  code: UnavailableCode;
  message: string;
  retryable: boolean;
}

export interface DataEnvelope<T> {
  status: DataStatus;
  /** `null` unless an observation exists. Never a placeholder value. */
  data: T | null;
  freshness: Freshness;
  reason: UnavailableReason | null;
  provenance: Provenance | null;
  /** Other providers that failed while this one succeeded. */
  degraded: DegradedNote[];
  /**
   * Present for quote payloads: whether every market in the response was
   * structurally usable. `ok: false` means the envelope must not be treated as
   * usable even when `status` is `valid`.
   */
  integrity?: MarketIntegrity;
}

function assertMaxAge(maxAgeSeconds: number): void {
  if (typeof maxAgeSeconds !== 'number' || !Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new RangeError(`maxAgeSeconds must be a finite number >= 0, received ${String(maxAgeSeconds)}`);
  }
}

function assertSkew(skewSeconds: number): void {
  if (typeof skewSeconds !== 'number' || !Number.isFinite(skewSeconds) || skewSeconds < 0) {
    throw new RangeError(`clockSkewToleranceSeconds must be a finite number >= 0, received ${String(skewSeconds)}`);
  }
}

/**
 * Assess one observation. Pure: the caller supplies `nowMs`.
 *
 * Rules, in order:
 *   - no timestamp            -> `missing`
 *   - unparseable timestamp   -> `invalid`
 *   - ahead by more than skew -> `future` (rejected, not clamped)
 *   - ahead within skew       -> tolerated, age 0
 *   - older than the window   -> `expired`
 *   - otherwise               -> clean, with a numeric age
 */
export function assessFreshness(
  capturedAt: string | null | undefined,
  nowMs: number,
  maxAgeSeconds: number,
  clockSkewToleranceSeconds = DEFAULT_CLOCK_SKEW_TOLERANCE_SECONDS,
): Freshness {
  assertMaxAge(maxAgeSeconds);
  assertSkew(clockSkewToleranceSeconds);
  if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be a finite number, received ${String(nowMs)}`);

  const base: Freshness = {
    ageSeconds: null,
    maxAgeSeconds,
    capturedAt: capturedAt ?? null,
    problem: null,
    clockSkewSeconds: null,
  };

  if (capturedAt === null || capturedAt === undefined || capturedAt === '') {
    return { ...base, problem: 'missing' };
  }
  const parsed = typeof capturedAt === 'string' ? Date.parse(capturedAt) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return { ...base, problem: 'invalid' };
  }

  const rawAge = (nowMs - parsed) / 1000;
  if (rawAge < -clockSkewToleranceSeconds) {
    return { ...base, problem: 'future', clockSkewSeconds: Math.round(-rawAge) };
  }
  const ageSeconds = Math.max(0, Math.round(rawAge));
  if (ageSeconds > maxAgeSeconds) {
    return { ...base, ageSeconds, problem: 'expired' };
  }
  return { ...base, ageSeconds, problem: null };
}

/** Seconds between a capture time and `now`; `null` if there is no usable timestamp. */
export function ageSeconds(capturedAt: string | null | undefined, nowMs: number): number | null {
  return assessFreshness(capturedAt, nowMs, Number.MAX_SAFE_INTEGER).ageSeconds;
}

export function freshnessOf(
  capturedAt: string | null | undefined,
  nowMs: number,
  maxAgeSeconds: number,
  clockSkewToleranceSeconds = DEFAULT_CLOCK_SKEW_TOLERANCE_SECONDS,
): Freshness {
  return assessFreshness(capturedAt, nowMs, maxAgeSeconds, clockSkewToleranceSeconds);
}

export interface EnvelopeOptions {
  capturedAt?: string | null;
  nowMs: number;
  maxAgeSeconds: number;
  provenance?: Provenance | null;
  degraded?: DegradedNote[];
  clockSkewToleranceSeconds?: number;
  integrity?: MarketIntegrity;
}

/**
 * Wrap data that exists. The caller does not choose valid-vs-stale: the
 * timestamp decides, and an unprovable timestamp is stale by default.
 */
export function envelopeFor<T>(data: T, opts: EnvelopeOptions): DataEnvelope<T> {
  const freshness = assessFreshness(
    opts.capturedAt ?? opts.provenance?.observedAt ?? null,
    opts.nowMs,
    opts.maxAgeSeconds,
    opts.clockSkewToleranceSeconds ?? DEFAULT_CLOCK_SKEW_TOLERANCE_SECONDS,
  );
  return {
    status: freshness.problem === null ? 'valid' : 'stale',
    data,
    freshness,
    reason: null,
    provenance: opts.provenance ?? null,
    degraded: opts.degraded ?? [],
    ...(opts.integrity ? { integrity: opts.integrity } : {}),
  };
}

export function unavailable<T>(
  reason: UnavailableReason,
  opts: { maxAgeSeconds?: number; degraded?: DegradedNote[] } = {},
): DataEnvelope<T> {
  return {
    status: 'unavailable',
    data: null,
    freshness: { ageSeconds: null, maxAgeSeconds: opts.maxAgeSeconds ?? 0, capturedAt: null, problem: 'missing', clockSkewSeconds: null },
    reason,
    provenance: null,
    degraded: opts.degraded ?? [],
  };
}

/**
 * True only for usable, in-window, provably current, structurally sound data.
 *
 * All three conditions matter: fresh data with a malformed market is not usable,
 * and neither is well-formed data whose timestamp cannot be trusted.
 */
export function isUsable<T>(env: DataEnvelope<T>): env is DataEnvelope<T> & { data: T; status: 'valid' } {
  return (
    env.status === 'valid' &&
    env.data !== null &&
    env.freshness.problem === null &&
    (env.integrity?.ok ?? true)
  );
}

/** True when there is an observation, in-window or not. */
export function hasObservation<T>(env: DataEnvelope<T>): env is DataEnvelope<T> & { data: T } {
  return env.status !== 'unavailable' && env.data !== null;
}
