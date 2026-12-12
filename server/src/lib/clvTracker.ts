// CLV (Closing Line Value) Tracking System
// Captures closing lines, computes CLV beat rates, and calibrates model probabilities

import { getAllPredictions, mergeClosingSnapshots, playerNameForEvidence, validEventStartTime, type ClosingSnapshotPatch, type Prediction } from './predictionStore.js';
import { closingProviderMarketKey, findClosingMarket, parseAmericanPrice, verifiedClosingSnapshot } from './closingMarket.js';
import { fetchTheOddsAPI, type GameOdds } from '../providers/oddsAggregator.js';
import { clopperPearsonInterval } from './analytics/intervals.js';

export interface ClvRecord {
  predictionId: string;
  legName: string;
  sport: string;
  market: string;
  side: 'over' | 'under';
  line: number;
  openingOdds: number;
  closingOdds: number;
  openingImplied: number;
  closingImplied: number;
  modelProbability: number;
  clvPercent: number;          // (closingImplied - openingImplied) / openingImplied * 100
  beatClosing: boolean;        // tracked price beats closing price
  actualOutcome?: 'won' | 'lost' | 'push';
  gameDate: string;
  capturedAt: string;
}

export interface CalibrationBucket {
  bucket: string;              // e.g., "60-65%"
  predictedProbMin: number;
  predictedProbMax: number;
  sampleSize: number;
  winRate: number;
  avgModelProb: number;
  calibrationError: number;    // winRate - avgModelProb
  brierScore: number;
  roi: number;
  clvSampleSize: number;
  clvBeatRate: number;         // % of bets that beat closing line
  avgClvPercent: number;
  /** 95% Clopper-Pearson interval for winRate. Wide at small n, by design. */
  winRateCiLow: number;
  winRateCiHigh: number;
  /**
   * True only when avgModelProb sits outside the win-rate interval, i.e. the
   * miscalibration is larger than the sampling noise can explain. A bucket that
   * is off by 5pp on 12 legs is not evidence of anything.
   */
  calibrationDistinguishable: boolean;
}

export interface SportMarketCalibration {
  sport: string;
  market: string;
  buckets: CalibrationBucket[];
  overall: {
    totalSample: number;
    overallWinRate: number;
    overallBrier: number;
    overallRoi: number;
    overallClvSampleSize: number;
    overallClvBeatRate: number;
    avgCalibrationError: number;
    overallWinRateCiLow: number;
    overallWinRateCiHigh: number;
    overallAvgClvPercent: number;
  };
}

/** Configuration for CLV tracking */
export interface ClvConfig {
  oddsApiKey?: string;
  sports: string[];
  captureWindowMinutes: number;    // How close to game time to capture "closing" line
  minSampleForCalibration: number;
  minUpdateIntervalMinutes?: number;
  maxProviderRequests?: number;
  quotaReserve?: number;
}

/** Default configuration */
export const DEFAULT_CLV_CONFIG: ClvConfig = {
  oddsApiKey: process.env.ODDS_API_KEY,
  sports: ['baseball_mlb', 'americanfootball_nfl', 'basketball_nba', 'icehockey_nhl'],
  captureWindowMinutes: 60,        // Capture lines within 60 min of game start
  minSampleForCalibration: 20,
  minUpdateIntervalMinutes: 5,
  maxProviderRequests: 25,
  quotaReserve: 50,
};

const PROVIDER_SPORTS: Record<string, string> = {
  mlb: 'baseball_mlb', nba: 'basketball_nba', nfl: 'americanfootball_nfl', nhl: 'icehockey_nhl',
};
const CAPTURE_GRACE_MS = 15 * 60_000;

