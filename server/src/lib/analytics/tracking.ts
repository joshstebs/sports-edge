/**
 * Prediction accuracy tracking.
 *
 * Records are plain data, so any app can feed its own ledger in. Everything here
 * is pure: no storage, no network, no clock reads beyond what the record carries.
 *
 * Two deliberate constraints:
 *   - a push is not a win and not a loss, so it is excluded from probability
 *     scores and reported separately;
 *   - a segment below the minimum sample is reported as insufficient rather than
 *     ranked, because ranking noisy segments is how "best market" lists end up
 *     chasing luck.
 */

import { brierScore, calibrationReport, logLoss, type CalibrationReport, type LabeledPrediction } from './calibration.js';
import { clopperPearsonInterval, type Interval } from './intervals.js';
import { clampProbability } from './numeric.js';

export type PredictionOutcome = 'won' | 'lost' | 'push' | 'void';

export interface TrackedPrediction {
  id: string;
  sport: string;
  market: string;
  side: 'over' | 'under';
  model: string;
  /** Model probability in (0, 1). */
  probability: number;
  eventId: string;
  /** When the prediction was made. Must precede the event and the settlement. */
  asOf: string;
  eventDate: string;
  odds?: number | null;
  line?: number | null;
  grade?: string;
  researchOnly?: boolean;
  outcome?: PredictionOutcome | null;
  settledAt?: string | null;
}

export interface SegmentReport {
  key: string;
  n: number;
  wins: number;
  losses: number;
  pushes: number;
  hitRate: number;
  hitRateInterval: Interval;
  brier: number;
  logLoss: number;
  ece: number;
  calibrationSlope: number;
  sufficient: boolean;
}

export interface AccuracyReport {
  n: number;
  settled: number;
  binary: number;
  pushes: number;
  unsettled: number;
  overall: SegmentReport | null;
  bySport: SegmentReport[];
  byMarket: SegmentReport[];
  byModel: SegmentReport[];
  calibration: CalibrationReport | null;
  caveats: string[];
}

function isSettled(record: TrackedPrediction): boolean {
  return record.outcome === 'won' || record.outcome === 'lost' || record.outcome === 'push';
}

function binaryRows(records: readonly TrackedPrediction[]): LabeledPrediction[] {
  return records
    .filter((record) => record.outcome === 'won' || record.outcome === 'lost')
    .map((record) => ({
      probability: clampProbability(record.probability),
      outcome: (record.outcome === 'won' ? 1 : 0) as 0 | 1,
    }));
}

function segmentReport(key: string, records: readonly TrackedPrediction[], minSample: number): SegmentReport {
  const settled = records.filter(isSettled);
  const rows = binaryRows(records);
  const wins = settled.filter((record) => record.outcome === 'won').length;
  const losses = settled.filter((record) => record.outcome === 'lost').length;
  const pushes = settled.filter((record) => record.outcome === 'push').length;
  const audit = calibrationReport(rows, { minSample });
  return {
    key,
    n: settled.length,
    wins,
    losses,
    pushes,
    hitRate: wins + losses > 0 ? wins / (wins + losses) : NaN,
    hitRateInterval: clopperPearsonInterval(wins, wins + losses),
    brier: brierScore(rows),
    logLoss: logLoss(rows),
    ece: audit.ece,
    calibrationSlope: audit.slope,
    sufficient: rows.length >= minSample,
  };
}

function groupBy(records: readonly TrackedPrediction[], key: (record: TrackedPrediction) => string): Map<string, TrackedPrediction[]> {
  const groups = new Map<string, TrackedPrediction[]>();
  for (const record of records) {
    const groupKey = key(record);
    const bucket = groups.get(groupKey);
    if (bucket) bucket.push(record);
    else groups.set(groupKey, [record]);
  }
  return groups;
}

