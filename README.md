# SportsEdge — AI Betting Analyst

A sports analytics chat platform where an AI betting analyst answers matchup, prop, and Same Game Parlay (SGP) questions with **real live data** — never fabricated numbers.

## Stack
- **Backend** (`server/`, port 3100): Express + TypeScript. Authenticated LLM chat with function-calling tools that pull live data on demand.
- **Frontend** (repository root, port 5180): React 19 + Vite + Tailwind v4. ChatGPT-style chat with markdown, tool-provenance chips, structured SGP leg cards, AI grades, EV chips, and a persistent Parlay Slip with combined odds.
- **Voice**: browser-native microphone dictation fills the composer, completed analyst replies include a read-aloud/stop control, and **Call SportsEdge** runs a continuous hands-free conversation that automatically listens, sends the transcript through the same grounded chat route, reads the validated answer aloud, and returns to listening. Unsupported browsers fall back to text without breaking chat; audio is not uploaded to the SportsEdge server.

## Grounded agent runtime
- Tool calls emitted in the same model turn execute **in parallel**, cutting avoidable latency when a request needs stats, odds, lineup, weather, news and availability together.
- Every tool result is enriched server-side with `_evidence`: source labels extracted from the real provider payload, fetch timestamp, measured latency and a `verified-live` / `available-unlabeled` / `unavailable` quality flag.
- Tool failures stay isolated and fail closed. One unavailable provider does not discard successful sibling evidence and never becomes a fabricated value.
- Tool results are appended back into LLM history in their original model-call order, preserving deterministic tool-call semantics while the underlying network work runs concurrently.
- The existing availability gate, positive-edge model gate, prediction ledger and evaluation loop remain authoritative and unchanged.

## Data sources (all real, all labeled)
| Source | What it provides | Key |
|---|---|---|
| statsapi.mlb.com | Player search, season stats, game logs, schedule, lineups | none |
| baseballsavant.mlb.com | xwOBA / xBA / xSLG, barrel%, hard-hit% (2026 CSVs) | none |
| site.web.api.espn.com | MLB/NFL/NBA/NHL rosters, injury reports, gamelogs where available, team efficiency, news, **DraftKings odds** (via summary payload) | none |
| api.open-meteo.com | Game-time weather + 30-park venue table | none |
| api.the-odds-api.com | Multi-book odds (FanDuel, Bet365, BetMGM...) | `ODDS_API_KEY` (optional) |
| api.prop-line.com (PropLine) | Real player-prop lines and prices for NFL/NBA/MLB/NHL; consensus primary line plus alternates | `PROPLINE_API_KEY` (optional) |
| LLM (OpenCode Zen) | DeepSeek V4.1 Flash, high reasoning; tool-calling agent | `OPENCODE_ZEN_API_KEY` (`OPENCODE_ZEN_MODEL` override) |

## Predictive engine
The deterministic `player_prop_model` supports MLB, NFL, NBA, and NHL player markets. It requires the exact sportsbook side and line, runs the live availability gate first, and derives probability from 5–20 official recent game records:

- Beta(2,2) shrinkage for non-push lines; Dirichlet smoothing keeps over/under/push separate on integer lines
- Missing fields or insufficient history return `available:false`—never a fabricated probability
- A bet recommendation requires a non-D grade plus verified odds with positive modeled edge
- Model probability, version, sample size, and source overwrite any LLM-authored values before a leg can reach the slip or prediction history
- Settled outcomes recalibrate each sport/market/model cohort only after at least 20 verified picks

## Pick ledger & self-learning loop
- **Availability safety gate**: every player prop is checked server-side against the current active roster and ESPN injury report before it can reach the slip or prediction log. Injured, inactive, questionable, unknown, or unverifiable players fail closed. MLB also requires a confirmed batting order or probable pitcher for the resolved game.
- **Pick ledger**: the slip is independent of chat state and persists per signed-in user. `POST /api/ledger` saves all newly added legs idempotently (`idempotencyKey` prevents retry duplicates); `POST /api/ledger/:id/result` marks won/lost/push; `GET /api/ledger` returns ROI + win rate computed from **real odds** (flat 1-unit stakes). Official prediction results also auto-settle matching pending slip legs.
- **Self-learning predictions**: every trusted server-generated pick appends a structured `[PREDICTION_LOG]` block. The daily Vercel Cron (`GET /api/evaluate`, protected by `CRON_SECRET`) grades a bounded batch against final official MLB box scores and official ESPN NFL/NBA/NHL game logs, retries provider/not-final failures, excludes unsupported or ambiguous legs, and rebuilds calibration from the full settled history. Only samples of at least 20 verified picks can produce confidence-adjustment rules.
- **Persistence**: local development uses atomic files under `server/data`. Vercel requires `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`; stateful writes fail closed with HTTP 503 when durable storage is absent, rather than falsely succeeding in ephemeral `/tmp`.

## Why a request can return no picks

A zero-pick answer is a decision, not a failure, and it is now always explained.
`slate_candidate_screener` counts every player-market it considers and attributes
it to exactly one gate: `noGameHistory`, `insufficientSample`,
`insufficientCurrentSample`, `lineOutsideProjection`, `modelUnavailable`,
`injuryExcluded`, `injuryExcludedAtRanking`, `belowConfidence`, `duplicatePlayer`
or `liveLineRejected`. The `slate.funnel` object reports those counts, whether
they reconcile with the considered total, and the dominant gate. When nothing
survives, `slate.diagnosis` names that gate in one sentence and states whether a
price provider was unavailable, and the chat shortfall repeats the same reasons.

