/**
 * Cache and request de-duplication.
 *
 * Two behaviours here fix failure modes seen in the existing provider layer:
 *
 * 1. **Empty and failed results are not cached.** A transient outage that
 *    returns `[]` must not become a 60-second "there are no games" answer.
 *    Negative caching exists but is opt-in per call.
 * 2. **Concurrent identical requests are collapsed** into one provider call, so
 *    a chat turn, a cron job and a dashboard refresh do not each spend a credit.
 *
 * The store is an interface, so the same cache runs on a Map in SportsEdge and
 * on Cloudflare KV / a Durable Object without touching caller code.
 */

export interface CacheClock {
  now(): number;
}

export const systemClock: CacheClock = { now: () => Date.now() };

export interface CacheEntry {
  key: string;
  value: unknown;
  storedAt: number;
  ttlMs: number;
  /** True when the entry records a provider "no data" answer, never a failure. */
  negative: boolean;
}

export interface CacheStore {
  read(key: string): Promise<CacheEntry | null> | CacheEntry | null;
  write(entry: CacheEntry): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface MemoryCacheOptions {
  /** Hard cap so a long-lived process cannot grow without bound. */
  maxEntries?: number;
}

/** Process-local store. Cloudflare should back `CacheStore` with KV instead. */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;

  constructor(opts: MemoryCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 500;
  }

  read(key: string): CacheEntry | null {
    return this.entries.get(key) ?? null;
  }

  write(entry: CacheEntry): void {
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * A result that must never be cached as if it were data: no rows, no value, or
 * an error payload. Arrays are the common shape, so they are checked first.
 */
export function isEmptyResult(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const err = value as { ok?: unknown; error?: unknown; available?: unknown };
    if (err.ok === false) return true;
    if (err.available === false) return true;
    if (err.error !== undefined && Object.keys(value as object).length <= 2) return true;
    return Object.keys(value as object).length === 0;
  }
  return false;
}

export interface SetOptions {
  ttlMs: number;
  /** Opt in to caching an explicit "no data" answer. Default: do not cache. */
  allowNegative?: boolean;
}

export interface CachedValue<T> {
  value: T;
  entry: CacheEntry;
  /** Age in ms at read time. */
  ageMs: number;
  /** True when the entry is inside `ttlMs`; false when only inside `staleMs`. */
  fresh: boolean;
}

export class TtlCache {
  private readonly store: CacheStore;
  private readonly clock: CacheClock;
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(store: CacheStore = new MemoryCacheStore(), clock: CacheClock = systemClock) {
    this.store = store;
    this.clock = clock;
  }

  /**
   * Read an entry. `staleMs` keeps expired-but-recent entries readable so a
   * caller can serve them labelled stale while refreshing; without it, expired
   * means a miss.
   */
  async get<T>(key: string, ttlMs: number, staleMs = 0): Promise<CachedValue<T> | null> {
    const entry = await this.store.read(key);
    if (!entry) return null;
    const ageMs = this.clock.now() - entry.storedAt;
    if (ageMs < 0) return null;
    if (ageMs <= ttlMs) return { value: entry.value as T, entry, ageMs, fresh: true };
    if (staleMs > 0 && ageMs <= staleMs) return { value: entry.value as T, entry, ageMs, fresh: false };
    return null;
  }

  async set(key: string, value: unknown, opts: SetOptions): Promise<boolean> {
    if (isEmptyResult(value) && !opts.allowNegative) return false;
    await this.store.write({
      key,
      value,
      storedAt: this.clock.now(),
      ttlMs: opts.ttlMs,
      negative: isEmptyResult(value),
    });
    return true;
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(key);
  }

  /**
   * Collapse concurrent calls with the same key. The loader runs once; every
   * waiter gets the same promise. A rejected load is not remembered, so a
   * failure never poisons later calls.
   */
  async singleFlight<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const pending = (async () => loader())().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending as Promise<unknown>);
    return pending;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }
}
