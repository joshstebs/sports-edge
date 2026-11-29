# SportsEdge hosting: three architectures compared

**Date:** 29 November 2026
**Scope:** decision support only. Nothing here is deployed, migrated or paid
for. `master` is unchanged by this document; the migration prototype lives on
`agent/cloudflare-migration-spike-2026-11-28` (PR #66, still isolated).

The task is a trade-off, not a migration: keep the Express API that already
works, avoid a rewrite nobody asked for, and avoid a new monthly bill. The three
options are judged against that.

## A. Full Cloudflare Workers migration

Port the SPA **and** the Express API to Workers, as EdgeBoard did with vinext.

| Dimension | Assessment |
| --- | --- |
| **Performance** | Best of the three: static assets from the edge, no cold start for the SPA, API at the edge. SSE is proven in the spike. But the free plan allows **10 ms CPU per request**, and chat/research fan-out will exceed it → Workers Paid. |
| **Security** | No OS to patch and secrets held as Worker bindings. The risk is the port itself: 22 `/api` mounts and 13 route modules rewritten by hand is a large new attack surface, and the ledger currently trusts the filesystem. |
| **Maintenance** | One platform, one deploy path, no server. But the ported code must be maintained *and* the old Express app kept alive during the transition. |
| **Resource consumption** | Workers requests + CPU; D1 rows for the ledger/predictions; KV for cache (1k writes/day on free is the tight one); cron **3 of the account's 5 triggers**, shared with `joshbox-studio`. |
| **Migration effort** | **3–6 weeks.** The spike shows the static layer is a day; the API layer is the work: routing, body parsing, rate limiting (→ Durable Objects), Stripe webhooks, `node:fs` in `ledger.ts` and `predictionStore.ts` (→ D1/R2), plus CPU measurement on chat. |
| **Monthly cost** | $0 only if the CPU budget holds; realistically **$5 Workers Paid** + $0 within D1/KV free tiers. The plan change is not authorised. |

What is already proven on real workerd (PR #66, 5 tests): SPA + fallback, same
origin API, incremental SSE, cron + durable KV, `nodejs_compat`, and — the
assumed blocker — **`scrypt` works**, so existing password hashes stay valid.

## B. Cloudflare frontend, Express backend on Oracle Free Tier

Keep the API exactly as it is; put the SPA on Cloudflare and run the existing
Express process on the Always Free ARM instance, reachable through Cloudflare
(same origin via a Worker route or Tunnel).

| Dimension | Assessment |
| --- | --- |
| **Performance** | SPA at the edge; API adds one hop from the edge to the Oracle region. SSE works through Cloudflare but is bounded by Cloudflare's proxy timeouts and the VM's capacity — one instance, not a fleet. |
| **Security** | VM patching becomes your job (OS, Node, TLS). A Cloudflare Tunnel removes inbound ports and gives you WAF/rate limiting at the edge for free. Secrets move from Vercel env to the VM's systemd environment — a real operational responsibility, not a code change. |
| **Maintenance** | Two platforms: Cloudflare config + a Linux box (updates, logs, restarts, backups, disk). Modest but permanent. |
| **Resource consumption** | Oracle Always Free ARM: up to 4 OCPU / 24 GB, 200 GB block storage, 10 TB egress/month. SportsEdge is tiny next to that; the quota service adds ~400 DO requests/day. Oracle's documented policy can reclaim **idle** Always Free compute, so the box needs monitoring. |
| **Migration effort** | **2–5 days.** No rewrite: deploy the existing build, systemd unit, Tunnel/route, secrets, health check, DNS. The only code change is same-origin wiring (proxy or CORS) if the SPA and API are on different hostnames. |
| **Monthly cost** | **$0** incremental (Oracle Always Free + Cloudflare Free). No paid plan, no new vendor. |

This is the option that preserves Express completely while removing the Vercel
dependency. It is also the one that turns hosting into an ops job.

## C. Current hosting, Cloudflare only for the durable quota service

Keep the app where it is. Add the quota Worker as the only Cloudflare resource.

| Dimension | Assessment |
| --- | --- |
| **Performance** | Unchanged. The quota reservation is one extra round trip (~10–40 ms inside Cloudflare) on **provider-data calls only**, not on page loads or chat. |
| **Security** | Smallest change, so the smallest new surface: one Worker, authenticated with HMAC, no provider credentials, no inbound data store. The staging URL is public on `workers.dev`; production should use a private route or Cloudflare Access. |
| **Maintenance** | One small service with a 14-test suite, a runbook and a 30-second rollback. No OS, no server, no database to administer. |
| **Resource consumption** | ~400 DO requests and ~400 rows written per day at 200 provider calls; ~0.4% of the free allowances. 21.75 KiB bundle. |
| **Migration effort** | **Done.** The service is implemented and tested; only the deployment (blocked on credentials) remains. Zero application rewrite. |
| **Monthly cost** | **$0.** Existing host cost unchanged (Vercel Hobby $0 / Pro $20 per user if that is the current plan); Cloudflare Free. |

The catch: it does not fix hosting. The repo currently reports Vercel
`Account is blocked` on `master` — pre-existing, unrelated to this work. If that
blocks deploys, C cannot stand alone and the answer is **B**, not A.

## Side-by-side

| | A. Full Workers | B. CF + Oracle Express | C. Quota only |
| --- | --- | --- | --- |
| Express preserved | No (rewrite) | **Yes** | **Yes** |
| Rewrite effort | 3–6 weeks | 0 | 0 |
| Hosting work | 0 | 2–5 days | 0 (already built) |
| New monthly cost | $0–5 | $0 | $0 |
| Ops burden | lowest | highest (VM) | lowest |
| Cold starts | none | one VM, always on | n/a |
| Filesystem routes | blocked → D1/R2 | work unchanged | work unchanged |
| Cron | 3 of 5 account-wide | unchanged | none |
| Rollback | redeploy Worker | DNS/Tunnel switch | `wrangler rollback` |
| Risk of breaking working code | **highest** | low | **lowest** |

## Recommendation

1. **Adopt C now.** It is the only option that closes a real money bug (the
   per-instance counter) with no rewrite and no bill. It is built and tested;
   deployment is one token away.
2. **Keep B as the hosting fallback.** If the Vercel block persists, or a
   long-running/filesystem-dependent route becomes important, B preserves the
   Express app exactly and costs $0. Budget 2–5 days and accept the VM upkeep.
3. **Do not start A** without an explicit decision on the $5 Workers Paid plan
   and a multi-week port. PR #66 remains a prototype and a source of measured
   facts (SSE, scrypt, cron, assets) — nothing more.

Triggers that would change this: sustained provider-data volume where the
quota hop matters (none today); a requirement for edge latency or global
distribution (A); or the current host becoming unavailable or commercially
unusable (B).

No paid plan is proposed, and none is needed for the recommended path.
