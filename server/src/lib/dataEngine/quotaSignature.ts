/**
 * The signed payload shared by the quota client and the quota Worker.
 *
 * It lives in one module on purpose: a signature scheme copied into two places
 * drifts, and the drift is invisible until every reservation fails at 3am. The
 * request id is inside the signed payload, so a captured request cannot be
 * replayed under a different id (which would defeat the idempotency check), and
 * it cannot be swapped for someone else's id.
 */

export const QUOTA_TIMESTAMP_HEADER = 'x-quota-timestamp';
export const QUOTA_SIGNATURE_HEADER = 'x-quota-signature';
export const QUOTA_REQUEST_ID_HEADER = 'x-quota-request-id';

export interface QuotaSignatureInput {
  timestamp: number | string;
  method: string;
  /** Path only (`/accounts/<id>/reserve`); the host is not signed. */
  path: string;
  /** Empty for reads, which are never charged. */
  requestId?: string;
  body?: string;
}

export function quotaSignaturePayload(input: QuotaSignatureInput): string {
  return [
    input.timestamp,
    input.method.toUpperCase(),
    input.path,
    input.requestId ?? '',
    input.body ?? '',
  ].join('\n');
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** A client-generated idempotency key: opaque, bounded, header-safe. */
export const isQuotaRequestId = (value: unknown): value is string =>
  typeof value === 'string' && REQUEST_ID.test(value);

/** 32 hex characters. Web Crypto, so the Worker and the server agree. */
export const newQuotaRequestId = (): string => crypto.randomUUID().replace(/-/g, '');
