# Quota service — deployment access arrangement

**Decision:** the durable quota service is deployed by the account owners, with a
short-lived, scoped credential that never enters an agent chat, a ticket, a
commit, a screenshot or a log. The agent's job is to produce something an owner
can run and read; it is not to hold a key.

This document is the agreement to send to the Cloudflare account owner and to
OracleStebs. It names exactly what each person does and what the agent never
needs.

## 1. Roles

| Role | Who | Owns | Does |
| --- | --- | --- | --- |
| Cloudflare account owner | *(to confirm — named by the account owner)* | Cloudflare account, Workers plan, Durable Object namespaces, cron quota shared with `joshbox-studio` | Creates the scoped token, runs the pre-flight, runs the four deploy commands, sets the secret |
| Oracle infrastructure owner | OracleStebs | Oracle Cloud tenancy, network, block volumes, ApexVoice and the existing sports apps | Confirms spare capacity, provisions the fallback layout if approved, owns the snapshot/backup policy |
| SportsEdge application owner | Josh | SportsEdge repo, PRs, app environment variables | Approves the PR, sets the four app variables, holds the shared secret |
| Agent (Freebuff) | — | Nothing in Cloudflare or Oracle | Writes and tests the code, prepares the runbook, reads back only the numbers owners choose to report |

## 2. What the agent never receives

Not the token. Not the account id. Not the shared secret. Not a screenshot of the
dashboard containing any of them. If any of these reaches a chat transcript, a
commit or a PR body, treat it as disclosed: rotate it (see §6) before continuing.

The agent needs only four things back, and they are not secrets:

1. the result of `wrangler whoami` (account name and token permissions),
2. the pre-flight numbers: plan, DO namespace count, cron trigger count, today's
   Worker and Durable Object request counts,
3. the staging Worker URL,
4. the acceptance output (`18/18 checks passed` or the failures).

## 3. The one credential, created by the owner

Create it in **My Profile → API Tokens → Create Token → Custom token**. Scope it
to the single account and 7 days:

| Setting | Value |
| --- | --- |
| Name | `sportsedge-quota-staging-deploy` |
| Permissions | **Account → Workers Scripts → Edit** |
| Permissions | **Account → Account Settings → Read** |
| Account resources | Include → the SportsEdge account only |
| Zone resources | **None** — this service has no DNS record and no route |
| Client IP filtering | Optional; use it if the owner deploys from one address |
| TTL | 7 days (the staging window), then re-issue |

`Workers Scripts: Edit` covers the Worker, its Durable Object namespace and its
secrets. `Account Settings: Read` is what lets `wrangler whoami` and the plan
check work. **Workers KV, D1, R2 and DNS permissions are not needed and must not
be granted**; the service binds none of them.

Do not use a Global API Key: it cannot be scoped, cannot expire, and would put
the whole account behind one string.

## 4. How the credential reaches the deploy without touching this chat

The owner runs everything. Three acceptable transports, in order of preference:

1. **Owner terminal, typed or pasted locally** (default for the staging window):

   ```sh
   read -rsp 'Cloudflare API token: ' CLOUDFLARE_API_TOKEN; echo
   export CLOUDFLARE_API_TOKEN
   export CLOUDFLARE_ACCOUNT_ID=<account id>
   ```

   `read -s` keeps it out of shell history; `export` scopes it to that shell.

2. **A secret manager**, if the owner already has one:

   ```sh
   op run --env-file=./.cf-quota.env -- npx wrangler deploy --config quota/wrangler.staging.jsonc
   ```

   The `.env` file lives outside the repository and is never committed.

3. **GitHub Actions with a protected Environment**, once CI owns deploys:
   token in `Settings → Environments → quota-staging → Secrets`, a required
   reviewer on the environment, and the workflow only on `workflow_dispatch`.
   No long-lived token in repository secrets.

Never: a token in chat "just for this run", a token in a PR description, a token
in a shell command that is then pasted into a summary, or a token in a
`.env.example`.

## 5. Pre-flight the owner runs (item 2 of the readiness list)

```sh
cd sports-edge/workers
npx wrangler whoami                  # account + the two permissions above
npx wrangler deployments list --config quota/wrangler.jsonc   # empty or expected
```

Then, in the dashboard for the same account:

| Check | Where | Record |
| --- | --- | --- |
| Plan | Workers & Pages → Plans | must read **Free** |
| Durable Object namespaces | Workers & Pages → Durable Objects | count (free tier allows 100 classes) |
| Cron triggers | Workers & Pages → the account's cron quota | count (free tier allows 5 per account, shared with `joshbox-studio`) |
| Workers requests today | Workers & Pages → Metrics | number (free tier: 100k/day) |
| Durable Object requests / rows today | Durable Objects → Metrics | numbers (free tier: 100k requests/day, 100k rows written/day, 5 GB) |

Those published limits are as recorded on **2026-11-28**; re-read the dashboard
rather than trusting this table if the plan page disagrees.

**Stop condition.** If the plan is not Free, if Durable Objects are unavailable,
if cron usage is at 5/5 (this service adds none, but a neighbour might), or if
any daily counter is already near its ceiling, do not deploy. Report the numbers;
the service can wait, and a plan change needs separate approval.

Expected footprint of this deployment — the whole reason it is approved:

| Resource | Count | Cost |
| --- | --- | --- |
| Worker | 1 now (staging); 2 once production is approved | $0 |
| Durable Object class / namespace | 1 class; 1 namespace per Worker | $0 |
| Cron triggers · KV · D1 · R2 · routes | 0 | $0 |
| Requests per acceptance run | ~40 | $0 |
| Requests per normal SportsEdge day | < 1,000 (200 provider calls ceiling) | $0 |

## 6. Rotation and revocation

- **Rotate** the token at the end of the staging window and before any production
  deploy: create the new one, deploy, delete the old one.
- **Revoke immediately** if it appears anywhere it should not. Revocation is
  instant and the deployed Worker keeps running; only the ability to deploy is
  lost.
- **Rotate the shared secret** with
  `wrangler secret put QUOTA_SHARED_SECRET --config quota/wrangler.staging.jsonc`
  and update the app's environment in the same change window. A secret rotation
  without the app update is an outage by design: the app fails closed, it does
  not fall back to an in-process counter.
- Cloudflare's **audit log** (Manage Account → Audit Log) records token creation,
  deployment and secret changes. Paste the relevant lines into the evidence table
  in `docs/data-engine/quota-staging-acceptance.md`; they are the record that the
  deployment was scoped and attributable.

## 7. If access cannot be arranged

The service stays unverified, and **PR #65 stays unmerged** — that is the stated
condition, not a delay to work around. Two things continue in parallel without
any credential:

- the local evidence already in the PR (real workerd runtime, 18-check acceptance
  suite, end-to-end lost-response test), and
- the Oracle Express fallback in `docs/platform/oracle-express-fallback.md`,
  which is the answer if Cloudflare access is not available at all.

What must not happen: deploying with a broad token "to save a step", sharing one
token between the Cloudflare owner and OracleStebs, or letting the agent hold the
credential to make the handover shorter.
