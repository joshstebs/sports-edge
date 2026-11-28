/**
 * Walk-forward backtesting with explicit guards.
 *
 * The four ways a sports backtest lies to you, and what this module does:
 *
 *   1. Look-ahead leakage  - history is filtered by BOTH `eventDate < testStart`
 *                            and `asOf < testStart`, and rows whose prediction
 *                            timestamp follows the event are reported as errors.
 *   2. Survivorship bias   - unsettled and unpriced rows are counted separately,
 *                            never silently dropped; coverage is reported.
 *   3. Cherry-picking      - every generated window appears in the report, with
 *                            best/worst and the spread between them.
 *   4. Fake odds           - a price only counts as "priced" when it carries a
 *                            source and a checked-at timestamp. Rows with a bare
 *                            price are flagged, excluded from priced metrics, and
 *                            reported as a data-integrity problem.
 *
 * Statistical candidates (model output only) and priced candidates (a real,
 * timestamped sportsbook price actually existed) are scored separately so a
 * model's Brier score is never confused with a bet's profit.
 */

import { brierScore, logLoss, type LabeledPrediction } from './calibration.js';
import { clopperPearsonInterval, type Interval } from './intervals.js';
import { americanToDecimal } from './market.js';
import { clampProbability } from './numeric.js';

export interface BacktestRow {
  id: string;
  eventId: string;
  sport: string;
  market: string;
  /** When the app could first know this prediction. */
  asOf: string;
  /** Scheduled start / date of the event. */
  eventDate: string;
  /** Settled binary outcome, null while unsettled. */
  outcome: 0 | 1 | null;
  odds?: number | null;
  priceSource?: string | null;
  priceCheckedAt?: string | null;
  modelProbability?: number | null;
}

export type CandidateClass = 'statistical' | 'priced';

export interface ClassifiedCandidate {
  kind: CandidateClass;
  reason: string;
}

/**
 * Decide whether a historical row represents a bet that could actually have been
 * placed. Requires a price plus provenance; a number without a source is treated
 * as statistical, not priced.
 */
export function classifyCandidate(row: BacktestRow): ClassifiedCandidate {
  const hasPrice = row.odds != null && Number.isFinite(row.odds) && Math.abs(row.odds) >= 100;
  const hasSource = typeof row.priceSource === 'string' && row.priceSource.trim().length > 0;
  const hasTimestamp = typeof row.priceCheckedAt === 'string' && Number.isFinite(Date.parse(row.priceCheckedAt));
  if (!hasPrice) return { kind: 'statistical', reason: 'No sportsbook price was recorded, so this is a statistical candidate only.' };
  if (!hasSource || !hasTimestamp) {
    return {
      kind: 'statistical',
      reason: 'A price is present but without source and timestamp, so it cannot be shown that the price was available. Treated as statistical.',
    };
  }
  return { kind: 'priced', reason: `Priced from ${row.priceSource} at ${row.priceCheckedAt}.` };
}

/** Rows carrying a price with no provenance: the fabricate-odds failure mode. */
export function priceProvenanceViolations(rows: readonly BacktestRow[]): string[] {
  const violations: string[] = [];
  for (const row of rows) {
    const hasPrice = row.odds != null && Number.isFinite(row.odds);
    if (!hasPrice) continue;
    const hasSource = typeof row.priceSource === 'string' && row.priceSource.trim().length > 0;
    const hasTimestamp = typeof row.priceCheckedAt === 'string' && Number.isFinite(Date.parse(row.priceCheckedAt));
    if (!hasSource || !hasTimestamp) {
      violations.push(`${row.id}: price ${row.odds} has no ${!hasSource ? 'source' : 'timestamp'}; excluded from priced metrics.`);
    }
  }
  return violations;
}

/** Rows whose prediction timestamp follows the event, i.e. look-ahead leakage. */
export function leakageViolations(rows: readonly BacktestRow[]): string[] {
  const violations: string[] = [];
  for (const row of rows) {
    const asOf = Date.parse(row.asOf);
    const eventDate = Date.parse(row.eventDate);
    if (!Number.isFinite(asOf)) violations.push(`${row.id}: asOf is missing or unparseable.`);
    else if (Number.isFinite(eventDate) && asOf > eventDate) violations.push(`${row.id}: prediction timestamp is after the event date.`);
  }
  return violations;
}

export interface WalkForwardWindow {
  index: number;
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
}

