# Quota service — deployment readiness report

**Date:** 29 November 2026 · **Branch:** `agent/quota-durable-store-2026-11-28` ·
**PR:** #65 (unmerged) · **Architecture:** C approved, B as hosting fallback

**One line:** the quota service is code-complete, hardened and verified against
the real runtime locally; the only thing standing between it and an independent
verification is a scoped Cloudflare credential that the account owner holds, not
the agent.

---

## 1. Decisions in force

| Decision | State |
| --- | --- |
| Architecture C — existing hosting + Cloudflare Durable Objects for quota only | **Approved** |
| Architecture B — Oracle Express fallback | **Prepared, not provisioned** (runbook + unit + scripts) |
| PR #65 merged | **No** — remains unmerged until the durable service is deployed and independently verified |
| PR #66 migration prototype | **Draft**, rebased, untouched; not part of this work |
| PR #64 | Closed, documentation preserved in #65 |
| Full Workers rewrite | **Not started, not planned** |
| Paid plan / paid provider calls / production deploy | **None** |
| `DATA_ENGINE_SHADOW` | **Disabled** — the literal string `true` is the only way to enable it, and no env file in this repository sets it |

## 2. Status of the ten requested items

| # | Item | Status | Evidence / remaining action |
| --- | --- | --- | --- |
| 1 | Secure, scoped deployment access without credentials in chats | **Agreed, awaiting owner** | [`quota-deployment-access.md`](./quota-deployment-access.md): 7-day token, `Workers Scripts:Edit` + `Account Settings:Read`, no DNS/KV/D1/R2, owner-run transport, rotation and revocation |
| 2 | Cloudflare allowances, usage, DO availability, zero-cost footprint | **Pre-flight scripted, not run** | The owner runs §5 of the access document and pastes back five numbers; stop condition is explicit |
| 3 | Isolated staging + synthetic-account acceptance | **Built and passing locally** | `quota/wrangler.staging.jsonc` (separate Worker, own namespace, synthetic accounts only, seed restricted by prefix); 18/18 checks |
| 4 | End-to-end idempotency, including a lost response | **Proven** | Real proxy drops the response *after* the object commits → retry with the same id → `replayed: true`, counter at 1. Also proven through the app's own client in `dataEngine.quotaE2e.e2e.ts` |
| 5 | Authoritative identity and limits across instances | **Proven** | Two independent stores, greedy limits, exactly the configured 3 calls fit; both read the same counter |
| 6 | Fail closed; shadow disabled | **Preserved and tested** | Corrupt state → `degraded:true` refusal, `usage` 500; dead store → refusal; 503 when limits are unconfigured; `DATA_ENGINE_SHADOW` unset everywhere |
| 7 | Oracle fallback: storage, limits, backups, auth, networking, rollback, capacity | **Prepared, not measured** | [`oracle-express-fallback.md`](./oracle-express-fallback.md) + `ops/oracle/*` (systemd unit with hard caps, WAL-safe backup, guarded restore, read-only capacity check) |
| 8 | PR #66 stays draft; no rewrite, no paid plan | **Held** | #66 is a draft; nothing in this change touches it |
| 9 | Integration requirements for EdgeBoard, High Five, HMbet | **Written, no app modified** | [`quota-consumer-requirements.md`](../data-engine/quota-consumer-requirements.md) — contract, ten rules, per-app notes, conformance checklist |
| 10 | One readiness report + exact owner actions | **This document** | §5 |

## 3. What was verified, and how

Run on 29 Nov 2026 against `quota/wrangler.staging.jsonc` under
`wrangler dev --local` — the same workerd the edge runs, a real SQLite-backed
Durable Object, no Cloudflare account and no provider credit.

| Suite | Result |
| --- | --- |
| Staging acceptance, 18 checks (`workers/scripts/quota-acceptance.mjs`) | **18/18 passed, ACCEPTED** |
| End-to-end client, 4 tests (`server/test/dataEngine.quotaE2e.e2e.ts`) | **4/4 passed** |
| Worker integration, 14 tests (`workers/test/quota.test.mjs`) | **14/14 passed** |
| Client unit, 16 tests (`server/test/dataEngine.quotaStore.test.ts`) | **16/16 passed** |
| Repository suite (`npm test`) | **421/421 passed** |
| Typechecks (server, frontend, workers) and builds | passed |

### 3.1 Two defects found while building this, both fixed

1. **`DurableObjectQuotaStore.read()` leaked a raw transport error.** A network
   failure surfaced as `TypeError: fetch failed` instead of `QuotaStoreError`, so
   a caller could not distinguish "the store is unreachable" from "the code is
   broken" — on the one path that must fail closed. It now wraps the failure and
   marks it retryable.