That means a short answer like "no picks" should now always arrive with the gate
that removed the candidates — for example a slate that is genuinely too early in
the season (`insufficientSample`), a provider outage
(`priceProviderAvailable: false`), or model lines that sit too far from a
player's own projection to be honestly bookable (`lineOutsideProjection`).
Nothing is padded to reach a requested count.

### Verified picks vs research candidates

Every supported league — MLB, NFL, NBA and NHL — has two distinct outputs.

**Verified picks** need a current sportsbook line *and* price with a timestamp,
a non-D model grade and positive modeled edge. They carry the price, implied
probability, edge, provenance and an optional quarter-Kelly stake (capped at 2%
of bankroll), and they are the only rows that enter the slip, the prediction log
and the performance ledger.

**Research candidates** are shown when that price does not exist. They use
official game logs, recent form, projection and sample size, and they are
labelled `Research Pick — Odds Unavailable`. They never show odds, implied
probability, EV or a Kelly stake, because none of those can be known without a
price, and nothing is estimated to fill the gap. They are excluded from slips,
the prediction log and the verified ledger. MLB rows built before the official
batting order posts are additionally marked `PRE-LINEUP / PROVISIONAL`.

Moneyline, spread and total markets never produce research candidates: a team
market without a price is an opinion, not a statistical row.

### Analytics toolkit

`server/src/lib/analytics/` holds the shared statistical modules: calibration
(Platt, isotonic, Brier, calibration slope), confidence intervals, sample-size
shrinkage, robust outlier handling, opponent adjustment, parlay-correlation
bounds, de-vig/consensus/CLV, prediction-ledger reporting and a walk-forward
backtester with leakage, survivorship, cherry-pick and fabricated-odds guards.
They are dependency-free and import nothing from SportsEdge, so other apps can
copy the folder.

Read next: [integration](docs/analytics/README.md),
[model comparison](docs/analytics/model-comparison.md),
[licensing review](docs/analytics/licensing-review.md),
[backtesting protocol](docs/analytics/backtesting-protocol.md),
[per-app plan](docs/analytics/integration-plan.md).

## Model fallback chain

SportsEdge tries configured providers in order: Groq → Gemini → OpenRouter → Command Code → OpenCode Zen. Set the variables in Vercel's server environment for the target deployment or in `server/.env` for local development.

| Provider | Key variable | Model variable |
| --- | --- | --- |
| OpenRouter | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` (defaults to `openai/gpt-oss-120b`) |
| Command Code | `COMMAND_CODE_API_KEY` | `COMMAND_CODE_MODEL` (required) |

Select a model available to the provider account that supports streaming Chat Completions and function calling. Command Code also accepts `COMMANDCODE_API_KEY` or `CMD_API_KEY` and the model alias `COMMANDCODE_MODEL`. Redeploy after changing Vercel environment variables. `/api/health` checks configuration. A provider request verifies authentication and model access, and an authenticated chat request against a live slate verifies the full picks path.


## Authentication

SportsEdge uses signed, HttpOnly, Secure, SameSite=Strict session cookies. Passwords are stored as scrypt hashes, never plaintext. Admin and tester histories are isolated by user ID.

Generate the initial accounts locally; the two passwords print once to the terminal:

```bash
npm run auth:generate --prefix server -- --admin josh-admin --tester sportsedge-test > .env.auth
```

Copy the generated `AUTH_USERS_JSON` and `AUTH_SESSION_SECRET` values into the local environment and the Vercel project environment. In the Vercel dashboard, paste the raw value after `=` and omit the dotenv-only outer single quotes. Set `APP_ORIGIN` to the exact deployed HTTPS origin (for example, `https://sports-edge-kohl.vercel.app`). `.env.auth` is ignored by Git. Rotate either password by re-running the generator and replacing both environment values.

For an admin-only password reset when the original sensitive `AUTH_USERS_JSON` cannot be read back, set `AUTH_ADMIN_PASSWORD_HASH` to a newly generated scrypt record and redeploy. This replaces the password hash only for the existing account named `admin` with role `admin`; all user ids, roles, tester credentials, and the session secret are preserved. Include every official login address in the comma-separated `APP_ORIGIN` list. Removing the override restores the original admin password hash.

## Setup
```bash
# 1. Install the frontend and backend dependencies
npm ci
npm ci --prefix server

# 2. Configure auth, durable storage and an LLM key
cp server/.env.example server/.env
# Edit server/.env. For local development, paste the generated .env.auth values.
# Vercel additionally requires APP_ORIGIN, Upstash REST credentials and CRON_SECRET.

# 3. Run (root convenience script)
npm run dev        # backend :3100 + frontend :5180 (Vite proxies /api)

# 4. Verify before publishing
npm run build
npm run build:server
npm test
```

The same install, build, and test sequence runs automatically in GitHub Actions for every pull request into `master` and every push to `master`.

## Chat API
`POST /api/chat` `{messages:[{role,content}], sport?: "mlb"|"nfl"|"nba"|"nhl"}` → SSE stream of `meta`, `tool`, `delta`, `sgp`, `log`, `done`, `error` events. Auth is required. When the user asks for a parlay, the model emits a ` ```sgp ``` ` JSON block that the backend validates, availability-checks, and parses into structured leg cards.

## Roadmap
- Walk-forward backtest harness for the predictive engine (per-fold ROI/Yield, consensus-odds baseline)
- Expand supported market coverage as stable league-specific box-score fields become available
- Kelly sizing + bankroll tracker
- Optional Mastra adapter after the current runtime has a stable evidence contract; framework migration is intentionally separate from the merge-safe agent/data-quality work

*For entertainment only. Sports betting involves risk. Fractional unit sizing is encouraged.*
