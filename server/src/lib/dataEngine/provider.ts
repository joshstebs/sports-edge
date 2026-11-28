/**
 * The provider call pipeline.
 *
 * Every provider call goes through the same ordered gates, so behaviour cannot
 * drift between adapters:
 *
 *   circuit breaker → cache → spend guard → rate limit → dedupe → fetch
 *   → map/validate → cache only on success → health record → envelope
 *
 * The order is deliberate. The circuit and cache are free, so they run before
 * anything that costs a request. The spend guard runs before the rate limiter
 * because money is the harder limit. Failures are recorded against health and
 * never cached, so a transient outage cannot become a five-minute "no data".
 */

import {
  ProviderError,
  bodySignalsQuota,
  classifyHttpStatus,
  httpStatusToRetryAfterMs,
  toProviderError,
  type ProviderErrorKind,
} from './errors.js';
import { TtlCache, isEmptyResult } from './cache.js';
import { ProviderHealthMonitor, type HealthRegistry } from './health.js';
import { QuotaGuard, TokenBucket, type QuotaLimits } from './rateLimit.js';
import { envelopeFor, unavailable, type DataEnvelope, type UnavailableCode, type UnavailableReason } from './state.js';
import type { Provenance, ProviderDescriptor } from './types.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProviderHttpOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Providers that signal exhausted credits inside a 401/402 body. */
  quotaBodyOnAuthFailure?: boolean;
  userAgent?: string;
}

export interface HttpJsonResult<T> {
  body: T;
  status: number;
  headers: Headers;
  latencyMs: number;
}

/**
 * Thin HTTP layer: one timeout, one classification of every non-2xx, one JSON
 * parse guard. Adapters never see a raw `Response`, so they cannot accidentally
 * treat an error body as data.
 */
export class ProviderHttp {
  private readonly providerId: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly quotaBodyOnAuthFailure: boolean;
  private readonly userAgent: string;

  constructor(providerId: string, opts: ProviderHttpOptions = {}) {
    this.providerId = providerId;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.quotaBodyOnAuthFailure = opts.quotaBodyOnAuthFailure ?? true;
    this.userAgent = opts.userAgent ?? 'SportsDataEngine/1.0 (+https://sports-edge-kohl.vercel.app)';
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<HttpJsonResult<T>> {
    const startedAt = Date.now();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    };
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw toProviderError(err, this.providerId);
    }
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = raw || null;
      }
      const quota = this.quotaBodyOnAuthFailure && bodySignalsQuota(parsed);
      const kind = classifyHttpStatus(response.status, quota);
      throw new ProviderError({
        kind,
        message: `${this.providerId}: HTTP ${response.status}${describeBody(parsed)}`,
        providerId: this.providerId,
        httpStatus: response.status,
        retryAfterMs: httpStatusToRetryAfterMs(response.status, response.headers.get('retry-after')),
      });
    }

    const text = await response.text().catch(() => '');
    if (!text) {
      // 204 and empty 200 are "no data", not a parse failure.
      throw new ProviderError({
        kind: 'no_data',
        message: `${this.providerId}: empty response body`,
        providerId: this.providerId,
        httpStatus: response.status,
      });
    }
    let body: T;
    try {
      body = JSON.parse(text) as T;
    } catch (err) {
      throw new ProviderError({
        kind: 'invalid_payload',
        message: `${this.providerId}: response was not valid JSON`,
        providerId: this.providerId,
        httpStatus: response.status,
        cause: err,
      });
    }
    return { body, status: response.status, headers: response.headers, latencyMs };
  }
}

function describeBody(body: unknown): string {
  if (!body) return '';
  if (typeof body === 'string') return ` — ${body.slice(0, 160)}`;
  const asRecord = body as { message?: unknown; error?: unknown; error_code?: unknown };
  const message = asRecord.message ?? asRecord.error ?? asRecord.error_code;
  return typeof message === 'string' ? ` — ${message.slice(0, 160)}` : '';
}

/** How each error kind appears in the envelope a caller actually receives. */
export function unavailableCodeFor(kind: ProviderErrorKind): UnavailableCode {
  switch (kind) {
    case 'not_configured':
      return 'not_configured';
    case 'quota_exhausted':
      return 'quota_exhausted';
    case 'no_data':
      return 'no_data';
    case 'not_found':
      return 'not_found';
    case 'invalid_payload':
      return 'invalid_payload';
    default:
      return 'provider_error';
  }
}

export interface LoadedData<T> {
  data: T;
  /** Provider's observation time; drives freshness. */
  capturedAt: string | null;
  provenance: Provenance;
}

export interface ProviderReadOptions {
  /** Cache key; use `quoteRequestKey` or another canonical key. */
  key: string;
  /** Cache lifetime. Defaults to the descriptor's quote window. */
  ttlMs?: number;
  /** Serve an expired entry this old, labelled stale, instead of calling out. */
  staleMs?: number;
  /** Freshness window applied to the returned envelope. */
  maxAgeSeconds?: number;
}

export interface ProviderClientOptions {
  descriptor: ProviderDescriptor;
  cache: TtlCache;
  health: HealthRegistry;
  now?: () => number;
  /** Requests per second budget. Omit for an unlimited provider. */
  limiter?: TokenBucket;
  /** Daily request/credit budget. Omit when the provider is free. */
  quota?: QuotaGuard;
}

export interface ProviderClientDeps {
  cache?: TtlCache;
  health?: HealthRegistry;
  now?: () => number;
}

