# Quota service — consumer requirements (SportsEdge, High Five, HMbet, EdgeBoard)

**Status:** requirements only. **No application was modified.** This is what each
app has to do before it can rely on the account-level budget, written so the
change is small and reviewable in its own repository.

The service is one Worker per environment with one Durable Object per **provider
account**. A consumer is anything that spends an Odds API account's credits.
SportsEdge is the reference implementation
(`server/src/lib/dataEngine/quotaHttp.ts`); the others follow the same contract.

## 1. The contract (everything a consumer needs)

```
POST /accounts/{accountId}/reserve
GET  /accounts/{accountId}/usage
```

| Header | Value |
| --- | --- |
| `x-quota-timestamp` | unix seconds; rejected outside ±60 s |
| `x-quota-signature` | hex HMAC-SHA256 of `timestamp \n METHOD \n path \n requestId \n body` |
| `x-quota-request-id` | 32 hex characters; required on `reserve` |

```jsonc
// request
{ "requests": 1, "limits": { "dailyRequests": 200, "dailyCredits": 200, "creditsPerRequest": 1 } }

// allowed
{ "allowed": true,  "usage": { "day": "2026-11-29", "requests": 1, "credits": 1 },
  "remainingCredits": 199, "remainingRequests": 199 }

// refused (still HTTP 200 — a decision, not a transport error)
{ "allowed": false, "code": "quota_exhausted", "message": "daily request budget exhausted (200/200)",
  "usage": { "day": "2026-11-29", "requests": 200, "credits": 200 } }

// retried request id — the original decision, no second charge
{ "allowed": true, "replayed": true, "usage": { ... } }

// storage failed or the persisted state is unusable — ALWAYS a refusal
{ "allowed": false, "degraded": true, "code": "guard_blocked", "message": "..." }
```

`limits` in the request is a **request to be stricter**, never a budget. The
budget is the Worker's `QUOTA_ACCOUNT_LIMITS`; `dailyRequests`/`dailyCredits` are
`min(authoritative, requested)` and `creditsPerRequest` is
`max(authoritative, requested)`, so a call cannot make itself free.

## 2. Ten rules a consumer must follow

1. **The secret is server-side only.** Never in a browser bundle, a mobile app,
   a public env var or a log line. On Cloudflare it is a Worker secret; on Node
   it is an environment file with 0600 permissions.
2. **One account id per provider key**, taken from configuration — never from a
   request parameter, a user, or a league. `the-odds-api` is the single account
   that owns the key; every league and every app uses that id.
3. **Generate a request id once per provider call**, before the first attempt,
   and keep it for every retry of that call. A new id on retry is a new charge —
   that is the bug this service exists to prevent.
4. **Retry at most once**, with the same id, and only on a transport error, a 5xx,
   or a non-JSON body. Do not retry a 4xx: it will fail identically.
5. **Treat `allowed: false` as "do not call the provider".** Both
   `quota_exhausted` and the degraded `guard_blocked` mean no spend. Do not retry
   around a refusal.
6. **Treat 503 `limits_not_configured` as a configuration failure**, not as
   permission to spend. It means the Worker has no authoritative entry for this
   account id; the fix is configuration, in a reviewed change.
7. **A 401 means the signature is wrong**: check the timestamp drift, the exact
   path (no query string), and that the body string signed is byte-identical to
   the body sent.
8. **Never fall back to an in-process counter** in a multi-instance environment.
   A per-process budget looks enforced and is not. SportsEdge's
   `resolveQuotaStore` resolves to a *refusing* store instead; each consumer needs
   the same rule.
9. **Reserve before the call, not after.** The reservation is what prevents the
   overspend; a post-hoc usage write is telemetry.
10. **Keep the response's `replayed` flag in your logs.** It is the evidence that
    a retry did not double-charge, and it is the first thing to look at when a
    provider bill looks wrong.

## 3. Per application

### SportsEdge — reference implementation, done

Already wired: `QUOTA_STORE=durable`, `QUOTA_WORKER_URL`, `QUOTA_SHARED_SECRET`,
`SPORTSEDGE_SHARED_ENV=true`. `HttpQuotaStub` signs and sends the request id;
`DurableObjectQuotaStore` retries once with the same id and validates the
response with the same parser used for persisted state. Nothing else is needed
from this repository except the staging verification in
[`quota-staging-acceptance.md`](./quota-staging-acceptance.md).

### High Five — Next.js 16 + vinext on Cloudflare

- Runs on the edge runtime: use **WebCrypto** (`crypto.subtle.importKey` +
  `sign`), which is what the Worker itself uses — `node:crypto` is not required
  and should not be depended on.
- The secret is a Worker secret / environment binding, never `NEXT_PUBLIC_*`.
- The three pure files (`quotaSignature.ts`, the validation part of
  `quotaStore.ts`) can be copied as-is; the HTTP stub needs the WebCrypto HMAC
  (≈ 30 lines).
- One id: High Five must use the same `the-odds-api` account id as SportsEdge if
  it uses the same key. That is the point — one key, one budget.
- Gate: no provider call until a reservation is allowed; a refused read surfaces
  as "data unavailable", never as a fabricated quote.

### HMbet — Vite + TanStack Start, Node server functions

- Node runtime, so the SportsEdge client files can be copied almost verbatim
  (`HttpQuotaStub` already uses `node:crypto`).
- The secret belongs in the server function environment, not in `VITE_*`.
- Same account id and same rules; HMbet's edgeboard module is where the
  reservation belongs, immediately before the provider fetch.
- Independent budget only if it holds a **different** Odds API key; if it shares
  the key, it must share the account id or the ceiling is doubled.

### EdgeBoard — proposal only, owner decides

Not read, not changed. The offer is the same as the analytics toolkit: if
EdgeBoard ever makes a provider call, it needs rules 1–10 and an account id from
configuration. No schema or API change on Edison's side, and no quota share until
he asks for one.

## 4. Conformance checklist (apply per application, per PR)

- [ ] Secret only in the server-side environment; not in any client bundle
      (`grep -r "QUOTA_SHARED_SECRET" dist/` returns nothing).
- [ ] Account id is a constant/configuration value, not a request parameter.
- [ ] Request id generated once per provider call, persisted across retries.
- [ ] At most one retry, same id, only on transport/5xx.
- [ ] `allowed: false` blocks the provider call — proven by a test with a stubbed
      refusal.
- [ ] `degraded: true` blocks the provider call — proven by a test with an
      unreachable store.
- [ ] 503 `limits_not_configured` is treated as a configuration error, not a
      spend permission.
- [ ] No in-process quota fallback when more than one instance can run.
- [ ] `replayed` is logged.
- [ ] The app's own tests cover: allowed, refused, duplicate-id replay, outage.

## 5. What the account owner provides per application

| Value | Where it comes from | Notes |
| --- | --- | --- |
| `QUOTA_WORKER_URL` | the deploy output | staging URL first |
| `QUOTA_SHARED_SECRET` | generated by the owner (`openssl rand -hex 32`) | per environment; never shared between staging and production |
| account id | configuration | `the-odds-api` for the shared key |
| limits | **the Worker**, not the app | the app's own limits are only a narrowing request |
