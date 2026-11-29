# Quota service — smallest deployment and credential checklist

**Goal:** the account budget is enforced by the durable service, at $0, with the
fewest moving parts. **Not executed** — no Cloudflare credential exists in this
environment. Everything below is copy-pasteable once a token is supplied.

> Staging comes first: deploy `quota/wrangler.staging.jsonc` and run the 18-check
> acceptance suite before this production checklist. See
> [`quota-staging-acceptance.md`](./quota-staging-acceptance.md) and
> [`../platform/quota-deployment-access.md`](../platform/quota-deployment-access.md)
> for the scoped-token arrangement.

## 0. What the deployment consists of

| Resource | Count | Cost |
| --- | --- | --- |
| Worker `sportsedge-quota` | 1 | $0 (free plan) |
| Durable Object namespace (`QuotaAccount`, SQLite) | 1 | $0 (free plan) |
| Worker secret | 1 (`QUOTA_SHARED_SECRET`) | $0 |
| Worker var | 1 (`QUOTA_ACCOUNT_LIMITS`) | $0 |
| App environment variables | 4 | existing host, no new service |
| Paid plans, databases, buckets, cron jobs | **0** | — |

## 1. Credentials needed (one of two forms)

**Preferred — an API token** (`CLOUDFLARE_API_TOKEN`), account-scoped:

- Workers Scripts: **Edit**
- Account Settings: **Read**
- Zone/DNS/KV/D1/R2: **not needed**

**Alternative — browser OAuth:** `npx wrangler login` once on a machine with a
browser. Not possible in this environment.

Also needed: the **account id** (`CLOUDFLARE_ACCOUNT_ID`) and a 32+ character
shared secret. Generate it locally, never in chat or git:

```sh
openssl rand -hex 32
```

## 2. Pre-flight (do not skip — conditions of approval)

```sh
cd workers
npx wrangler whoami
# Dashboard, same session:
#   Workers plan ................ Free
#   Durable Object namespaces ... note the count (free allows 100 classes)
#   Cron Triggers ............... note the count (free allows 5/account)
#   Workers requests today ...... note it (free: 100k/day)
#   DO requests/rows today ...... note them (free: 100k/day each)
```

If the plan is not Free, or any limit is already near its ceiling, **stop** and
report; this deployment is approved only at $0 with no plan change.

## 3. Deploy (4 commands)

```sh
cd workers
npm ci
npx wrangler deploy --config quota/wrangler.jsonc          # creates the DO namespace
npx wrangler secret put QUOTA_SHARED_SECRET --config quota/wrangler.jsonc
```

Then set the authoritative limits (the budget lives on the Worker, not in the
request). Mirror `THE_ODDS_API_ACCOUNT_LIMITS` in
`server/src/lib/dataEngine/index.ts`:

```sh
npx wrangler deploy --config quota/wrangler.jsonc \
  --var 'QUOTA_ACCOUNT_LIMITS:{"the-odds-api":{"dailyRequests":200,"dailyCredits":200,"creditsPerRequest":1,"reserveCredits":50}}'
```

(Or put the same JSON in the dashboard's variable editor. It is not secret; it
must not contain keys.)

**Staging only** for now: `workers_dev: true` in `quota/wrangler.jsonc` exposes
`https://sportsedge-quota.<subdomain>.workers.dev`. Before any production use,
set `workers_dev: false`, attach a private route or Cloudflare Access, and keep
the shared secret out of every client bundle.

## 4. Wire the app (preview environment first)

| Variable | Value |
| --- | --- |
| `QUOTA_STORE` | `durable` |
| `QUOTA_WORKER_URL` | `https://sportsedge-quota.<subdomain>.workers.dev` |
| `QUOTA_SHARED_SECRET` | the same secret (app env + Worker secret) |
| `SPORTSEDGE_SHARED_ENV` | `true` (marks the environment as shared) |

Leave `DATA_ENGINE_SHADOW` disabled. Do **not** enable real provider traffic as
part of this deployment; the quota service is proven against mocked traffic.

## 5. Verify (5 checks, ~2 minutes)

```sh
BASE=https://sportsedge-quota.<subdomain>.workers.dev

curl -s $BASE/health
# {"status":"ok","service":"sportsedge-quota"}

curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/accounts/the-odds-api/reserve -d '{}'
# 401 (missing signature) — authentication is on

curl -s $BASE/accounts/the-odds-api/usage -o /dev/null -w '%{http_code}\n'
# 401 — no unauthenticated reads

# From the app host, with the client in place:
#   GET /api/data-engine  → storeKind: "atomic", storeReadable: true
#   one mocked provider read → usage.requests increments by exactly 1
```

Then, in the app logs: a duplicate reservation (same request id) must show
`replayed: true` and leave `usage.requests` unchanged. `npx wrangler tail
--config quota/wrangler.jsonc` shows the same decision line at the edge.

## 6. Rollback (30 seconds)

```sh
npx wrangler rollback --config quota/wrangler.jsonc
# or, to stop enforcing durably:
#   unset QUOTA_STORE on the app → provider reads are refused (fail closed),
#   never served by an in-process counter
```

The Durable Object's storage survives a rollback. To take the service offline,
delete the Worker; the app then refuses provider reads until reconfigured.

## 7. What this does not include

- No production provider traffic, no `DATA_ENGINE_SHADOW`, no billing change.
- No EdgeBoard / HMbet / High Five / JoshBox resource is created, read or edited.
- No cron trigger, no KV, D1 or R2 binding: the service needs none.