/**
 * One configured provider. Instances are cheap; construct them at startup and
 * share them, so the cache and circuit are shared too.
 */
export class ProviderClient {
  readonly descriptor: ProviderDescriptor;
  private readonly cache: TtlCache;
  private readonly health: ProviderHealthMonitor;
  private readonly now: () => number;
  private readonly limiter: TokenBucket | null;
  private readonly quota: QuotaGuard | null;

  constructor(opts: ProviderClientOptions) {
    this.descriptor = opts.descriptor;
    this.cache = opts.cache;
    this.health = opts.health.get(opts.descriptor.id);
    this.now = opts.now ?? (() => Date.now());
    this.limiter = opts.limiter ?? null;
    this.quota = opts.quota ?? null;
  }

  quotaSnapshot(): ReturnType<QuotaGuard['snapshot']> | null {
    return this.quota ? this.quota.snapshot() : null;
  }

  healthSnapshot() {
    return this.health.snapshot();
  }

  limiterSnapshot() {
    return this.limiter ? this.limiter.snapshot() : null;
  }

  /**
   * Run one read. `load` performs the network call and returns already-mapped
   * data; this method owns caching, guards, health and the envelope.
   */
  async read<T>(load: () => Promise<LoadedData<T>>, opts: ProviderReadOptions): Promise<DataEnvelope<T>> {
    const maxAgeSeconds = opts.maxAgeSeconds ?? this.descriptor.quoteMaxAgeSeconds;
    const ttlMs = opts.ttlMs ?? maxAgeSeconds * 1000;
    const staleMs = opts.staleMs ?? 0;

    const attempt = this.health.canAttempt();
    if (!attempt.allowed) {
      return unavailable<T>(
        {
          code: 'guard_blocked',
          message: `${this.descriptor.id}: circuit open after repeated failures (${this.health.snapshot().consecutiveFailures} in a row)`,
          providerId: this.descriptor.id,
          errorKind: this.health.snapshot().lastErrorKind ?? 'unknown',
          retryable: true,
          ...(attempt.retryAfterMs !== null ? { retryAfterMs: attempt.retryAfterMs } : {}),
        },
        { maxAgeSeconds },
      );
    }

    const cached = await this.cache.get<LoadedData<T>>(opts.key, ttlMs, staleMs);
    if (cached) {
      const envelope = envelopeFor(cached.value.data, {
        capturedAt: cached.value.capturedAt,
        nowMs: this.now(),
        maxAgeSeconds,
        provenance: cached.value.provenance,
      });
      if (cached.fresh && envelope.status === 'valid') return envelope;
      // Expired entry served on purpose: label it, never pass it off as current.
      return envelope.status === 'valid' ? { ...envelope, status: 'stale' } : envelope;
    }

    return this.cache.singleFlight(opts.key, async () => {
      const startedAt = this.now();

      // Guards are inside the single-flight on purpose: ten concurrent identical
      // reads must consume one quota charge and one HTTP request, not ten.
      if (this.quota) {
        const decision = await this.quota.reserve(1);
        if (!decision.allowed) {
          this.health.recordFailure(decision.code, { countsTowardCircuit: false });
          return unavailable<T>(
            {
              code: decision.code,
              message: decision.message,
              providerId: this.descriptor.id,
              errorKind: decision.code,
              retryable: false,
            },
            { maxAgeSeconds },
          );
        }
      }

      if (this.limiter) {
        const tokens = this.limiter.take(1);
        if (!tokens.allowed) {
          return unavailable<T>(
            {
              code: 'guard_blocked',
              message: `${this.descriptor.id}: local rate limit reached`,
              providerId: this.descriptor.id,
              errorKind: 'rate_limited',
              retryable: true,
              ...(tokens.retryAfterMs !== null ? { retryAfterMs: tokens.retryAfterMs } : {}),
            },
            { maxAgeSeconds },
          );
        }
      }
      try {
        const loaded = await load();
        if (isEmptyResult(loaded.data)) {
          this.health.recordFailure('no_data', { countsTowardCircuit: false });
          return unavailable<T>(
            {
              code: 'no_data',
              message: `${this.descriptor.id}: provider returned no rows`,
              providerId: this.descriptor.id,
              errorKind: 'no_data',
              retryable: false,
            },
            { maxAgeSeconds },
          );
        }
        await this.cache.set(opts.key, loaded, { ttlMs });
        this.health.recordSuccess(this.now() - startedAt);
        return envelopeFor(loaded.data, {
          capturedAt: loaded.capturedAt,
          nowMs: this.now(),
          maxAgeSeconds,
          provenance: loaded.provenance,
        });
      } catch (err) {
        const error = toProviderError(err, this.descriptor.id);
        this.health.recordFailure(error.kind, { countsTowardCircuit: error.retryable || error.kind === 'auth' });
        const reason: UnavailableReason = {
          code: unavailableCodeFor(error.kind),
          message: error.message,
          providerId: this.descriptor.id,
          errorKind: error.kind,
          retryable: error.retryable,
          ...(error.retryAfterMs !== null ? { retryAfterMs: error.retryAfterMs } : {}),
        };
        return unavailable<T>(reason, { maxAgeSeconds });
      }
    });
  }
}

export interface ProviderDefinition {
  descriptor: ProviderDescriptor;
  createClient(deps: ProviderClientDeps & { quotaLimits?: QuotaLimits }): ProviderClient;
}