function addDays(iso: string, days: number): string {
  const date = new Date(Date.parse(iso));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function dayStart(iso: string): string {
  return `${iso.slice(0, 10)}T00:00:00.000Z`;
}

/**
 * Non-overlapping test windows, each preceded by its own training block. The
 * first window cannot start before `startDate + trainDays`, which is why short
 * date ranges legitimately produce zero windows instead of a misleading one.
 */
export function walkForwardWindows(options: {
  startDate: string;
  endDate: string;
  trainDays: number;
  testDays: number;
}): WalkForwardWindow[] {
  if (!(options.trainDays > 0) || !(options.testDays > 0)) throw new Error('trainDays and testDays must be positive');
  const start = Date.parse(dayStart(options.startDate));
  const end = Date.parse(options.endDate);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const windows: WalkForwardWindow[] = [];
  let testStart = start + options.trainDays * 86_400_000;
  let index = 0;
  while (testStart < end) {
    const testEnd = Math.min(testStart + options.testDays * 86_400_000, end);
    windows.push({
      index: index++,
      trainStart: new Date(start).toISOString(),
      trainEnd: new Date(testStart).toISOString(),
      testStart: new Date(testStart).toISOString(),
      testEnd: new Date(testEnd).toISOString(),
    });
    testStart = testEnd;
  }
  return windows;
}

export interface WindowReport {
  window: WalkForwardWindow;
  trainingRows: number;
  testRows: number;
  scored: number;
  skipped: { insufficientHistory: number; unsettled: number; unscored: number; leaked: number };
  brier: number;
  logLoss: number;
  hitRate: number;
  hitRateInterval: Interval;
  pricedScored: number;
  pricedBrier: number;
  pricedRoiUnits: number;
  pricedRoiPct: number;
  marketBrier: number;
  brierSkillScore: number;
}

export interface BacktestReport {
  windows: WindowReport[];
  aggregate: {
    scored: number;
    brier: number;
    logLoss: number;
    hitRate: number;
    hitRateInterval: Interval;
    pricedScored: number;
    pricedRoiPct: number;
    brierSkillScore: number;
  };
  integrity: {
    priceProvenance: string[];
    leakage: string[];
    coverage: number;
    pricedCoverage: number;
  };
  selectionBias: {
    windowsReported: number;
    windowsWithScores: number;
    bestWindow: number | null;
    worstWindow: number | null;
    brierSpread: number;
  };
  caveats: string[];
}

export interface BacktestOptions {
  rows: readonly BacktestRow[];
  /**
   * Returns a probability for a row, or null to abstain. `history` contains only
   * rows settled before `window.testStart`, and the window is passed so callers
   * (and tests) can verify that boundary themselves.
   */
  predict: (row: BacktestRow, history: readonly BacktestRow[], window: WalkForwardWindow) => number | null;
  windows: readonly WalkForwardWindow[];
  minTrainingRows?: number;
}

function scoreRows(rows: readonly BacktestRow[], probabilities: Map<string, number>): LabeledPrediction[] {
  const samples: LabeledPrediction[] = [];
  for (const row of rows) {
    const probability = probabilities.get(row.id);
    if (probability == null || row.outcome == null) continue;
    samples.push({ probability: clampProbability(probability), outcome: row.outcome });
  }
  return samples;
}

/**
 * Run the backtest. Every generated window is reported; nothing is filtered by
 * how good it looked.
 */
export function runBacktest(options: BacktestOptions): BacktestReport {
  const minTrainingRows = options.minTrainingRows ?? 1;
  const windows: WindowReport[] = [];
  // Accumulated as each window is scored, so the aggregate can never disagree
  // with the per-window reports or double count rows.
  const allSamples: LabeledPrediction[] = [];
  const allPricedSamples: LabeledPrediction[] = [];
  const marketAll: LabeledPrediction[] = [];
  let pricedStake = 0;
  let pricedUnits = 0;

  for (const window of options.windows) {
    const testStart = Date.parse(window.testStart);
    const testEnd = Date.parse(window.testEnd);
    const inTest = options.rows.filter((row) => {
      const eventDate = Date.parse(row.eventDate);
      return eventDate >= testStart && eventDate < testEnd;
    });
    const history = options.rows.filter((row) => {
      const eventDate = Date.parse(row.eventDate);
      const asOf = Date.parse(row.asOf);
      return row.outcome != null && eventDate < testStart && asOf < testStart;
    });

    const probabilities = new Map<string, number>();
    const skipped = { insufficientHistory: 0, unsettled: 0, unscored: 0, leaked: 0 };
    if (history.length < minTrainingRows) {
      skipped.insufficientHistory = inTest.length;
    } else {
      for (const row of inTest) {
        // A prediction timestamped at or after its own event is look-ahead: it
        // cannot be counted as a forecast, whatever the window boundaries are.
        if (Date.parse(row.asOf) >= Date.parse(row.eventDate)) {
          skipped.leaked++;
          continue;
        }
        if (row.outcome == null) {
          skipped.unsettled++;
          continue;
        }
        const probability = options.predict(row, history, window);
        if (probability == null || !Number.isFinite(probability)) {
          skipped.unscored++;
          continue;
        }
        probabilities.set(row.id, probability);
      }
    }

    const samples = scoreRows(inTest, probabilities);
    const pricedRows = inTest.filter((row) => probabilities.has(row.id) && classifyCandidate(row).kind === 'priced' && row.outcome != null);
    const pricedSamples = scoreRows(pricedRows, probabilities);
    const marketSamples: LabeledPrediction[] = pricedRows.map((row) => ({
      probability: clampProbability(americanToDecimal(row.odds as number) > 0 ? 1 / americanToDecimal(row.odds as number) : 0.5),
      outcome: row.outcome as 0 | 1,
    }));

    let units = 0;
    for (const row of pricedRows) {
      const decimal = americanToDecimal(row.odds as number);
      units += row.outcome === 1 ? decimal - 1 : -1;
    }
    allSamples.push(...samples);
    allPricedSamples.push(...pricedSamples);
    marketAll.push(...marketSamples);
    pricedStake += pricedRows.length;
    pricedUnits += units;

    const wins = samples.filter((sample) => sample.outcome === 1).length;
    const modelBrier = brierScore(samples);
    const marketBrier = brierScore(marketSamples);
    windows.push({
      window,
      trainingRows: history.length,
      testRows: inTest.length,
      scored: samples.length,
      skipped,
      brier: modelBrier,
      logLoss: logLoss(samples),
      hitRate: samples.length > 0 ? wins / samples.length : NaN,
      hitRateInterval: clopperPearsonInterval(wins, samples.length),
      pricedScored: pricedSamples.length,
      pricedBrier: brierScore(pricedSamples),
      pricedRoiUnits: units,
      pricedRoiPct: pricedSamples.length > 0 ? (units / pricedSamples.length) * 100 : NaN,
      marketBrier,
      brierSkillScore: Number.isFinite(modelBrier) && Number.isFinite(marketBrier) && marketBrier > 0 ? 1 - modelBrier / marketBrier : NaN,
    });
  }

  const aggregateWins = allSamples.filter((sample) => sample.outcome === 1).length;
  const aggregateBrier = brierScore(allSamples);
  const marketBrierAll = brierScore(marketAll);
  const windowsWithScores = windows.filter((window) => window.scored > 0);
  const best = windowsWithScores.reduce<WindowReport | null>((bestRow, row) => (bestRow == null || row.brier < bestRow.brier ? row : bestRow), null);
  const worst = windowsWithScores.reduce<WindowReport | null>((worstRow, row) => (worstRow == null || row.brier > worstRow.brier ? row : worstRow), null);

  const settledRows = options.rows.filter((row) => row.outcome != null);
  const pricedRows = settledRows.filter((row) => classifyCandidate(row).kind === 'priced');
  const caveats: string[] = [];
  if (windows.length === 0) caveats.push('No walk-forward windows were generated: the date range is shorter than one training block plus one test block.');
  if (pricedRows.length === 0) caveats.push('No historical row had a provenance-backed sportsbook price, so no ROI is reported. Statistical scores only.');
  if (settledRows.length < options.rows.length) caveats.push(`${options.rows.length - settledRows.length} row(s) are unsettled and excluded.`);
  if (windowsWithScores.length < windows.length) {
    caveats.push(`${windows.length - windowsWithScores.length} window(s) produced no scores; they are reported rather than hidden.`);
  }

  return {
    windows,
    aggregate: {
      scored: allSamples.length,
      brier: aggregateBrier,
      logLoss: logLoss(allSamples),
      hitRate: allSamples.length > 0 ? aggregateWins / allSamples.length : NaN,
      hitRateInterval: clopperPearsonInterval(aggregateWins, allSamples.length),
      pricedScored: allPricedSamples.length,
      pricedRoiPct: pricedStake > 0 ? (pricedUnits / pricedStake) * 100 : NaN,
      brierSkillScore: Number.isFinite(aggregateBrier) && Number.isFinite(marketBrierAll) && marketBrierAll > 0 ? 1 - aggregateBrier / marketBrierAll : NaN,
    },
    integrity: {
      priceProvenance: priceProvenanceViolations(options.rows),
      leakage: leakageViolations(options.rows),
      coverage: options.rows.length > 0 ? settledRows.length / options.rows.length : 0,
      pricedCoverage: settledRows.length > 0 ? pricedRows.length / settledRows.length : 0,
    },
    selectionBias: {
      windowsReported: windows.length,
      windowsWithScores: windowsWithScores.length,
      bestWindow: best ? best.window.index : null,
      worstWindow: worst ? worst.window.index : null,
      brierSpread: best && worst ? worst.brier - best.brier : NaN,
    },
    caveats,
  };
}