function sortedSegments(groups: Map<string, TrackedPrediction[]>, minSample: number): SegmentReport[] {
  return [...groups.entries()]
    .map(([key, records]) => segmentReport(key, records, minSample))
    .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

/**
 * Full accuracy report. `minSample` gates segment claims (default 30 settled
 * binary predictions); the overall calibration verdict uses the stricter default
 * inside `calibrationReport`.
 */
export function accuracyReport(records: readonly TrackedPrediction[], options: { minSample?: number } = {}): AccuracyReport {
  const minSample = options.minSample ?? 30;
  const settled = records.filter(isSettled);
  const binary = settled.filter((record) => record.outcome === 'won' || record.outcome === 'lost');
  const caveats: string[] = [];
  if (binary.length < minSample) {
    caveats.push(`Only ${binary.length} settled win/loss predictions: below the ${minSample} minimum, every rate here is indicative only.`);
  }
  if (settled.length < records.length) {
    caveats.push(`${records.length - settled.length} prediction(s) are unsettled and excluded from scoring.`);
  }
  const pushers = settled.filter((record) => record.outcome === 'push').length;
  if (pushers > 0) caveats.push(`${pushers} push(es) are counted but excluded from probability scores.`);

  return {
    n: records.length,
    settled: settled.length,
    binary: binary.length,
    pushes: pushers,
    unsettled: records.length - settled.length,
    overall: settled.length > 0 ? segmentReport('all', records, minSample) : null,
    bySport: sortedSegments(groupBy(records, (record) => record.sport.toLowerCase()), minSample),
    byMarket: sortedSegments(groupBy(records, (record) => `${record.sport.toLowerCase()}:${record.market}`), minSample),
    byModel: sortedSegments(groupBy(records, (record) => record.model), minSample),
    calibration: binary.length > 0 ? calibrationReport(binaryRows(records), { minSample: Math.max(minSample, 100) }) : null,
    caveats,
  };
}

export interface IntegrityIssue {
  recordId: string;
  issue: string;
  severity: 'error' | 'warning';
}

/**
 * Ledger integrity checks. These catch the mistakes that silently corrupt every
 * downstream metric: duplicate ids, impossibly fast settlement, and research rows
 * that somehow carry a price.
 */
export function ledgerIntegrity(records: readonly TrackedPrediction[]): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.id)) {
      issues.push({ recordId: record.id, issue: 'Duplicate prediction id: this row will be double counted.', severity: 'error' });
    }
    seen.add(record.id);
    if (!(record.probability > 0 && record.probability < 1)) {
      issues.push({ recordId: record.id, issue: `Probability ${record.probability} is outside (0, 1).`, severity: 'error' });
    }
    const asOf = Date.parse(record.asOf);
    const eventDate = Date.parse(record.eventDate);
    if (!Number.isFinite(asOf)) {
      issues.push({ recordId: record.id, issue: 'Missing or unparseable asOf timestamp, so leakage cannot be ruled out.', severity: 'error' });
    }
    if (Number.isFinite(asOf) && Number.isFinite(eventDate) && asOf > eventDate) {
      issues.push({ recordId: record.id, issue: 'Prediction timestamp is after the event date: look-ahead leakage.', severity: 'error' });
    }
    if (record.outcome === 'won' || record.outcome === 'lost') {
      if (!record.settledAt || !Number.isFinite(Date.parse(record.settledAt))) {
        issues.push({ recordId: record.id, issue: 'Settled row has no settlement timestamp.', severity: 'warning' });
      } else if (Number.isFinite(asOf) && Date.parse(record.settledAt) < asOf) {
        issues.push({ recordId: record.id, issue: 'Settled before the prediction was made.', severity: 'error' });
      }
    }
    if (record.researchOnly && record.odds != null) {
      issues.push({ recordId: record.id, issue: 'Research-only row carries an odds price; research rows must stay unpriced.', severity: 'error' });
    }
    if (record.odds != null && !Number.isFinite(record.odds)) {
      issues.push({ recordId: record.id, issue: 'Non-numeric odds value.', severity: 'error' });
    }
  }
  return issues;
}

/** Attach an outcome with the same guards a ledger write should enforce. */
export function settlePrediction(
  record: TrackedPrediction,
  outcome: PredictionOutcome,
  settledAt: string,
): { ok: boolean; record: TrackedPrediction; reason?: string } {
  const asOf = Date.parse(record.asOf);
  const settled = Date.parse(settledAt);
  if (!Number.isFinite(settled)) return { ok: false, record, reason: 'Settlement timestamp is unparseable.' };
  if (Number.isFinite(asOf) && settled < asOf) {
    return { ok: false, record, reason: 'Settlement timestamp precedes the prediction; refusing to write.' };
  }
  if (record.researchOnly) {
    return { ok: false, record, reason: 'Research-only rows are not settled into the verified ledger.' };
  }
  return { ok: true, record: { ...record, outcome, settledAt } };
}

/** Convert a settled record to a calibration sample, or null if unusable. */
export function toCalibrationSample(record: TrackedPrediction): LabeledPrediction | null {
  if (record.outcome !== 'won' && record.outcome !== 'lost') return null;
  return { probability: clampProbability(record.probability), outcome: record.outcome === 'won' ? 1 : 0 };
}
