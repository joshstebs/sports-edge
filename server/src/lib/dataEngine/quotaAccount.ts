/**
 * Account-level quota.
 *
 * The budget belongs to the *account*, not to a league and not to an
 * application. One Odds API key is one 500-credit bucket shared by every league
 * this repo reads and by every app that reads it. Per-league guards were a real
 * over-spend: four leagues at `dailyRequests: 200` each permit 800 requests
 * against a shared account, so each league stays inside its own ceiling while
 * the account runs dry, and the last app to ask is told "quota exhausted" with
 * no idea why.
 *
 * This module makes the account the unit:
 *
 *   - `QuotaAccountRegistry.resolve()` returns **one** `QuotaGuard` per
 *     `accountId`, so every league and every app in the process contends for the
 *     same counter and the same lock;
 *   - requests are tagged with a lease (`nba`, `edgeboard`, ...) purely for
 *     attribution — the budget itself is shared, never divided;
 *   - asking for the same account with different limits throws instead of
 *     silently creating a second budget, because a second budget is the bug;
 *   - two different stores for one account also throw, because two stores cannot
 *     enforce one limit.
 *
 * Cross-process and cross-isolate atomicity still comes from the store: the
 * registry only guarantees a single guard per process. Pair it with
 * `DurableObjectQuotaStore` (see `quotaStore.ts`) for a fleet.
 */

import { QuotaGuard, type GuardClock } from './rateLimit.js';
import {
  QuotaConfigurationError,
  validateQuotaLimits,
  type QuotaLimits,
  type QuotaStore,
  type QuotaUsage,
  type ReservationResult,
} from './quotaStore.js';

export interface QuotaAccountOptions {
  /** Stable account identity, e.g. `the-odds-api` or `the-odds-api:production`. */
  accountId: string;
  limits: QuotaLimits;
  /** Atomic/durable backend; the in-process default is dev-only. */
  store?: QuotaStore;
  clock?: GuardClock;
}

export interface QuotaAccount {
  readonly accountId: string;
  /** The single guard every league and app must share. */
  readonly guard: QuotaGuard;
  /** Leases that have drawn on this budget, with their request counts. */
  snapshot(): Promise<AccountQuotaSnapshot>;
}

export interface AccountQuotaSnapshot {
  accountId: string;
  usage: QuotaUsage;
  limits: QuotaLimits;
  storeKind: QuotaStore['kind'];
  storeReadable: boolean;
  /** Attribution only: these sums against one budget, they are not sub-limits. */
  leases: Record<string, number>;
}

const sameLimits = (a: QuotaLimits, b: QuotaLimits): boolean =>
  a.dailyRequests === b.dailyRequests &&
  a.dailyCredits === b.dailyCredits &&
  a.creditsPerRequest === b.creditsPerRequest &&
  (a.reserveCredits ?? 0) === (b.reserveCredits ?? 0);

interface RegisteredAccount {
  account: QuotaAccount;
  store: QuotaStore | undefined;
}

export class QuotaAccountRegistry {
  private readonly accounts = new Map<string, RegisteredAccount>();

  /**
   * Get or create the one guard for `accountId`.
   *
   * Idempotent for identical configuration, and loud for conflicting
   * configuration — the alternative is two guards quietly spending one account.
   */
  resolve(opts: QuotaAccountOptions): QuotaAccount {
    if (typeof opts.accountId !== 'string' || opts.accountId.trim() === '') {
      throw new QuotaConfigurationError('accountId', 'must be a non-empty string');
    }
    validateQuotaLimits(opts.limits);

    const existing = this.accounts.get(opts.accountId);
    if (existing) {
      if (!sameLimits(existing.account.guard.limits, opts.limits)) {
        throw new QuotaConfigurationError(
          'limits',
          `account "${opts.accountId}" is already registered with different limits ` +
            `(${JSON.stringify(existing.account.guard.limits)} vs ${JSON.stringify(opts.limits)}); ` +
            'one account has one budget — register the account once and share it',
        );
      }
      if (opts.store !== undefined && existing.store !== undefined && opts.store !== existing.store) {
        throw new QuotaConfigurationError(
          'store',
          `account "${opts.accountId}" is already registered with a different quota store; ` +
            'two stores cannot enforce one budget',
        );
      }
      return existing.account;
    }

    const guard = new QuotaGuard({
      providerId: opts.accountId,
      accountId: opts.accountId,
      limits: opts.limits,
      ...(opts.store ? { store: opts.store } : {}),
      ...(opts.clock ? { clock: opts.clock } : {}),
    });
    const account: QuotaAccount = {
      accountId: opts.accountId,
      guard,
      snapshot: async (): Promise<AccountQuotaSnapshot> => {
        const snap = await guard.snapshot();
        return {
          accountId: opts.accountId,
          usage: snap.usage,
          limits: snap.limits,
          storeKind: snap.storeKind,
          storeReadable: snap.storeReadable,
          leases: snap.leases,
        };
      },
    };
    this.accounts.set(opts.accountId, { account, store: opts.store });
    return account;
  }

  /** Account ids currently registered in this process. */
  ids(): string[] {
    return [...this.accounts.keys()];
  }

  /** Drop every registration. Tests only: it does not touch the stores. */
  clear(): void {
    this.accounts.clear();
  }
}

/**
 * The process-wide registry. Every engine in this process resolves against it,
 * which is what makes "two leagues, one budget" true even when the engines were
 * constructed independently.
 */
export const defaultQuotaAccounts = new QuotaAccountRegistry();

export function resolveQuotaAccount(opts: QuotaAccountOptions): QuotaAccount {
  return defaultQuotaAccounts.resolve(opts);
}

/** Convenience: reserve against an account budget under a lease label. */
export async function reserveAccountQuota(
  account: QuotaAccount,
  requests: number,
  lease: string,
): Promise<ReservationResult> {
  return account.guard.reserve(requests, lease);
}