2. **The acceptance suite charged an account while claiming to test a missing
   request id.** The check generated an id itself, so the Worker correctly
   accepted the request; the check, not the service, was wrong. It now signs an
   empty id and omits the header, which is the case the Worker must refuse — and
   the suite passes 401→400 ordering as a result.

Neither defect existed in the shipped Worker behaviour; both were in the client
and the test harness, which is exactly where the review's "test the real thing"
requirement pointed.

### 3.2 Properties proven, and by which check

- **A lost response is not a second charge.** The proxy forwards the reservation,
  waits for the Worker's answer so the commit is certain, then kills the client
  socket. The retry carries the same id and returns `replayed: true`; usage stays
  at 1. Separately, the app's own `DurableObjectQuotaStore` retries once after a
  simulated post-commit failure and reports the same thing.
- **Two instances, one budget.** Two stores with no shared memory, both asking
  for 1,000 credits, get exactly the three calls the Worker allows; both read 3.
- **Caller limits are not the budget.** `min(authoritative, requested)` for caps,
  `max(...)` for cost: a 1,000-credit request fits 3 calls, and a
  `creditsPerRequest: 0` request is still charged 1.
- **Corruption refuses.** Negative, non-numeric, non-finite, future-dated and
  day-less persisted state all produce a `guard_blocked` refusal with
  `degraded: true`, `GET usage` returns 500 `unusable_state`, and a repaired
  state resumes at the repaired count — never at zero.
- **Rollover is the server's clock.** A yesterday-full account is usable today
  and today's counter starts at 1; the caller cannot choose the day.
- **Staging cannot touch the real budget.** `the-odds-api` is not in the staging
  limits (503), and the seed route refuses non-`synthetic-` accounts (403).

## 4. What is *not* verified

Stated plainly so nobody reads this report as more than it is:

| Not done | Why | What would close it |
| --- | --- | --- |
| Deployed staging acceptance | No Cloudflare credential exists here, by design | Owner runs §5 of the access doc, then `scripts/quota-acceptance.mjs` |
| Cloudflare pre-flight numbers | Same | Same |
| Cron-trigger behaviour at the edge | The service has **no cron trigger**; nothing to verify | n/a — confirmed absent in both configs |
| Live provider calls | Constraint: no paid provider requests | Mocked/fixture traffic only, as approved |
| Oracle capacity | No access to the instance | `ops/oracle/capacity-check.sh`, run by OracleStebs |
| EdgeBoard / High Five / HMbet | Out of scope by instruction; no repository modified | Their own PRs against the requirements document |
| `wrangler tail` evidence | Needs a deployed Worker | Owner pastes one `replayed: true` line into the acceptance table |

## 5. Exact owner actions

### 5.1 Cloudflare account owner — 15 minutes

1. Create the token exactly as specified in
   [`quota-deployment-access.md`](./quota-deployment-access.md) §3
   (`sportsedge-quota-staging-deploy`, Workers Scripts:Edit + Account
   Settings:Read, no zone, 7-day TTL).
2. In a terminal on your own machine — not in this chat — export it with
   `read -rsp` and set `CLOUDFLARE_ACCOUNT_ID`.
3. Run the pre-flight in §5 of the same document. Record: plan, DO namespace
   count, cron count, Workers requests today, DO requests/rows today.
   **Stop if the plan is not Free or any counter is near its ceiling.**
4. Deploy staging:

   ```sh
   cd sports-edge/workers
   npx wrangler deploy --config quota/wrangler.staging.jsonc
   npx wrangler secret put QUOTA_SHARED_SECRET --config quota/wrangler.staging.jsonc
   ```

5. Run the acceptance suite (§3 of
   [`quota-staging-acceptance.md`](../data-engine/quota-staging-acceptance.md))
   and paste the last two lines plus the staging URL into the evidence table.
6. Revoke the token when the window closes; keep the audit-log lines.

### 5.2 OracleStebs — 10 minutes, read-only

1. Run `ops/oracle/capacity-check.sh` on the target instance and paste the output.
   It changes nothing.
2. Confirm the persistent volume path that `/srv` would live on, and that
   ApexVoice's and the sports apps' headroom is unchanged by a 1 GB / 1.5 CPU /
   256-task reservation.
3. Say yes or no on capacity. **No resize, new volume or new instance** without
   Josh's approval — that is a new charge.
4. If yes: nothing is installed yet. The fallback stays a runbook until
   architecture B is actually chosen.

