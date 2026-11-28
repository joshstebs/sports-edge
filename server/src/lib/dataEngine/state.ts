/**
 * The valid / stale / unavailable distinction.
 *
 * This is the whole point of the engine's response shape. SportsEdge already
 * fails closed on old prices; making that explicit in a shared type is what lets
 * four apps agree on "can this number be shown, or must it be shown as old?".
 *
 * - `valid`       data exists and is inside its freshness window.
 * - `stale`       data exists but is older than the window. Returned, labelled,
 *                 never silently presented as current.
 * - `unavailable` no usable data. `reason` is mandatory and is a normal,
 *                 expected response, not an error condition.
 */

import type { ProviderErrorKind } from './errors.js';
import type { Provenance } from './types.js';

export type DataStatus = 'valid' | 'stale' | 'unavailable';

export interface Freshness {
  /** Age of the observation in seconds; `null` when the provider gave no timestamp. */
  ageSeconds: number | null;
  maxAgeSeconds: number;
  /** The observation timestamp freshness was measured from. */
  capturedAt: string | null;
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
}

/** Seconds between a capture time and `now`; `null` if the timestamp is unusable. */
export function ageSeconds(capturedAt: string | null | undefined, nowMs: number): number | null {
  if (!capturedAt) return null;
  const at = Date.parse(capturedAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.round((nowMs - at) / 1000));
}

export function freshnessOf(
  capturedAt: string | null | undefined,
  nowMs: number,
  maxAgeSeconds: number,
): Freshness {
  return { ageSeconds: ageSeconds(capturedAt, nowMs), maxAgeSeconds, capturedAt: capturedAt ?? null };
}

export interface EnvelopeOptions {
  capturedAt?: string | null;
  nowMs: number;
  maxAgeSeconds: number;
  provenance?: Provenance | null;
  degraded?: DegradedNote[];
}

/**
 * Wrap data that exists. The caller does not choose valid-vs-stale: the age
 * decides, so no adapter can label an hour-old price "live".
 */
export function envelopeFor<T>(data: T, opts: EnvelopeOptions): DataEnvelope<T> {
  const freshness = freshnessOf(opts.capturedAt ?? opts.provenance?.observedAt ?? null, opts.nowMs, opts.maxAgeSeconds);
  const status: DataStatus = freshness.ageSeconds !== null && freshness.ageSeconds > opts.maxAgeSeconds ? 'stale' : 'valid';
  return {
    status,
    data,
    freshness,
    reason: null,
    provenance: opts.provenance ?? null,
    degraded: opts.degraded ?? [],
  };
}

export function unavailable<T>(
  reason: UnavailableReason,
  opts: { maxAgeSeconds?: number; degraded?: DegradedNote[] } = {},
): DataEnvelope<T> {
  return {
    status: 'unavailable',
    data: null,
    freshness: { ageSeconds: null, maxAgeSeconds: opts.maxAgeSeconds ?? 0, capturedAt: null },
    reason,
    provenance: null,
    degraded: opts.degraded ?? [],
  };
}

/** True only for usable, in-window data. Stale data must be handled explicitly. */
export function isUsable<T>(env: DataEnvelope<T>): env is DataEnvelope<T> & { data: T; status: 'valid' } {
  return env.status === 'valid' && env.data !== null;
}

/** True when there is an observation, in-window or not. */
export function hasObservation<T>(env: DataEnvelope<T>): env is DataEnvelope<T> & { data: T } {
  return env.status !== 'unavailable' && env.data !== null;
}
