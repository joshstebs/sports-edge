// Live provider telemetry for the diagnostics dashboard.
//
// Every odds and statistics provider records the outcome of its most recent
// call here. The dashboard reads this to answer the questions an operator
// actually asks: which providers are configured, which returned data, which
// are stale, and why a request produced no candidates. Nothing is fabricated:
// an unobserved provider reports `never-queried` rather than an assumed state.

export type ProviderKind = 'odds' | 'stats' | 'reference';

export interface ProviderObservation {
  provider: string;
  kind: ProviderKind;
  configured: boolean;
  /** Number of successful returns observed since process start. */
  successes: number;
  /** Number of failed returns observed since process start. */
  failures: number;
  /** Last time this provider returned usable data. */
  lastSuccessAt: string | null;
  /** Last time this provider failed. */
  lastFailureAt: string | null;
  /** Most recent failure or quota message, already safe to display. */
  lastError: string | null;
  /** Optional provider-reported quota/remaining allowance. */
  quota: { remaining: number | null; note?: string | null } | null;
}

const observations = new Map<string, ProviderObservation>();

function ensure(provider: string, kind: ProviderKind): ProviderObservation {
  let row = observations.get(provider);
  if (!row) {
    row = {
      provider, kind, configured: false, successes: 0, failures: 0,
      lastSuccessAt: null, lastFailureAt: null, lastError: null, quota: null,
    };
    observations.set(provider, row);
  }
  return row;
}

function safeMessage(error: unknown): string {
  // Never echo credentials or full URLs; keep a short, readable cause.
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return raw
    .replace(/api[_-]?key=[^&\s]+/gi, 'api_key=***')
    .replace(/key=[^&\s]+/gi, 'key=***')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***')
    .slice(0, 200);
}

export function recordProviderSuccess(
  provider: string,
  kind: ProviderKind,
  details: { configured?: boolean; quota?: { remaining: number | null; note?: string | null } | null } = {},
): void {
  const row = ensure(provider, kind);
  // A successful call is proof the provider is configured, even when no key
  // check ran for this composite entry.
  row.configured = details.configured ?? true;
  row.successes += 1;
  row.lastSuccessAt = new Date().toISOString();
  row.lastError = null;
  if (details.quota !== undefined) row.quota = details.quota;
}

export function recordProviderFailure(
  provider: string,
  kind: ProviderKind,
  error: unknown,
  details: { configured?: boolean; quota?: { remaining: number | null; note?: string | null } | null } = {},
): void {
  const row = ensure(provider, kind);
  row.configured = details.configured ?? row.configured;
  row.failures += 1;
  row.lastFailureAt = new Date().toISOString();
  row.lastError = safeMessage(error);
  if (details.quota !== undefined) row.quota = details.quota;
}

export function setProviderConfigured(provider: string, kind: ProviderKind, configured: boolean): void {
  ensure(provider, kind).configured = configured;
}

export function setProviderQuota(
  provider: string,
  kind: ProviderKind,
  quota: { remaining: number | null; note?: string | null } | null,
): void {
  ensure(provider, kind).quota = quota;
}

export function providerObservations(): ProviderObservation[] {
  return [...observations.values()].sort((a, b) => a.provider.localeCompare(b.provider));
}

/** Test-only reset so one suite cannot leak telemetry into another. */
export function resetProviderObservations(): void {
  observations.clear();
}

const STALE_MS = 30 * 60 * 1000;

export type ProviderHealth = 'ready' | 'degraded' | 'stale' | 'failing' | 'unconfigured' | 'never-queried';

export function classifyObservation(row: ProviderObservation, nowMs = Date.now()): ProviderHealth {
  if (!row.configured) return 'unconfigured';
  if (!row.lastSuccessAt && !row.lastFailureAt) return 'never-queried';
  if (row.lastFailureAt && (!row.lastSuccessAt || Date.parse(row.lastFailureAt) >= Date.parse(row.lastSuccessAt))) {
    return 'failing';
  }
  const lastSuccess = Date.parse(String(row.lastSuccessAt ?? ''));
  if (Number.isFinite(lastSuccess) && nowMs - lastSuccess > STALE_MS) return 'stale';
  return row.failures > 0 ? 'degraded' : 'ready';
}
