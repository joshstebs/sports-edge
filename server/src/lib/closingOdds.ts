import {
  getAllPredictions,
  mergeClosingSnapshots,
  validEventStartTime,
  type Prediction,
} from './predictionStore.js';
import { parseAmericanPrice, verifiedClosingSnapshot } from './closingMarket.js';

export interface ClosingOddsInput {
  predictionId: string;
  legIndex: number;
  odds: number;
  source: string;
  capturedAt?: string;
}

export interface ClosingOddsResult {
  prediction: Prediction;
  legIndex: number;
  closingOdds: number;
  source: string;
  capturedAt: string;
}

function implied(odds: number): number {
  return odds > 0 ? 100 / (odds + 100) : Math.abs(odds) / (Math.abs(odds) + 100);
}

export async function recordVerifiedClosingOdds(input: ClosingOddsInput): Promise<ClosingOddsResult> {
  const predictionId = String(input.predictionId ?? '').trim();
  if (!predictionId) throw new Error('predictionId is required');
  if (!Number.isInteger(input.legIndex) || input.legIndex < 0) throw new Error('legIndex must be a non-negative integer');
  const odds = parseAmericanPrice(input.odds);
  if (odds == null || Math.abs(odds) > 100000) throw new Error('odds must be valid American odds');
  const source = String(input.source ?? '').trim().slice(0, 200);
  if (!source) throw new Error('source is required for a verified closing snapshot');
  const capturedAtMs = typeof input.capturedAt === 'string' ? Date.parse(input.capturedAt) : Number.NaN;
  if (!Number.isFinite(capturedAtMs)) throw new Error('capturedAt must be a valid timestamp');
  const capturedAt = new Date(capturedAtMs).toISOString();

  const predictions = await getAllPredictions();
  const prediction = predictions.find((candidate) => candidate.prediction_id === predictionId);
  if (!prediction) throw new Error('prediction not found');
  if (input.legIndex >= prediction.legs.length) throw new Error('legIndex is out of range');

  const exactStart = validEventStartTime(prediction.gameStartTime);
  if (exactStart && capturedAtMs >= Date.parse(exactStart)) {
    throw new Error('capturedAt must be before the event start');
  }
  if (capturedAtMs > Date.now() + 5 * 60_000) throw new Error('capturedAt cannot be in the future');
  const existing = verifiedClosingSnapshot(prediction.legs[input.legIndex], exactStart ? Date.parse(exactStart) : null);
  if (existing && capturedAtMs <= existing.capturedAtMs) {
    throw new Error('capturedAt must be newer than the existing verified closing snapshot');
  }

  const openingOdds = parseAmericanPrice(prediction.legs[input.legIndex].implied_odds);
  const closingImplied = implied(odds);
  const clvPercent = openingOdds === null
    ? null
    : ((closingImplied - implied(openingOdds)) / implied(openingOdds)) * 100;
  const updated = await mergeClosingSnapshots(predictionId, [{
    legIndex: input.legIndex,
    closing_odds: odds,
    closing_implied: closingImplied,
    closing_odds_source: source,
    closing_odds_at: capturedAt,
    clv_percent: clvPercent,
    beat_closing: clvPercent == null ? null : clvPercent > 0,
    clv_captured_at: capturedAt,
  }], exactStart);
  if (!updated) throw new Error('prediction update failed');
  const leg = updated.legs[input.legIndex];
  if (leg.closing_odds !== odds || leg.closing_odds_at !== capturedAt) {
    throw new Error('a newer verified closing snapshot already exists');
  }
  return { prediction: updated, legIndex: input.legIndex, closingOdds: odds, source, capturedAt };
}
