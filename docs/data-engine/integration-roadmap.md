# Integration roadmap — EdgeBoard, High Five, HMbet

Nothing in this document has been applied to those applications. No file in
EdgeBoard, High Five or HMbet was read, modified or deployed in this phase. This is
the plan they would each follow, and the order is chosen so the riskiest consumer
goes last.

## Order and why

| Order | App | Why here |
| --- | --- | --- |
| 1 | **EdgeBoard** | Pure read consumer: it compares books and screens for edge. No money moves, and a wrong quote produces a wrong screen rather than a wrong bet. Best first customer for the contract. |
| 2 | **HMbet** | Stakes money, but the first integration is *settlement verification* (final scores, settled markets) — read-only and checkable against the book. Order-path integration comes after the read path is boring. |
| 3 | **High Five** | Needs player props, and the reference adapter advertises `playerProps: false`. It cannot integrate meaningfully until a props adapter exists, so building it earlier would mean faking capability. |

All three inherit #62's legacy-path repairs regardless of engine adoption, so #62
should land before any of them starts.

## Shared contract (identical for all three)

1. **Import types, do not re-declare them.** `GameRecord`, `MarketQuote`,
   `DataEnvelope` come from the engine. A local copy of "what a quote is" is how
   the apps drifted apart in the first place.
2. **Gate on `isUsable()`.** It requires all three of: fresh timestamp, `valid`
   status, and `integrity.ok`. Anything that computes EV, Kelly or a stake must
   sit behind that gate; a stale or structurally-broken envelope may be displayed
   as research, never priced.
3. **`unavailable` is a normal answer.** Render the reason code
   (`not_configured`, `quota_exhausted`, `no_data`, `invalid_payload`, ...) instead
   of an empty table that looks like "no games today".
4. **Show `integrity.issues` as exclusions.** A market dropped for a missing price
   should read "market excluded: missing price", not vanish silently.
5. **Never bypass the engine to "just get data".** A direct provider call from an
   app is an unmetered request against the shared account and defeats the point of
   the account-level budget.

## Phase 1 — EdgeBoard (read-only shadow)

- **Change:** one adapter module that calls `engine.read(providerId, { key })` for
  a single league, behind a flag defaulting to off. Compare its slate with the
  current pipeline and log the diff (games, quotes, excluded markets).
- **Acceptance:**
  - zero EV/screen output is produced from a non-usable envelope (assert in code,
    not by convention);
  - the diff report accounts for every dropped market by reason code;
  - `quota.leases` in `/api/data/health` shows EdgeBoard's share, proving the
    account budget is shared rather than duplicated.
- **Blocked by:** durable quota store (see merge-plan §4.1) if EdgeBoard runs as
  its own deployment with its own isolates.

## Phase 2 — HMbet (settlement read path)

- **Change:** settlement verification reads final scores and settled markets from
  the engine, and records the `quoteId` used for each bet so a settlement can be
  traced to the exact observation.
- **Acceptance:**
  - no settlement uses an envelope with `status !== 'valid'` or `integrity.ok === false`;
  - a bet whose quote cannot be re-derived is flagged for manual review, not
    silently settled;
  - audit trail: bet → `quoteId` → `provenance.observedAt`.
- **Not in scope:** order placement, stake sizing or balance changes. Those stay
  on the existing path until the read path has run clean for a full settlement
  cycle.

## Phase 3 — High Five (props)

- **Change:** a player-props adapter (per-event endpoint or SportsGameOdds), plus
  player-side integrity: an outcome must map to a known player on the event, and a
  prop without a line is not usable — the same rule the game markets already
  enforce.
- **Acceptance:**
  - `capabilities.playerProps` becomes true only when the adapter can actually
    serve it;
  - props with an unmappable player are excluded with a named reason;
  - the account budget still holds with props enabled (props are the most
    request-hungry path: one request per event, so the breaker and the account
    ceiling both matter here).
- **Prerequisite:** the props provider's request cost must be modelled in
  `creditsPerRequest`; one request per event is not one credit.

## Sequencing summary

```
#62 → #63 (opt-in) → EdgeBoard shadow → durable quota store → EdgeBoard consume
   → HMbet settlement reads → High Five props adapter → High Five consume
```

The durable quota store sits between "shadow" and "consume" on purpose: shadow
reads are cheap and attributable, while a second *consumer* multiplies spend and
makes per-process accounting wrong.

## What this phase deliberately did not do

- No changes to EdgeBoard, High Five or HMbet.
- No dependency added to any of them.
- No Durable Object or KV provisioned.
- No live provider call, so no credit spent.
- No claim that props work: `playerProps: false` is honest today.