### 5.3 Josh (SportsEdge owner)

1. Forward §5.1 and §5.2 to the two owners (draft messages in §6).
2. When staging acceptance is green, decide on merging #65 — the stated condition
   is met at that point.
3. Only then set production app variables: `QUOTA_STORE=durable`,
   `QUOTA_WORKER_URL`, `QUOTA_SHARED_SECRET`, `SPORTSEDGE_SHARED_ENV=true`. Leave
   `DATA_ENGINE_SHADOW` unset.
4. Approve or decline the Oracle fallback on the capacity numbers.

## 6. Coordination messages (copy as-is)

**To the Cloudflare account owner**

> Hi — SportsEdge needs a small, zero-cost Cloudflare Worker deployed: one Worker
> plus one SQLite-backed Durable Object that enforces our Odds API account's daily
> ceiling. No cron, no KV/D1/R2, no DNS, no plan change, ~40 requests per test run.
> Could you create a 7-day API token scoped to Workers Scripts:Edit and Account
> Settings:Read for this account (nothing else), run a 5-line pre-flight to confirm
> the account is on Free with headroom, and either run the four deploy commands
> yourself or hand the token to me out-of-band? Please don't paste it into chat or
> a ticket. The full runbook, including the exact token settings and the stop
> conditions, is in `docs/platform/quota-deployment-access.md` on PR #65. The
> service is already verified locally against the real runtime; staging is the
> last step before we can merge.

**To OracleStebs**

> Hi — following the architecture decision (Cloudflare for quota only, Oracle
> Express as the fallback), I need a read-only capacity check on the instance that
> would host SportsEdge if we fall back: `ops/oracle/capacity-check.sh` in PR #65.
> It changes nothing — CPU, memory, disk, load, listening ports, running services.
> The proposal reserves 1 GB RAM, 1.5 CPU and 256 tasks in a separate unit, user
> and directory, with no changes to ApexVoice or the existing sports apps. If the
> numbers don't leave that headroom, say so and we stop — a resize is a cost
> decision, not something I'd absorb. Backup, restore, auth, networking and
> rollback are written up in `docs/platform/oracle-express-fallback.md`.

## 7. Risks and stop conditions

| Risk | Mitigation |
| --- | --- |
| A broad token is created "to save a step" | The token's permission list is exact; anything wider is refused in review |
| The staging secret leaks | Staging uses a different secret from production; rotating it is one command plus one app env change |
| Someone adds `the-odds-api` to the staging limits | The seed route is prefix-restricted, and the acceptance run fails loudly on that account |
| The app is pointed at a deleted staging Worker | It fails closed (`degraded: true`), it does not fall back to an in-process counter |
| Oracle instance has no headroom | `capacity-check.sh` exits 1 and the fallback stops; no resize without approval |
| Someone merges #65 before staging is verified | The condition is in the PR body and in this report; the branch is otherwise ready to merge in one click once the table in §5.2 of the acceptance doc is filled |

## 8. Rollback (any environment, in order of preference)

1. **Stop enforcing durably:** unset `QUOTA_STORE` → resolving store refuses →
   provider reads fail closed, the rest of the API keeps serving.
2. **Roll the Worker back:** `wrangler rollback --config quota/wrangler.jsonc`.
   Durable Object storage survives.
3. **Delete staging:** `wrangler delete --config quota/wrangler.staging.jsonc`.
   Production is a different Worker.
4. **Oracle:** symlink swap to the previous release, or restore the last verified
   dump with `ops/oracle/sportsedge-restore.sh … --confirm`.

## 9. References

- [`docs/data-engine/quota-durable-store.md`](../data-engine/quota-durable-store.md) — interface, authority model, corruption, failure matrix
- [`docs/data-engine/quota-staging-acceptance.md`](../data-engine/quota-staging-acceptance.md) — isolation, 18 checks, evidence table
- [`docs/data-engine/quota-consumer-requirements.md`](../data-engine/quota-consumer-requirements.md) — what each app must implement
- [`docs/data-engine/quota-deployment-checklist.md`](../data-engine/quota-deployment-checklist.md) — the production checklist
- [`docs/platform/quota-deployment-access.md`](./quota-deployment-access.md) — scoped access, pre-flight, rotation
- [`docs/platform/oracle-express-fallback.md`](./oracle-express-fallback.md) — architecture B runbook
- [`docs/platform/hosting-architecture-options.md`](./hosting-architecture-options.md) — the A/B/C comparison
- `ops/oracle/` — unit file, backup, restore, capacity check
