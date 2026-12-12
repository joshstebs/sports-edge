/**
 * Provider error taxonomy.
 *
 * Every failure a provider can produce is classified once, here, so downstream
 * code never has to guess whether "HTTP 401" means a bad key or an exhausted
 * free tier, or whether a failure is worth retrying. This is the part of the
 * layer that stops a silent failure from being read as "no data".
 */

export type ProviderErrorKind =
  /** No credential configured; the provider was never called. */
  | 'not_configured'
  /** Credential rejected. */
  | 'auth'
  /** Plan credits spent (some providers return 401 or 402 for this). */
  | 'quota_exhausted'
  /** Short-term request-rate cap, worth retrying after `retryAfterMs`. */
  | 'rate_limited'
  /** No response inside the deadline. */
  | 'timeout'
  /** DNS/TLS/socket failure, or the runtime's fetch threw. */
  | 'network'
  /** 5xx. */
  | 'server_error'
  /** 2xx with a body that does not match the expected shape. */
  | 'invalid_payload'
  /** Provider says this event/market/player does not exist. */
  | 'not_found'
  /** Valid response that legitimately has no data (off-season, no props). */
  | 'no_data'
  /** A local guard (quota budget, circuit breaker) refused the call. */
  | 'guard_blocked'
  | 'unknown';

export interface ProviderErrorInit {
  kind: ProviderErrorKind;
  message: string;
  providerId?: string;
  httpStatus?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

/** Kinds where an immediate retry can plausibly succeed. */
const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set<ProviderErrorKind>([
  'rate_limited',
  'timeout',
  'network',
  'server_error',
]);

export function isRetryableKind(kind: ProviderErrorKind): boolean {
  return RETRYABLE.has(kind);
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly providerId: string | null;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(init: ProviderErrorInit) {
    super(init.message);
    this.name = 'ProviderError';
    this.kind = init.kind;
    this.providerId = init.providerId ?? null;
    this.httpStatus = init.httpStatus ?? null;
    this.retryable = init.retryable ?? isRetryableKind(init.kind);
    this.retryAfterMs = init.retryAfterMs ?? null;
    if (init.cause !== undefined) (this as { cause?: unknown }).cause = init.cause;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      kind: this.kind,
      message: this.message,
      providerId: this.providerId,
      httpStatus: this.httpStatus,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
    };
  }
}

/**
 * Map an HTTP status to a kind.
 *
 * `quotaBody` lets a caller pass the parsed body so a provider that signals
 * "credits spent" inside a 401/402 body is classified as quota exhaustion
 * rather than an auth failure. Guessing wrong here is what makes a misconfigured
 * key look identical to an empty plan.
 */
export function classifyHttpStatus(status: number, quotaBody = false): ProviderErrorKind {
  if (quotaBody) return 'quota_exhausted';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota_exhausted';
  if (status === 404) return 'not_found';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'invalid_payload';
  return 'unknown';
}

/** True when a 401/402 body is really a "your plan has no credits" signal. */
export function bodySignalsQuota(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const text = JSON.stringify(body).toLowerCase();
  return (
    text.includes('request_limit_reached') ||
    text.includes('quota') ||
    text.includes('usage limit') ||
    text.includes('out of credits') ||
    text.includes('credit limit') ||
    text.includes('insufficient credit')
  );
}

export function httpStatusToRetryAfterMs(status: number, headerValue?: string | null): number | undefined {
  if (headerValue) {
    const secs = Number(headerValue);
    if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  }
  if (status === 429) return 60_000;
  if (status >= 500) return 5_000;
  return undefined;
}

/**
 * Strip anything that looks like a credential from text that may be logged or
 * returned. Provider errors carry request URLs, and most odds APIs put the key
 * in the query string, so redaction is applied at the error boundary rather
 * than trusting every call site to remember.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/((?:api[_-]?key|apikey|token|password|secret)\s*=\s*)[^&\s"'`]+/gi, '$1[redacted]'],
  [/(["']?(?:api[_-]?key|apikey|token|password|secret|authorization)["']?\s*[:=]\s*["'])[^"']{6,}/gi, '$1[redacted]'],
  [/github_pat_[A-Za-z0-9_]+/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [redacted]'],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Normalise anything thrown by an adapter into a `ProviderError`. */
export function toProviderError(err: unknown, providerId: string): ProviderError {
  if (err instanceof ProviderError) return err;
  const anyErr = err as { name?: string; message?: string; cause?: { name?: string } };
  const name = anyErr?.name ?? '';
  const message = redactSecrets(anyErr?.message ?? String(err));
  if (name === 'AbortError' || name === 'TimeoutError' || /abort|timed? ?out/i.test(message)) {
    return new ProviderError({ kind: 'timeout', message: `timeout: ${message}`, providerId, cause: err });
  }
  if (name === 'TypeError' || /fetch failed|network|econn|enotfound/i.test(message)) {
    return new ProviderError({ kind: 'network', message: `network: ${message}`, providerId, cause: err });
  }
  return new ProviderError({ kind: 'unknown', message, providerId, cause: err });
}
