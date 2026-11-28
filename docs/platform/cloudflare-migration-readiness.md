# SportsEdge → Cloudflare: migration readiness

**Date:** 28 November 2026
**Branch:** `agent/cloudflare-migration-spike-2026-11-28` (isolated; `master` untouched)
**Scope:** feasibility and evidence only. No production deployment, no provider
traffic, no change to EdgeBoard, HMbet, High Five or any JoshBox resource.

## 1. Why vinext does not transfer directly

EdgeBoard's migration is a **Next.js → vinext** port: `vinext` plus
`@vinext/cloudflare` and the Cloudflare Vite plugin build the Next app for
Workers (`edgeboard/package.json` → `deploy:vinext`, `vite.config.ts` with
`vinext()` and `cloudflare()`).

SportsEdge is not a Next.js app. It is a **Vite + React SPA** (`vite build` →
`dist/`) plus an **Express 5 API** (`server/src/app.ts`, 22 `/api` mounts across
13 route modules). There is no Next runtime for vinext to replace.

So the migration decomposes into two very different jobs:

| Layer | Difficulty | What it needs |
| --- | --- | --- |
| SPA (`dist/`, 27 files, 864 KB) | **Trivial** | Workers static assets + SPA fallback |
| API (Express, 22 mounts) | **The work** | a fetch-handler rewrite; Express cannot run on Workers |

The spike proves the first layer and the platform primitives the second layer
depends on. It does not pretend the API port is done.

## 2. What was verified on real workerd

`cd workers && npm run build && node --test test/migration.test.mjs` — 5 tests,
all passing, against the actual built SPA:

| Capability | Result |
| --- | --- |
| SPA served from `dist/` with `not_found_handling: single-page-application` | pass — `/` and `/performance` both return `index.html`, `/favicon.svg` served |
| API on the same origin | pass — `/api/health` 200 JSON, unknown `/api/*` 404 (does **not** fall through to the SPA) |
| **Server-sent events** | pass — `/api/stream` returns `text/event-stream`; the reader receives `open`, `token`, `done` incrementally |
| **Cron Trigger + durable state** | pass — scheduled body writes KV; a later request reads it back |
| `nodejs_compat` | pass — `process` and `Buffer` exist |
| **`node:crypto` scrypt** | **works** — `scryptSync('probe','salt',32)` returned a key |

The scrypt result is the important one. Every password hash in this app is
`scrypt$…` (`server/src/auth/password.ts`, `auth/config.ts`), and scrypt is not
in the small set of Node crypto APIs that Workers historically omitted. It works
here, so **existing password records remain valid** — no forced reset, no KDF
migration. This was the single largest assumed blocker and it is now measured,
not assumed.

## 3. Compatibility inventory

### Works as-is (HTTP-shaped already)

- **Upstash Redis REST** (`UPSTASH_REDIS_REST_URL/TOKEN`) — already a `fetch`
  client, not a TCP client. No change.
- **LLM providers** — plain `fetch` to Zen/Groq/Gemini/OpenRouter; streaming read
  through `ReadableStream` in `chatClient.ts`.
- **Odds/sports providers** — `fetch` to The Odds API, SportsGameOdds, SharpAPI,
  StatsHawk, API-Sports.
- **`zod`** — pure JS, runs on Workers.
- **The data engine** (`server/src/lib/dataEngine/**`) — no Node built-ins except
  `node:crypto` HMAC in the quota client, which workerd supports.

### Needs a port, with a known shape

| Item | Current | Workers equivalent | Effort |
| --- | --- | --- | --- |
| Express routing (22 mounts, 13 modules) | `app.use`, `req/res` | one `fetch` handler, or Hono for the router ergonomics | **Large** — mechanical but wide |
| SSE chat | `res.write('event: …')` on an Express response | `ReadableStream` in a `Response` (proven in the spike) | Small per route |
| `express-rate-limit` (4 limiters) | in-memory per instance | Durable Object counters (same pattern as the quota service) | Medium |
| Body parsing `express.json({limit:'12mb'})` + raw body for Stripe | Express middleware | manual `request.text()`; Workers cap bodies at 100 MB, memory is 128 MB — a 12 MB JSON parse is inside the limit | Small |
| Stripe Node SDK | `stripe@22` | REST via `fetch` + WebCrypto HMAC for webhook verification, or the SDK with `createFetchHttpClient` after a spike | Medium; billing is optional today |
| `/api/*` cron jobs (3 schedules in `vercel.json`) | Vercel Cron | Cron Triggers (**5 per account, shared with JoshBox** — needs the account check) | Small config, but a real limit |

### Blocked without a decision

| Item | Why | Options |
| --- | --- | --- |
| `server/src/routes/ledger.ts`, `server/src/lib/predictionStore.ts` | `node:fs/promises` — read/write JSON files in a temp dir. There is no filesystem on Workers. | D1 (relational, SQL) or R2 (blobs); D1 is the better fit for a ledger with per-user rows |
| Request-scoped `process.env` reads | Workers has bindings, not an ambient env; `nodejs_compat` populates `process.env` but bindings are the supported path | inject an env object once; small mechanical change |
| **CPU budget** | Free plan allows **10 ms CPU per request**. LLM orchestration, 12 MB JSON parses and multi-provider fan-out will exceed that on chat and research routes. | Workers **Paid** ($5/mo) gives 5 min CPU. This is a **cost decision, not a technical blocker** — and it is not authorised by this task. |

