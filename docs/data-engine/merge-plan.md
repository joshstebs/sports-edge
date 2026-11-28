# Merge order and rollback plan — PR #62 + PR #63

Applies to:

| PR | Branch | Head | Base |
| --- | --- | --- | --- |
| #62 (Fo) | `fo/odds-pipeline-reliability` | `7da4852` | `master` `4158966` |
| #63 (this) | `agent/sports-data-engine-2026-11-28` | see PR | `master` `4158966` |

Integration branch: `integration/engine-odds-2026-11-28` (`master` + #62 + #63,
two `--no-ff` merge commits, **zero conflicts**).

## 1. Compatibility against the latest master

- Both PRs are based on `master` `4158966`, which already contains #60 (analytics
  toolkit, no-picks diagnostics) and #61 (Command Code: negative-edge closure,
  research candidates, data-feed diagnostics). #62 additionally merged `master`
  into itself at `ec129ba`, so neither branch is behind.
- **No file overlap.** #62 touches `server/src/providers/{oddsApi,espn,oddsAggregator,sportsGameOdds}.ts`
  and four test files. #63 touches `server/src/lib/dataEngine/**`,
  `server/src/routes/dataEngine.ts` and `docs/data-engine/**`. The intersection of
  the two change sets is empty, so merge order does not change the conflict risk.
- **Behavioural coupling is deliberate, not accidental.** #62 stops caching an
  empty board in the legacy aggregator (a transient outage no longer sticks for a
  whole TTL). The engine never cached empties, and now additionally *pauses* a
  query after repeated empties (see §4). Both changes point the same way: an empty
  answer costs a request and must not be remembered as truth.
- **No double-handling of provider auth.** #62 reworks the 401 path in
  `providers/oddsApi.ts`. The engine's reference adapter has its own HTTP layer
  (`ProviderHttp`) and does not import `providers/oddsApi.ts`, so the two cannot
  disagree about the same response.
- Combined verification on the integration branch: `tsc` server 0 errors, `tsc`
  frontend 0 errors, `build:server` exit 0, `build` exit 0, server suite **405
  pass / 0 fail** (frontend 35 pass), engine suite **84 pass / 0 fail**.

## 2. Recommended merge order

**#62 first, then #63.**

Why:

1. #62 repairs the path users depend on *today* (legacy provider chain feeding the
   picks pipeline). #63 adds a parallel, opt-in path that nothing consumes until a
   flag is on. Merging the repair first means a later failure in the combined
   suite is attributable to the newest change, not to an unreviewed interaction.
2. #62 is smaller and self-contained (8 files, no new endpoints, no new
   configuration); it can be verified against existing production behaviour.
3. #63 introduces an account-wide quota ceiling. Landing it second means the
   account budget is configured against a provider layer that already reports
   failures honestly (#62's inconclusive-vs-not-found and real-availability
   semantics), so quota exhaustion is distinguishable from provider confusion.

If the order has to be inverted, it is still safe — there is no shared file and no
shared runtime state — but you lose the attribution benefit above.

### Verification after each merge

After #62:

```
npm test            # expect the pre-#63 count + 17
npm run build
curl -s $ORIGIN/api/health
```

Then confirm one real slate in staging renders odds (manual look, no extra spend
beyond the request the page already makes).

After #63:

```
curl -s $ORIGIN/api/data/schema     # 1.2.0, quota.scope=account
curl -s $ORIGIN/api/data/health     # providers, circuit, quota.leases
curl -s -o /dev/null -w '%{http_code}' $ORIGIN/api/data/shadow?league=nba   # 404 with the flag off
```

Only then, in a preview environment, set `DATA_ENGINE_SHADOW=true` and check that
one shadow read returns an envelope and that `quota.leases` moves.

## 3. Rollback plan

Both PRs are merged with `--no-ff`, so each has exactly one merge commit and can be
undone independently.

| Situation | Action | Effect |
| --- | --- | --- |
| #63 regresses anything | `git revert -m 1 <merge sha of #63>` | `/api/data/*` disappears (404). No consumer, no schema change, no migration. |
| #62 regresses the picks pipeline | `git revert -m 1 <merge sha of #62>` | Legacy providers return to pre-PR behaviour; its four test files go with it. |
| Spend incident traced to the engine | Unset `DATA_ENGINE_SHADOW` (or deploy with it false) | Shadow endpoint 404s; **zero** provider calls from the engine. No revert needed. |
| Spend incident traced to legacy chain | `git revert` #62 **and** lower `THE_ODDS_API_ACCOUNT_LIMITS` (code default) or set the account budget to the remaining credits | The engine refuses before spending; the legacy chain is restored. |
| Quota store unreachable | Do **not** bypass the guard | The guard fails closed by design; restore the store. A bypassed guard is how the account gets drained. |
| Empty-response pauses too aggressive | Raise `emptyResponseThreshold` / lower `emptyResponseCooldownMs` in engine options | More probes, still bounded. |
| Cache serving wrong league | Delete the namespaced key (`<providerId>::<key>`) or flush the store | Keys are per provider, so cross-league contamination is not possible. |

Rollback contains **no data component**: neither PR adds a migration, a table or a
persisted schema. Reverting is code-only.

After any rollback: `npm test`, `npm run build`, `curl $ORIGIN/api/health`, and — if
#63 was reverted — confirm `/api/data/health` returns 404 rather than a stale route.

## 4. What is still not production-ready

1. **Durable quota store is not provisioned.** `DurableObjectQuotaStore` is
   implemented and tested against a stub that applies the same pure
   `applyReservation` function, but no Durable Object is bound. Until one is, the
   account budget is enforced **per process**: on Vercel, each warm function
   instance has its own `MemoryQuotaStore`, so N instances can each spend the
   daily ceiling. This is the one gap that blocks consumption of the engine by a
   second app. Options, in order of preference: (a) Durable Object binding
   (atomic, no extra vendor); (b) Upstash Redis with a Lua compare-and-set;
   (c) keep the engine shadow-only until (a) or (b) exists.
2. **No live provider request has been made** by either layer in this review.
   Adapter mapping, freshness, integrity and quota are proven against fixtures
   only. #62's fixes were reproduced by its author against the live endpoint
   shape; that evidence is in #62, not here.
3. **Shadow endpoint is exercised with mocked providers over real HTTP**, not
   against the live account. First live call should be one league, once, in a
   preview.

## 5. Approval readiness

- #62: **ready to approve** on its own terms — green CI, mergeable, no overlap,
  combined suite green with #63.
- #63: **ready to approve as an opt-in layer**; not ready to be *consumed* by
  another app until the durable quota store exists (item 1).
