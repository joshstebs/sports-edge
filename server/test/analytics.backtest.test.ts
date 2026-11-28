import test from 'node:test';
import assert from 'node:assert/strict';
import {
  americanToDecimal,
  americanToImplied,
  clvSummary,
  closingLineValue,
  consensusProbability,
  devig,
  expectedValue,
  impliedToAmerican,
} from '../src/lib/analytics/market.js';
import {
  accuracyReport,
  ledgerIntegrity,
  settlePrediction,
  type TrackedPrediction,
} from '../src/lib/analytics/tracking.js';
import {
  classifyCandidate,
  leakageViolations,
  priceProvenanceViolations,
  runBacktest,
  walkForwardWindows,
  type BacktestRow,
} from '../src/lib/analytics/backtest.js';

const close = (actual: number, expected: number, tolerance: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} expected ${expected} +/- ${tolerance}, got ${actual}`);

test('price conversions round-trip', () => {
  close(americanToImplied(-110) ?? 0, 110 / 210, 1e-12);
  close(americanToImplied(150) ?? 0, 100 / 250, 1e-12);
  assert.equal(americanToImplied(0), null);
  close(americanToDecimal(-110), 1 + 100 / 110, 1e-12);
  close(americanToDecimal(200), 3, 1e-12);
  close(americanToImplied(impliedToAmerican(0.6)) ?? 0, 0.6, 0.01);
});

test('proportional de-vig removes exactly the overround', () => {
  const result = devig([-110, -110]);
  assert.equal(result.sane, true);
  close(result.overround, 2 * (110 / 210), 1e-12);
  close(result.probabilities[0], 0.5, 1e-12);
  close(result.probabilities[1], 0.5, 1e-12);
  close(result.vigPct, 4.7619, 0.001);
});

test('power de-vig moves less probability onto the longshot than proportional', () => {
  const proportional = devig([-200, 170], 'proportional');
  const power = devig([-200, 170], 'power');
  close(power.probabilities.reduce((sum, p) => sum + p, 0), 1, 1e-9);
  close(proportional.probabilities.reduce((sum, p) => sum + p, 0), 1, 1e-9);
  assert.ok(power.probabilities[1] < proportional.probabilities[1]);
  assert.ok(power.probabilities[0] > proportional.probabilities[0]);
});

test('de-vig refuses inconsistent or incomplete markets instead of guessing', () => {
  const single = devig([-110]);
  assert.equal(single.sane, false);
  assert.match(single.reason ?? '', /at least two/);
  const arbitrage = devig([150, 150]);
  assert.equal(arbitrage.sane, false);
  assert.match(arbitrage.reason ?? '', /arbitrage or a data error/);
  assert.deepEqual(arbitrage.probabilities, []);
});

test('consensus takes the median of de-vigged books', () => {
  const result = consensusProbability([
    { book: 'a', odds: [-110, -110] },
    { book: 'b', odds: [-105, -115] },
    { book: 'c', odds: [-115, -105] },
  ]);
  assert.equal(result.available, true);
  assert.equal(result.books, 3);
  close(result.probability, 0.5, 1e-9);
  assert.ok(result.spread >= 0);
  const empty = consensusProbability([{ book: 'a', odds: [-110] }]);
  assert.equal(empty.available, false);
});

test('CLV measures both price and probability improvement', () => {
  const result = closingLineValue({ betAmerican: -105, closeAmerican: -120 });
  assert.equal(result.beatClose, true);
  close(result.clvPercent, ((1 + 100 / 105) / (1 + 100 / 120) - 1) * 100, 1e-9);
  const worse = closingLineValue({ betAmerican: -130, closeAmerican: -110 });
  assert.equal(worse.beatClose, false);
});

test('CLV summary refuses to call an edge on a small sample', () => {
  const small = Array.from({ length: 10 }, () => ({ betAmerican: -105, closeAmerican: -120 }));
  const smallSummary = clvSummary(small);
  assert.equal(smallSummary.verdict, 'insufficient-sample');
  assert.match(smallSummary.explanation, /cannot distinguish skill from noise/);

  const large = Array.from({ length: 300 }, () => ({ betAmerican: -105, closeAmerican: -120 }));
  const largeSummary = clvSummary(large);
  assert.equal(largeSummary.verdict, 'beating-the-close');
  assert.ok(largeSummary.confidenceInterval.low > 0);
});

test('expected value matches the definition', () => {
  close(expectedValue(0.55, 100), 0.1, 1e-9);
  close(expectedValue(0.5, -110), 0.5 * (1 + 100 / 110) - 1, 1e-9);
});

function tracked(overrides: Partial<TrackedPrediction> & Pick<TrackedPrediction, 'id'>): TrackedPrediction {
  return {
    sport: 'mlb',
    market: 'totalBases',
    side: 'over',
    model: 'v1',
    probability: 0.6,
    eventId: 'e1',
    asOf: '2026-11-01T10:00:00Z',
    eventDate: '2026-11-01T23:00:00Z',
    outcome: 'won',
    settledAt: '2026-11-02T03:00:00Z',
    ...overrides,
  };
}

test('accuracy report separates pushes and unsettled rows', () => {
  const records: TrackedPrediction[] = [
    tracked({ id: '1' }),
    tracked({ id: '2' }),
    tracked({ id: '3' }),
    tracked({ id: '4', outcome: 'lost' }),
    tracked({ id: '5', outcome: 'lost' }),
    tracked({ id: '6', outcome: 'push', settledAt: '2026-11-02T03:00:00Z' }),
    tracked({ id: '7', outcome: null, settledAt: null }),
  ];
  const report = accuracyReport(records, { minSample: 3 });
  assert.equal(report.settled, 6);
  assert.equal(report.binary, 5);
  assert.equal(report.pushes, 1);
  assert.equal(report.unsettled, 1);
  assert.ok(report.overall);
  close(report.overall?.hitRate ?? 0, 0.6, 1e-12);
  assert.ok((report.overall?.hitRateInterval.low ?? 0) < 0.6);
  assert.equal(report.bySport.length, 1);
  assert.ok(report.caveats.some((caveat) => caveat.includes('push')));
});

test('ledger integrity catches duplicates, leakage and priced research rows', () => {
  const issues = ledgerIntegrity([
    tracked({ id: 'dup' }),
    tracked({ id: 'dup' }),
    tracked({ id: 'late', asOf: '2026-11-02T00:00:00Z' }),
    tracked({ id: 'research', researchOnly: true, odds: -110 }),
    tracked({ id: 'early', settledAt: '2026-10-01T00:00:00Z' }),
  ]);
  const text = issues.map((issue) => issue.issue).join(' | ');
  assert.match(text, /Duplicate prediction id/);
  assert.match(text, /after the event date/);
  assert.match(text, /Research-only row carries an odds price/);
  assert.match(text, /Settled before the prediction was made/);
  assert.ok(issues.every((issue) => issue.severity === 'error' || issue.severity === 'warning'));
});

test('settlement refuses research rows and impossible timestamps', () => {
  const research = settlePrediction(tracked({ id: 'r', researchOnly: true }), 'won', '2026-11-02T03:00:00Z');
  assert.equal(research.ok, false);
  const backwards = settlePrediction(tracked({ id: 'b' }), 'won', '2026-10-01T00:00:00Z');
  assert.equal(backwards.ok, false);
  const good = settlePrediction(tracked({ id: 'g', outcome: null, settledAt: null }), 'lost', '2026-11-02T03:00:00Z');
  assert.equal(good.ok, true);
  assert.equal(good.record.outcome, 'lost');
});

function row(day: number, overrides: Partial<BacktestRow> = {}): BacktestRow {
  const date = `2026-11-${String(day).padStart(2, '0')}`;
  return {
    id: `r${day}`,
    eventId: `e${day}`,
    sport: 'nba',
    market: 'points',
    asOf: `${date}T08:00:00Z`,
    eventDate: `${date}T23:00:00Z`,
    outcome: (day % 2 === 1 ? 1 : 0) as 0 | 1,
    odds: -110,
    priceSource: 'test-book',
    priceCheckedAt: `${date}T08:00:00Z`,
    modelProbability: 0.6,
    ...overrides,
  };
}

test('walk-forward windows do not overlap and respect the training block', () => {
  const windows = walkForwardWindows({ startDate: '2026-11-01', endDate: '2026-11-11', trainDays: 3, testDays: 2 });
  assert.equal(windows.length, 4);
  assert.equal(windows[0].testStart, '2026-11-04T00:00:00.000Z');
  for (let i = 1; i < windows.length; i++) {
    assert.equal(windows[i].testStart, windows[i - 1].testEnd, 'test windows must be contiguous, never overlapping');
  }
  assert.equal(windows[windows.length - 1].testEnd, '2026-11-11T00:00:00.000Z');
  assert.deepEqual(walkForwardWindows({ startDate: '2026-11-01', endDate: '2026-11-02', trainDays: 3, testDays: 2 }), []);
});

test('candidate classification only calls a row priced with provenance', () => {
  assert.equal(classifyCandidate(row(1)).kind, 'priced');
  const bare = classifyCandidate(row(1, { priceSource: null }));
  assert.equal(bare.kind, 'statistical');
  assert.match(bare.reason, /without source and timestamp/);
  assert.equal(classifyCandidate(row(1, { odds: null })).kind, 'statistical');

  const provenance = priceProvenanceViolations([row(1), row(2, { priceCheckedAt: null })]);
  assert.equal(provenance.length, 1);
  assert.match(provenance[0], /no timestamp/);

  const leaked = leakageViolations([row(1, { asOf: '2026-11-02T08:00:00Z' })]);
  assert.equal(leaked.length, 1);
  assert.match(leaked[0], /after the event date/);
});

test('backtest scores every window, reports bias and never fabricates odds', () => {
  const rows: BacktestRow[] = [];
  for (let day = 1; day <= 10; day++) rows.push(row(day));
  // One row with a bare price: it must be excluded from priced metrics.
  rows.push(row(9, { id: 'bare', odds: -105, priceSource: null, priceCheckedAt: null }));
  // One row that leaks: counted as an integrity failure, never scored.
  rows.push(row(7, { id: 'leaky', asOf: '2026-11-08T08:00:00Z' }));

  const windows = walkForwardWindows({ startDate: '2026-11-01', endDate: '2026-11-11', trainDays: 3, testDays: 2 });
  const report = runBacktest({
    rows,
    windows,
    predict: (candidate) => candidate.modelProbability ?? null,
  });

  assert.equal(report.windows.length, 4, 'every window is reported');
  assert.equal(report.selectionBias.windowsReported, 4);
  assert.equal(report.integrity.priceProvenance.length, 1, 'the bare price is flagged');
  assert.equal(report.integrity.leakage.length, 1, 'the leaky row is flagged');
  assert.ok(report.integrity.pricedCoverage < 1, 'not every settled row had a provenance-backed price');
  assert.ok(report.integrity.coverage > 0 && report.integrity.coverage <= 1);

  // Days 4..10 are test days (7 scored) plus the bare-price row on day 9, which
  // is scored as a statistical candidate; the leaky row is excluded entirely.
  assert.equal(report.aggregate.scored, 8);
  // Odd days win (5, 7, 9) and the bare-price row on day 9 also wins: 4 of 8.
  const expectedWins = 4;
  close(report.aggregate.hitRate, expectedWins / 8, 1e-9);
  close(
    report.aggregate.brier,
    (expectedWins * 0.4 ** 2 + (8 - expectedWins) * 0.6 ** 2) / 8,
    1e-9,
    'Brier score of a constant 0.6 model',
  );
  assert.equal(report.aggregate.pricedScored, 7, 'the bare price is excluded from priced metrics');
  assert.ok(Number.isFinite(report.aggregate.pricedRoiPct));
  assert.ok(report.selectionBias.bestWindow != null && report.selectionBias.worstWindow != null);

  let trainingLeak = false;
  runBacktest({
    rows,
    windows,
    predict: (_candidate, history, window) => {
      // Training history must never contain a row from its own test window.
      if (history.some((historyRow) => Date.parse(historyRow.eventDate) >= Date.parse(window.testStart))) {
        trainingLeak = true;
      }
      return 0.6;
    },
  });
  assert.equal(trainingLeak, false, 'training history must never include rows from the test period');
});

test('backtest reports an abstaining model instead of inventing scores', () => {
  const rows = [row(1), row(2), row(4), row(5)];
  const windows = walkForwardWindows({ startDate: '2026-11-01', endDate: '2026-11-06', trainDays: 2, testDays: 2 });
  const report = runBacktest({ rows, windows, predict: () => null });
  assert.equal(report.aggregate.scored, 0);
  assert.ok(report.windows.every((window) => window.scored === 0));
  assert.ok(report.windows.some((window) => window.skipped.unscored > 0));
  assert.ok(report.caveats.some((caveat) => caveat.includes('no scores')));
});