## 4. Secrets

All of these are already environment variables and map 1:1 to Worker secrets
(free plan: 64 vars per Worker, 5 KB each — `AUTH_USERS_JSON` is the only one
worth measuring before the port):

`THE_ODDS_API_KEY`, `ODDS_API_KEY`, `SPORTSGAMEODDS_API_KEY(_2)`,
`SHARPAPI_API_KEY`, `STATSHAWK_API_KEY`, `API_SPORTS_KEY`,
`OPENCODE_ZEN_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`,
`GEMINI_API_KEY`, `AUTH_USERS_JSON`, `AUTH_ADMIN_PASSWORD_HASH`,
`AUTH_SESSION_SECRET`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
`CRON_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`,
`STRIPE_WEBHOOK_SECRET`, `APP_ORIGIN`, `APP_URL`.

Rules for the port: never in `wrangler.jsonc`, never in a `[vars]` block for
anything secret, one `wrangler secret put` per value, and a separate set per
environment (`--env staging`). The spike reads only *presence*, never values, and
its diagnostics endpoint returns booleans.

## 5. Storage plan

| Data | Today | Recommended |
| --- | --- | --- |
| Predictions / ledger | JSON files locally, Upstash in production | keep Upstash via REST (already works) or move to **D1** if you want SQL and no second vendor |
| Odds cache | in-memory TTL + Upstash | **KV** is a good fit (idempotent, best-effort) — already described that way in `quotaStore.ts` |
| Rate limiting | in-memory + Upstash | **Durable Object** counters, one per (user, scope) |
| Account quota | in-process | **the quota service in this same branch** |
| Screenshots (data URLs, up to 12 MB) | request body only | R2 if they must persist; today they are transient |

## 6. Cost of the migration (no paid upgrade implied)

| Item | Free allowance | SportsEdge's need | Verdict |
| --- | --- | --- | --- |
| Workers requests | 100k/day | low traffic, RSS-style reads | fits |
| Workers CPU | 10 ms/request | chat/research routes exceed this | **needs Paid ($5/mo)** for parity |
| Cron Triggers | 5/account | 3 | fits **if JoshBox uses ≤2** |
| D1 | 5 GB, 5M reads/day | small | fits |
| KV | 100k reads, 1k writes/day | writes are the risk if used for cache | use D1 or Upstash for write-heavy |
| Static assets | free, unlimited | 864 KB | fits |

The $5 Workers Paid plan is the only likely cost, and it is a plan change on an
account that currently has no paid plan — i.e. exactly the kind of decision this
task says not to make unilaterally.

## 7. Recommended phasing

1. **Static SPA on Cloudflare** (assets only, API still on its current host via a
   route rule) — this is a day's work and removes the Vercel dependency for the
   UI. Note that cross-origin API calls would need CORS and cookie/SameSite
   review, so a same-origin Worker proxy is usually less work than it looks.
2. **Read-only API routes** — `/api/health`, `/api/data-engine`, `/api/monitor`,
   `/api/calibration`: no auth mutation, no storage writes. Port these first;
   they are also the ones the quota service already governs.
3. **Durable rate limiting + quota** — the quota service in this branch plus a DO
   limiter, replacing `express-rate-limit` before any write route moves.
4. **Ledger + predictions to D1** — the filesystem is the hard stop; do this
   before porting routes that write.
5. **Chat/SSE and auth** — SSE is proven; auth is proven compatible (scrypt).
   Port last, behind a flag, with the Express origin still serving.
6. **Cut over**, with the Vercel deployment retained as rollback until a full
   slate cycle has passed.

Each phase is independently shippable and reversible; nothing requires a
big-bang cutover.

## 8. Risks

- **CPU limits, not correctness.** The most likely failure mode after a port is a
  request that works locally and is killed at 10 ms in production. Measure the
  chat route's CPU (`wrangler tail` shows it) before believing a free-plan port.
- **Cron triggers are an account-wide budget** shared with JoshBox; three of five
  is tight, and a fourth job would not fit.
- **Two runtimes during the transition.** Any shared cache or ledger touched by
  both Express and Workers must be a network store, not memory.
- **Stripe.** Moving billing to Workers means reimplementing webhook verification
  over raw bytes; the current code deliberately keeps `rawBody` for that reason.
  Billing is off today, so this can wait.

## 9. What this branch does and does not contain

Contains: the spike Worker (`workers/migration/`), its 5 passing runtime tests,
and this report. It reads no provider, spends nothing, and deploys nothing.

Does not contain: a ported API, a cutover plan for DNS, or any change to
`master`, EdgeBoard, HMbet, High Five or JoshBox.
