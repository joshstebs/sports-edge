# Backtesting protocol

Rules for any accuracy or ROI claim made by these apps, and the code that
enforces them. The engine is `server/src/lib/analytics/backtest.ts`; the tests that
prove each guard are in `server/test/analytics.backtest.test.ts`.

## 1. Definitions that must not be blurred

| Term | Meaning |
| --- | --- |
| `asOf` | The timestamp at which the app could first have known this prediction |
| `eventDate` | Scheduled start of the event |
| **statistical candidate** | A model output with no evidence that a price was available |
| **priced candidate** | A candidate plus a price, a source and a price timestamp |

A priced candidate is the only thing that may produce ROI. A statistical candidate
may produce Brier, log loss and calibration. Mixing them is how a backtest ends up
claiming profit from odds that never existed.

## 2. The four failure modes and their guards

### Look-ahead leakage

Guards:

- Training history is filtered by **both** `eventDate < window.testStart` **and**
  `asOf < window.testStart` (`runBacktest`).
- A row whose `asOf >= eventDate` is counted in `skipped.leaked` and never scored.
- `leakageViolations(rows)` lists every row whose prediction timestamp follows its
  event; the report surfaces it under `integrity.leakage`.
- `predict(row, history, window)` receives the window, so a caller can assert the
  boundary itself (the test suite does exactly this).

### Survivorship bias

Guards:

- Unsettled rows are counted (`skipped.unsettled`), not dropped.
- `integrity.coverage` = settled / total rows.
- `integrity.pricedCoverage` = provenance-backed priced / settled rows.
- Caveats are emitted whenever coverage is partial.

A backtest that only includes events that still exist in a current API response is
a survivorship-biased backtest. Persist the schedule as-of the run.

### Cherry-picking

Guards:

- Every generated window appears in `report.windows`, including empty ones.
- `selectionBias` reports the count of windows, how many produced scores, and the
  best/worst window index with the Brier spread between them.
- The aggregate is accumulated from the same scored rows the windows report, so a
  window cannot be "left out" of the total.

Reject any claim that quotes the best window without the spread.

### Fabricated or assumed odds

Guards:

- `classifyCandidate` requires price **and** source **and** timestamp for `priced`.
- A bare price is downgraded to statistical with an explicit reason.
- `priceProvenanceViolations` lists every offending row; the report exposes it.
- When no row has provenance, ROI is `NaN` and a caveat says so.

Never reconstruct historical odds from memory, from a current price, or from
"what the line probably was". If the price was not captured at the time, the row
is a statistical candidate forever.

## 3. Minimum reporting standard

A claim of accuracy or edge is only publishable with all of:

1. `n` (scored rows) and `pricedScored` (rows with real prices).
2. Number of walk-forward windows and one test block length; no in-sample scoring.
3. `integrity.coverage` and `integrity.pricedCoverage`.
4. Brier and log loss, plus calibration slope with its standard error.
5. Brier skill score against the market's no-vig probability (priced rows only).
6. CLV with `n >= 300` and its 95% interval, or an explicit "insufficient sample".
7. `selectionBias.brierSpread`, so the reader can see the window-to-window noise.
8. Any `integrity` violations, unfiltered.

A report missing (1)–(8) is a marketing number, not a measurement.

## 4. Running one

```ts
const windows = walkForwardWindows({
  startDate: '2026-04-01',
  endDate: '2026-09-30',
  trainDays: 30,
  testDays: 7,
});

const report = runBacktest({
  rows,                               // persisted, as-of snapshots
  windows,
  predict: (row, history, window) => model(row, history),  // history is pre-window only
});

if (report.integrity.leakage.length || report.integrity.priceProvenance.length) {
  throw new Error('Fix data integrity before quoting any number.');
}
```

## 5. Choosing a test block

- **Too short** (1 day): the windows are dominated by slate variance and the spread
  is meaningless.
- **Too long** (a season): the model is evaluated once and drift is invisible.
- **Practical default**: 7-day test blocks with a 30-day training block for
  in-season props; 1-game weeks for NFL, where each week is a natural block.

The engine makes no choice for you; it only refuses to hide the consequences.

## 6. How this relates to existing code

`server/src/lib/walkForward.ts` already separates model versions and refuses
settlements dated before the recommendation. It is a reporting layer over the
ledger and remains valid. `lib/analytics/backtest.ts` covers the cases that layer
does not: generated windows, coverage accounting, priced-vs-statistical
separation and provenance enforcement. They are complementary; neither should be
removed until the dashboard consumes both.

## 7. Honest failure is a result

An engine that produces "no scored rows because no historical price had a source"
is working correctly. The correct publication in that case is a statistical-only
report with no ROI, not a reconstructed-odds backtest. The same applies to a
market with 40 settled props: report the interval, not a hit-rate headline.