function torontoDate(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const value = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function teamTokens(value: string): string[] {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

function teamMatches(stored: string, provider: string): boolean {
  const a = teamTokens(stored);
  const b = teamTokens(provider);
  if (!a.length || !b.length) return false;
  const suffix = (short: string[], long: string[]) =>
    short.length <= long.length && short.every((token, i) => token === long[long.length - short.length + i]);
  return suffix(a, b) || suffix(b, a);
}

function matchupMatches(matchup: string, game: GameOdds): boolean {
  const parts = matchup.split(/\s+(?:vs\.?|@|at)\s+|\s+-\s+/i).map(part => part.trim()).filter(Boolean);
  if (parts.length !== 2) return false;
  return (teamMatches(parts[0], game.awayTeam) && teamMatches(parts[1], game.homeTeam)) ||
    (teamMatches(parts[0], game.homeTeam) && teamMatches(parts[1], game.awayTeam));
}

/**
 * Resolve a prediction to exactly one provider event.
 *
 * Exact provider event ID wins. Legacy date-only predictions may resolve by
 * Toronto slate date plus matchup only when that produces one candidate in
 * the capture window; doubleheaders and other ambiguity fail closed.
 */
export function resolveClosingEvent(
  prediction: Prediction,
  games: GameOdds[],
  now: number,
  windowMs: number,
): GameOdds | null {
  if (!Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs <= 0) return null;
  const providerSport = PROVIDER_SPORTS[prediction.sport.toLowerCase()];
  if (!providerSport) return null;
  const inWindow = games.filter(game => {
    const start = Date.parse(game.startTime);
    return game.sport === providerSport && Number.isFinite(start) &&
      start >= now - CAPTURE_GRACE_MS && start <= now + windowMs;
  });
  const eventId = prediction.event_id == null ? '' : String(prediction.event_id).trim();
  if (eventId) {
    const exact = inWindow.filter(game => game.gameId === eventId);
    return exact.length === 1 ? exact[0] : null;
  }
  const storedStart = validEventStartTime(prediction.gameStartTime);
  const storedStartMs = storedStart ? Date.parse(storedStart) : null;
  const candidates = inWindow.filter(game => {
    const start = Date.parse(game.startTime);
    if (storedStartMs != null) return start === storedStartMs && matchupMatches(prediction.matchup, game);
    return Boolean(prediction.gameDate) && torontoDate(start) === prediction.gameDate &&
      matchupMatches(prediction.matchup, game);
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function legDueForCapture(
  leg: Prediction['legs'][number],
  sport: string,
  now: number,
  exactStartMs: number | null,
  minUpdateMs: number,
): boolean {
  if (!leg.side || !leg.market || leg.line == null || !Number.isFinite(leg.line)) return false;
  if (!closingProviderMarketKey(leg.market, sport)) return false;
  const modelProb = Number(leg.model_probability);
  if (!(modelProb > 0 && modelProb < 1) || parseAmericanPrice(leg.implied_odds) === null) return false;
  const verified = verifiedClosingSnapshot(leg, exactStartMs);
  if (!verified) return true;
  const lastAttempt = Date.parse(leg.clv_captured_at ?? '');
  const freshAt = Math.max(verified.capturedAtMs, Number.isFinite(lastAttempt) ? lastAttempt : 0);
  if (exactStartMs != null && exactStartMs - now <= minUpdateMs) {
    return verified.capturedAtMs < exactStartMs - 1;
  }
  return now - freshAt >= minUpdateMs;
}


/**
 * Milliseconds until the next closing capture should run, or null when no
 * pending prediction needs one. This is scheduler readiness only; wiring it
 * to a live timer is a monitoring decision for the owner.
 */
export function nextClosingCaptureDelayMs(
  predictions: Prediction[],
  now: number,
  config: Pick<ClvConfig, 'captureWindowMinutes' | 'minUpdateIntervalMinutes'> = DEFAULT_CLV_CONFIG,
): number | null {
  const windowMs = config.captureWindowMinutes * 60_000;
  const minUpdateMs = (config.minUpdateIntervalMinutes ?? 5) * 60_000;
  if (!Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs <= 0 ||
      !Number.isFinite(minUpdateMs) || minUpdateMs < 0) return null;
  let next: number | null = null;
  for (const prediction of predictions) {
    if (prediction.status !== 'pending') continue;
    const exactStart = validEventStartTime(prediction.gameStartTime);
    const exactStartMs = exactStart ? Date.parse(exactStart) : null;
    const supported = prediction.legs.some(leg => leg.side && leg.market && leg.line != null &&
      Number.isFinite(leg.line) && closingProviderMarketKey(leg.market, prediction.sport));
    if (!supported) continue;
    if (exactStartMs == null && !prediction.legs.some(leg => legDueForCapture(leg, prediction.sport, now, null, minUpdateMs))) continue;
    let delay: number | null = null;
    if (exactStartMs != null) {
      if (exactStartMs < now - CAPTURE_GRACE_MS) continue;
      delay = Math.max(0, exactStartMs - windowMs - now);
      if (delay === 0 && exactStartMs > now && minUpdateMs > 0) {
        const freshest = Math.max(...prediction.legs.map(leg => {
          const verified = verifiedClosingSnapshot(leg, exactStartMs);
          const attempted = Date.parse(leg.clv_captured_at ?? '');
          return Math.max(verified?.capturedAtMs ?? 0, Number.isFinite(attempted) ? attempted : 0);
        }));
        if (freshest > 0 && exactStartMs - now > minUpdateMs) {
          delay = Math.max(0, Math.min(freshest + minUpdateMs - now, exactStartMs - now));
        }
      }
    } else if (prediction.gameDate === torontoDate(now) || prediction.gameDate === torontoDate(now + windowMs)) {
      // Exact start is unknown until provider discovery, so a bounded poll is
      // the only honest schedule for legacy date-only records.
      delay = 0;
    }
    if (delay != null) next = next == null ? delay : Math.min(next, delay);
  }
  return next;
}

/** Capture closing lines for pending predictions */
export async function captureClosingLines(config: ClvConfig = DEFAULT_CLV_CONFIG): Promise<ClvRecord[]> {
  const now = Date.now();
  const windowMs = config.captureWindowMinutes * 60_000;
  const minUpdateMs = (config.minUpdateIntervalMinutes ?? 5) * 60_000;
  const maxProviderRequests = config.maxProviderRequests ?? 25;
  const quotaReserve = config.quotaReserve ?? 50;
  if (!Number.isFinite(windowMs) || windowMs <= 0 || windowMs > 24 * 60 * 60_000 ||
      !Number.isFinite(minUpdateMs) || minUpdateMs < 0 || minUpdateMs > windowMs ||
      !Number.isFinite(maxProviderRequests) || maxProviderRequests <= 0 ||
      !Number.isFinite(quotaReserve) || quotaReserve < 0 || !config.oddsApiKey) return [];

  const allowedSports = new Set(config.sports.map(sport => String(sport).trim()).filter(Boolean));
  const legacyDates = new Set([torontoDate(now - CAPTURE_GRACE_MS), torontoDate(now), torontoDate(now + windowMs)]);
  const predictions = await getAllPredictions();
  const pending = predictions.filter(prediction => {
    if (prediction.status !== 'pending') return false;
    const providerSport = PROVIDER_SPORTS[prediction.sport.toLowerCase()];
    if (!providerSport || !allowedSports.has(providerSport)) return false;
    const exactStart = validEventStartTime(prediction.gameStartTime);
    const exactStartMs = exactStart ? Date.parse(exactStart) : null;
    const timingEligible = exactStartMs != null
      ? exactStartMs >= now - CAPTURE_GRACE_MS && exactStartMs <= now + windowMs
      : Boolean(prediction.gameDate && legacyDates.has(prediction.gameDate));
    return timingEligible && prediction.legs.some(leg =>
      legDueForCapture(leg, prediction.sport, now, exactStartMs, minUpdateMs));
  });
  if (!pending.length) return [];

  const marketsBySport: Record<string, string[]> = {};
  for (const prediction of pending) {
    const providerSport = PROVIDER_SPORTS[prediction.sport.toLowerCase()];
    const exactStart = validEventStartTime(prediction.gameStartTime);
    const exactStartMs = exactStart ? Date.parse(exactStart) : null;
    const markets = prediction.legs
      .filter(leg => legDueForCapture(leg, prediction.sport, now, exactStartMs, minUpdateMs))
      .flatMap(leg => {
        const key = closingProviderMarketKey(leg.market, prediction.sport);
        return key ? [key] : [];
      });
    marketsBySport[providerSport] = [...new Set([...(marketsBySport[providerSport] ?? []), ...markets])];
  }
  const sports = Object.keys(marketsBySport).filter(sport => marketsBySport[sport].length);
  if (!sports.length) return [];

  const liveOdds = await fetchTheOddsAPI({
    theOddsApiKey: config.oddsApiKey,
    sports,
    regions: ['us'],
    markets: [],
    marketsBySport,
    bookmakers: ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'caesars'],
    eventWindow: { from: now - CAPTURE_GRACE_MS, through: now + windowMs },
    maxRequests: maxProviderRequests,
    quotaReserve,
  });

  const records: ClvRecord[] = [];
  for (const prediction of pending) {
    const gameOdds = resolveClosingEvent(prediction, liveOdds, now, windowMs);
    if (!gameOdds) continue;
    const gameTime = Date.parse(gameOdds.startTime);
    const gameStartTime = new Date(gameTime).toISOString();
    const snapshots: ClosingSnapshotPatch[] = [];
    const captured: ClvRecord[] = [];

    prediction.legs.forEach((leg, legIndex) => {
      if (!legDueForCapture(leg, prediction.sport, now, gameTime, minUpdateMs)) return;
      const openingOdds = parseAmericanPrice(leg.implied_odds)!;
      const modelProb = Number(leg.model_probability);
      const closingMarket = findClosingMarket(gameOdds, {
        player: playerNameForEvidence(leg), market: leg.market!, side: leg.side!, line: leg.line!,
        sport: prediction.sport,
      }, { from: gameTime - windowMs, through: Math.min(now, gameTime - 1) });
      if (!closingMarket) return;
      const existing = verifiedClosingSnapshot(leg, gameTime);
      const capturedAtMs = Date.parse(closingMarket.lastUpdated);
      if (existing && capturedAtMs <= existing.capturedAtMs) return;

      const openingImplied = americanToImplied(openingOdds);
      const closingImplied = americanToImplied(closingMarket.odds);
      const clvPercent = ((closingImplied - openingImplied) / openingImplied) * 100;
      const beatClosing = clvPercent > 0;
      const capturedAt = new Date(capturedAtMs).toISOString();
      snapshots.push({
        legIndex,
        closing_odds: closingMarket.odds,
        closing_implied: closingImplied,
        closing_odds_at: capturedAt,
        closing_odds_source: 'The Odds API: ' + closingMarket.book,
        clv_percent: clvPercent,
        beat_closing: beatClosing,
        clv_captured_at: new Date(now).toISOString(),
      });
      captured.push({
        predictionId: prediction.prediction_id,
        legName: leg.leg_name,
        sport: prediction.sport,
        market: leg.market!,
        side: leg.side!,
        line: leg.line!,
        openingOdds,
        closingOdds: closingMarket.odds,
        openingImplied,
        closingImplied,
        modelProbability: modelProb,
        clvPercent,
        beatClosing,
        gameDate: prediction.gameDate ?? torontoDate(gameTime),
        capturedAt,
      });
    });

    const merged = await mergeClosingSnapshots(prediction.prediction_id, snapshots, gameStartTime);
    if (!merged) continue;
    for (const record of captured) {
      const snapshot = snapshots.find(item => prediction.legs[item.legIndex]?.leg_name === record.legName);
      const leg = snapshot ? merged.legs[snapshot.legIndex] : undefined;
      if (leg?.closing_odds === record.closingOdds && leg.closing_odds_at === record.capturedAt) {
        records.push(record);
      }
    }
  }
  return records;
}

/** Convert American odds to implied probability */
function americanToImplied(odds: number): number {
  if (odds > 0) return 100 / (odds + 100);
  return Math.abs(odds) / (Math.abs(odds) + 100);
}

/** Compute calibration buckets from evaluated predictions with CLV data */
export async function computeCalibration(config: ClvConfig = DEFAULT_CLV_CONFIG): Promise<SportMarketCalibration[]> {
  const predictions = await getAllPredictions();
  const evaluated = predictions.filter(p => p.status === 'evaluated');
  
  const buckets = new Map<string, {
    sport: string;
    market: string;
    records: Array<{
      modelProb: number;
      outcome: 'won' | 'lost' | 'push';
      clvPercent: number | null;
      beatClosing: boolean | null;
      decimalOdds: number | null;
    }>;
  }>();
  
  for (const p of evaluated) {
    const sport = p.sport.toLowerCase();
    for (const leg of p.legs) {
      if (leg.outcome !== 'won' && leg.outcome !== 'lost') continue;
      if (leg.model_probability == null || leg.line == null || !Number.isFinite(leg.line) || !leg.side || !leg.market) continue;

      const modelProb = Number(leg.model_probability);
      if (!(modelProb > 0 && modelProb < 1)) continue;

      const exactStart = validEventStartTime(p.gameStartTime);
      const verified = verifiedClosingSnapshot(leg, exactStart ? Date.parse(exactStart) : null);
      const openingOdds = parseAmericanPrice(leg.implied_odds);
      const clvPercent = verified && openingOdds !== null
        ? ((americanToImplied(verified.odds) - americanToImplied(openingOdds)) / americanToImplied(openingOdds)) * 100
        : null;
      const beatClosing = clvPercent == null ? null : clvPercent > 0;
      const decimalOdds = verified ? americanToDecimal(verified.odds) : null;
      
      const key = `${sport}|${leg.market}`;
      if (!buckets.has(key)) {
        buckets.set(key, { sport, market: leg.market, records: [] });
      }
      buckets.get(key)!.records.push({
        modelProb,
        outcome: leg.outcome,
        clvPercent,
        beatClosing,
        decimalOdds,
      });
    }
  }
  
  const results: SportMarketCalibration[] = [];
  
  for (const [key, data] of buckets) {
    if (data.records.length < config.minSampleForCalibration) continue;
    
    // Create probability buckets (5% increments)
    const bucketMap = new Map<string, Array<{
      modelProb: number;
      outcome: 'won' | 'lost' | 'push';
      clvPercent: number | null;
      beatClosing: boolean | null;
      decimalOdds: number | null;
    }>>();
    for (const r of data.records) {
      const bucketKey = `${Math.floor(r.modelProb * 100 / 5) * 5}-${Math.floor(r.modelProb * 100 / 5) * 5 + 5}%`;
      if (!bucketMap.has(bucketKey)) {
        bucketMap.set(bucketKey, []);
      }
      bucketMap.get(bucketKey)!.push(r);
    }
    
    const bucketsList: CalibrationBucket[] = [];
    for (const [bucketName, records] of bucketMap) {
      if (records.length < 5) continue; // Need minimum per bucket
      
      const wins = records.filter((r: { outcome: 'won' | 'lost' | 'push' }) => r.outcome === 'won').length;
      const winRate = wins / records.length;
      const avgModelProb = records.reduce((sum: number, r: { modelProb: number }) => sum + r.modelProb, 0) / records.length;
      const calibrationError = winRate - avgModelProb;
      
      // Brier score: mean squared error of probability forecasts
      const brierScore = records.reduce((sum: number, r: { modelProb: number; outcome: 'won' | 'lost' | 'push' }) => {
        const actual = r.outcome === 'won' ? 1 : 0;
        return sum + Math.pow(r.modelProb - actual, 2);
      }, 0) / records.length;
      
      // ROI assuming flat 1 unit bets at closing odds.
      // Legs without captured closing odds have no price — exclude them from
      // ROI instead of booking wins as -1 unit (decimalOdds would be 0).
      const pricedRecords = records.filter((r): r is typeof r & { decimalOdds: number; clvPercent: number; beatClosing: boolean } => r.decimalOdds != null && r.clvPercent != null && r.beatClosing != null);
      const roi = pricedRecords.length
        ? pricedRecords.reduce((sum: number, r: { outcome: 'won' | 'lost' | 'push'; decimalOdds: number }) => {
            if (r.outcome === 'won') return sum + (r.decimalOdds - 1);
            return sum - 1;
          }, 0) / pricedRecords.length * 100
        : 0;
      
      const clvBeats = pricedRecords.filter(r => r.beatClosing).length;
      const clvBeatRate = pricedRecords.length ? clvBeats / pricedRecords.length * 100 : 0;
      const avgClvPercent = pricedRecords.length
        ? pricedRecords.reduce((sum, r) => sum + r.clvPercent, 0) / pricedRecords.length
        : 0;
      // Exact binomial interval: at bucket sizes this small the point estimate
      // alone would overstate precision. Pushes were already excluded upstream.
      const winRateCi = clopperPearsonInterval(wins, records.length, 0.95);
      const calibrationDistinguishable = avgModelProb < winRateCi.low || avgModelProb > winRateCi.high;
      
      const [minStr, maxStr] = bucketName.split('-');
      bucketsList.push({
        bucket: bucketName,
        predictedProbMin: parseInt(minStr) / 100,
        predictedProbMax: parseInt(maxStr.replace('%', '')) / 100,
        sampleSize: records.length,
        winRate,
        avgModelProb,
        calibrationError,
        brierScore,
        roi,
        clvSampleSize: pricedRecords.length,
        clvBeatRate,
        avgClvPercent,
        winRateCiLow: winRateCi.low,
        winRateCiHigh: winRateCi.high,
        calibrationDistinguishable,
      });
    }
    
    // Overall stats
    const totalWins = data.records.filter((r: { outcome: 'won' | 'lost' | 'push' }) => r.outcome === 'won').length;
    const overallWinRate = totalWins / data.records.length;
    const overallBrier = data.records.reduce((sum: number, r: { modelProb: number; outcome: 'won' | 'lost' | 'push' }) => {
      const actual = r.outcome === 'won' ? 1 : 0;
      return sum + Math.pow(r.modelProb - actual, 2);
    }, 0) / data.records.length;
    // Same pricing rule as bucket ROI: only legs with captured closing odds
    // count toward overall ROI (decimalOdds=0 legs would corrupt the math).
    const pricedRecords = data.records.filter((r): r is typeof r & { decimalOdds: number; clvPercent: number; beatClosing: boolean } => r.decimalOdds != null && r.clvPercent != null && r.beatClosing != null);
    const overallRoi = pricedRecords.length
      ? pricedRecords.reduce((sum: number, r: { outcome: 'won' | 'lost' | 'push'; decimalOdds: number }) => {
          if (r.outcome === 'won') return sum + (r.decimalOdds - 1);
          return sum - 1;
        }, 0) / pricedRecords.length * 100
      : 0;
    const overallClvBeats = pricedRecords.filter(r => r.beatClosing).length;
    const overallClvBeatRate = pricedRecords.length ? overallClvBeats / pricedRecords.length * 100 : 0;
    const avgCalError = bucketsList.length ? bucketsList.reduce((sum, b) => sum + Math.abs(b.calibrationError), 0) / bucketsList.length : 0;
    const overallWinRateCi = clopperPearsonInterval(totalWins, data.records.length, 0.95);
    const overallAvgClvPercent = pricedRecords.length
      ? pricedRecords.reduce((sum, r) => sum + r.clvPercent, 0) / pricedRecords.length
      : 0;
    
    results.push({
      sport: data.sport,
      market: data.market,
      buckets: bucketsList.sort((a, b) => a.predictedProbMin - b.predictedProbMin),
      overall: {
        totalSample: data.records.length,
        overallWinRate,
        overallBrier,
        overallRoi,
        overallClvSampleSize: pricedRecords.length,
        overallClvBeatRate,
        avgCalibrationError: avgCalError,
        overallWinRateCiLow: overallWinRateCi.low,
        overallWinRateCiHigh: overallWinRateCi.high,
        overallAvgClvPercent,
      },
    });
  }
  
  return results;
}

/** Convert American odds to decimal */
function americanToDecimal(american: number): number {
  return american > 0 ? american / 100 + 1 : 100 / Math.abs(american) + 1;
}

/** Run nightly CLV capture + calibration update (for cron) */
export async function runNightlyClvUpdate(config: ClvConfig = DEFAULT_CLV_CONFIG): Promise<{
  captured: number;
  calibration: SportMarketCalibration[];
  summary: string;
}> {
  console.log('[CLV] Starting nightly CLV capture...');
  const captured = await captureClosingLines(config);
  console.log(`[CLV] Captured closing lines for ${captured.length} legs`);
  
  console.log('[CLV] Computing calibration...');
  const calibration = await computeCalibration(config);
  console.log(`[CLV] Computed calibration for ${calibration.length} sport/market combos`);
  
  const summary = generateCalibrationSummary(calibration);
  
  return { captured: captured.length, calibration, summary };
}

/** Generate human-readable calibration summary */
function generateCalibrationSummary(calibration: SportMarketCalibration[]): string {
  if (!calibration.length) return 'No calibration data available (insufficient evaluated samples)';
  
  const lines = ['\n=== MODEL CALIBRATION REPORT ===' ];
  
  for (const cm of calibration) {
    lines.push(`\n${cm.sport.toUpperCase()} - ${cm.market}:`);
    lines.push(`  Sample: ${cm.overall.totalSample} | Win Rate: ${(cm.overall.overallWinRate * 100).toFixed(1)}% | Brier: ${cm.overall.overallBrier.toFixed(4)} | ROI: ${cm.overall.overallRoi.toFixed(1)}% | CLV Beat: ${cm.overall.overallClvBeatRate.toFixed(1)}% | Avg Cal Error: ${cm.overall.avgCalibrationError.toFixed(3)}`);
    
    for (const b of cm.buckets) {
      if (b.sampleSize < 10) continue;
      const calDir = b.calibrationError > 0 ? 'UNDER-confident' : 'OVER-confident';
      lines.push(`  ${b.bucket}: n=${b.sampleSize} | Win ${(b.winRate * 100).toFixed(1)}% vs Pred ${(b.avgModelProb * 100).toFixed(1)}% (${calDir} ${Math.abs(b.calibrationError * 100).toFixed(1)}pp) | ROI ${b.roi.toFixed(1)}% | CLV Beat ${b.clvBeatRate.toFixed(1)}%`);
    }
  }
  
  return lines.join('\n');
}

/** Get calibration data for a specific sport/market (for API/UI) */
export async function getCalibrationForDisplay(sport?: string, market?: string): Promise<SportMarketCalibration[]> {
  const all = await computeCalibration();
  return all.filter(c => 
    (!sport || c.sport === sport.toLowerCase()) &&
    (!market || c.market === market.toLowerCase())
  );
}