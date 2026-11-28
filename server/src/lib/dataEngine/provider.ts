/**
 * The provider call pipeline.
 *
 * Every provider call goes through the same ordered gates, so behaviour cannot
 * drift between adapters:
 *
 *   circuit breaker → cache → (per attempt: spend guard → rate limit) → fetch
 *   → map/validate → cache only on success → health record → envelope
 *
 * Hardening notes, each with a regression test:
 *
 * - **Cache isolation.** Keys are namespaced with the provider id, so two
 *   providers configured with the same caller key cannot serve each other's
 *   rows, and a league-specific client cannot read another league's slate.
 * - **Retry accounting.** A retry is a second request, so it reserves budget
 *   again. Retries are off by default; when enabled every attempt is charged.
 * - **Credential redaction.** Provider errors routinely embed the request URL,
 *   which for many odds APIs contains the key. Messages are redacted before
 *   they reach a log, an envelope or a client.
 * - **Input validation.** Windows, TTLs and retry counts are validated, because a
 *   `NaN` window makes every freshness comparison false.
 */

import {
  ProviderError,
  bodySignalsQuota,
  classifyHttpStatus,
  httpStatusToRetryAfterMs,
  redactSecrets,
  toProviderError,
  type ProviderErrorKind,
} from './errors.js';
import { TtlCache, isEmptyResult } from './cache.js';
import { EmptyResponseBreaker } from './emptyBreaker.js';
import type { MarketIntegrity } from './integrity.js';
import { ProviderHealthMonitor, type HealthRegistry } from './health.js';
import { QuotaGuard, TokenBucket } from './rateLimit.js';
import { envelopeFor, unavailable, type DataEnvelope, type UnavailableCode, type UnavailableReason } from './state.js';
import type { Provenance, ProviderDescriptor } from './types.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_RETRY_ON: readonly ProviderErrorKind[] = ['rate_limited', 'timeout', 'network', 'server_error'];
const MAX_RESPONSE_CHARS = 5_000_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function requireFiniteNonNegative(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0, received ${String(value)}`);
  }
}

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
 * parse guard, one size guard, and redaction of anything that looks like a key.
 * Adapters never see a raw `Response`, so they cannot mistake an error body for
 * data.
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
      // Runtime fetch errors often carry the URL, which may contain the API key.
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
        message: redactSecrets(`${this.providerId}: HTTP ${response.status}${describeBody(parsed)}`),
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
    if (text.length > MAX_RESPONSE_CHARS) {
      throw new ProviderError({
        kind: 'invalid_payload',
        message: `${this.providerId}: response too large (${text.length} chars)`,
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
  if (typeof body === 'string') return ` — ${redactSecrets(body.slice(0, 160))}`;
  const asRecord = body as { message?: unknown; error?: unknown; error_code?: unknown };
  const message = asRecord.message ?? asRecord.error ?? asRecord.error_code;
  return typeof message === 'string' ? ` — ${redactSecrets(message.slice(0, 160))}` : '';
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
  /** Structural soundness of the payload, when the adapter can assess it. */
  integrity?: MarketIntegrity;
}

export interface RetryOptions {
  /** Total attempts including the first. Default 1 (no retry). */
  attempts?: number;
  /** Error kinds worth another request. Defaults to the transient kinds. */
  retryOn?: readonly ProviderErrorKind[];
  /** Delay between attempts. Default 0 — set it for live providers. */
  backoffMs?: number;
}

export interface ProviderReadOptions {
  /** Caller key; namespaced internally with the provider id. */
  key: string;
  /** Cache lifetime. Defaults to the descriptor's quote window. */
  ttlMs?: number;
  /** Serve an expired entry this old, labelled stale, instead of calling out. */
  staleMs?: number;
  /** Freshness window applied to the returned envelope. */
  maxAgeSeconds?: number;
  /** Allowed future skew before a timestamp is rejected. */
  clockSkewToleranceSeconds?: number;
  retry?: RetryOptions;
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
  /** Pauses repeated empty answers so they cannot spend the budget. */
  breaker?: EmptyResponseBreaker;
  /** Attribution label for quota spend, e.g. the league or app id. */
  lease?: string;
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
  private readonly breaker: EmptyResponseBreaker | null;
  private readonly lease: string;

  constructor(opts: ProviderClientOptions) {
    this.descriptor = opts.descriptor;
    this.cache = opts.cache;
    this.health = opts.health.get(opts.descriptor.id);
    this.now = opts.now ?? (() => Date.now());
    this.limiter = opts.limiter ?? null;
    this.quota = opts.quota ?? null;
    this.breaker = opts.breaker ?? null;
    this.lease = opts.lease ?? opts.descriptor.id;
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

  /** Provider-scoped cache key: two providers can never share an entry. */
  private cacheKey(key: string): string {
    return `${this.descriptor.id}::${key}`;
  }

  /**
   * Run one read. `load` performs the network call and returns already-mapped
   * data; this method owns caching, guards, health and the envelope.
   */
  async read<T>(load: () => Promise<LoadedData<T>>, opts: ProviderReadOptions): Promise<DataEnvelope<T>> {
    if (typeof opts?.key !== 'string' || opts.key.length === 0) {
      throw new RangeError('read() requires a non-empty cache key');
    }
    const maxAgeSeconds = opts.maxAgeSeconds ?? this.descriptor.quoteMaxAgeSeconds;
    requireFiniteNonNegative('maxAgeSeconds', maxAgeSeconds);
    const ttlMs = opts.ttlMs ?? maxAgeSeconds * 1000;
    requireFiniteNonNegative('ttlMs', ttlMs);
    const staleMs = opts.staleMs ?? 0;
    requireFiniteNonNegative('staleMs', staleMs);
    const skew = opts.clockSkewToleranceSeconds;
    if (skew !== undefined) requireFiniteNonNegative('clockSkewToleranceSeconds', skew);

    const attempts = opts.retry?.attempts ?? 1;
    if (!Number.isInteger(attempts) || attempts < 1) {
      throw new RangeError(`retry.attempts must be a whole number >= 1, received ${String(attempts)}`);
    }
    const retryOn = new Set<ProviderErrorKind>(opts.retry?.retryOn ?? DEFAULT_RETRY_ON);
    const backoffMs = opts.retry?.backoffMs ?? 0;
    requireFiniteNonNegative('retry.backoffMs', backoffMs);

    const key = this.cacheKey(opts.key);
    const circuit = this.health.canAttempt();
    if (!circuit.allowed) {
      return unavailable<T>(
        {
          code: 'guard_blocked',
          message: `${this.descriptor.id}: circuit open after repeated failures (${this.health.snapshot().consecutiveFailures} in a row)`,
          providerId: this.descriptor.id,
          errorKind: this.health.snapshot().lastErrorKind ?? 'unknown',
          retryable: true,
          ...(circuit.retryAfterMs !== null ? { retryAfterMs: circuit.retryAfterMs } : {}),
        },
        { maxAgeSeconds },
      );
    }

    const cached = await this.cache.get<LoadedData<T>>(key, ttlMs, staleMs);
    if (cached) {
      const envelope = envelopeFor(cached.value.data, {
        capturedAt: cached.value.capturedAt,
        nowMs: this.now(),
        maxAgeSeconds,
        provenance: cached.value.provenance,
        ...(cached.value.integrity ? { integrity: cached.value.integrity } : {}),
        ...(skew !== undefined ? { clockSkewToleranceSeconds: skew } : {}),
      });
      if (cached.fresh && envelope.status === 'valid') return envelope;
      // Expired entry served on purpose: label it, never pass it off as current.
      return envelope.status === 'valid' ? { ...envelope, status: 'stale' } : envelope;
    }

    // One provider call, shared by every concurrent caller with this key.
    return this.cache.singleFlight(key, async () => {
      // Repeated empties are a spend problem, not a data problem: refuse before
      // touching the budget or the provider.
      const gate = this.breaker?.canAttempt(key);
      if (gate && !gate.allowed) {
        return unavailable<T>(
          {
            code: 'guard_blocked',
            message:
              `${this.descriptor.id}: paused after ${gate.consecutive} consecutive empty responses; ` +
              `not calling the provider again for ${gate.retryAfterMs ?? 0}ms`,
            providerId: this.descriptor.id,
            errorKind: 'no_data',
            retryable: true,
            ...(gate.retryAfterMs !== null ? { retryAfterMs: gate.retryAfterMs } : {}),
          },
          { maxAgeSeconds },
        );
      }

      let lastError: ProviderError | null = null;
      let lastReason: UnavailableReason | null = null;

      for (let attempt = 1; attempt <= attempts; attempt++) {
        // Guards run per attempt: a retry is another request and another charge.
        if (this.quota) {
          const decision = await this.quota.reserve(1, this.lease);
          if (!decision.allowed) {
            this.health.recordFailure(decision.code ?? 'quota_exhausted', { countsTowardCircuit: false });
            return unavailable<T>(
              {
                code: decision.code ?? 'quota_exhausted',
                message: decision.message ?? `${this.descriptor.id}: quota refused`,
                providerId: this.descriptor.id,
                errorKind: decision.code ?? 'quota_exhausted',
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

        const startedAt = this.now();
        try {
          const loaded = await load();
          if (isEmptyResult(loaded.data)) {
            this.breaker?.recordEmpty(key);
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
          await this.cache.set(key, loaded, { ttlMs });
          this.breaker?.recordData(key);
          this.health.recordSuccess(this.now() - startedAt);
          return envelopeFor(loaded.data, {
            capturedAt: loaded.capturedAt,
            nowMs: this.now(),
            maxAgeSeconds,
            provenance: loaded.provenance,
            ...(loaded.integrity ? { integrity: loaded.integrity } : {}),
            ...(skew !== undefined ? { clockSkewToleranceSeconds: skew } : {}),
          });
        } catch (err) {
          const error = toProviderError(err, this.descriptor.id);
          // An adapter that finds no usable rows throws `no_data`; that is an
          // empty answer and counts toward the pause.
          if (error.kind === 'no_data') this.breaker?.recordEmpty(key);
          lastError = error;
          lastReason = {
            code: unavailableCodeFor(error.kind),
            message: error.message,
            providerId: this.descriptor.id,
            errorKind: error.kind,
            retryable: error.retryable,
            ...(error.retryAfterMs !== null ? { retryAfterMs: error.retryAfterMs } : {}),
          };
          const canRetry = attempt < attempts && retryOn.has(error.kind);
          if (canRetry) {
            if (backoffMs > 0) await sleep(backoffMs);
            continue;
          }
          break;
        }
      }

      // Health records one outcome per read, not per attempt, so a retry storm
      // cannot open the circuit on its own.
      if (lastError) {
        this.health.recordFailure(lastError.kind, {
          countsTowardCircuit: lastError.retryable || lastError.kind === 'auth',
        });
      }
      return unavailable<T>(
        lastReason ?? {
          code: 'provider_error',
          message: `${this.descriptor.id}: read failed`,
          providerId: this.descriptor.id,
          errorKind: 'unknown',
          retryable: false,
        },
        { maxAgeSeconds },
      );
    });
  }
}

export interface ProviderDefinition {
  descriptor: ProviderDescriptor;
  createClient(deps: ProviderClientDeps): ProviderClient;
}
