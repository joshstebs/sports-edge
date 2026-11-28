export interface HealthInfo {
  ok: boolean;
  llmConfigured?: boolean;
  llmProvider?: string | null;
  sources?: Record<string, unknown>;
  version?: string;
}

export interface LedgerSourceStatus {
  available?: boolean;
  backend?: string;
  durable?: boolean;
}

export function ledgerSourceStatus(info: HealthInfo | null | undefined): LedgerSourceStatus | null {
  const ledger = info?.sources?.ledger;
  return ledger && typeof ledger === 'object' ? ledger as LedgerSourceStatus : null;
}

/**
 * User-facing explanation when durable results storage is missing (for example
 * a Vercel preview without Upstash). Never claims picks were saved.
 */
export function storageNoticeForHealth(info: HealthInfo | null | undefined): string | null {
  const ledger = ledgerSourceStatus(info);
  if (!ledger) return null;
  if (ledger.available !== false && ledger.durable !== false) return null;
  return 'Results storage is not configured on this deployment. Picks stay in this browser and are not saved to the results ledger.';
}

export async function fetchHealth(): Promise<HealthInfo> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/health`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Health check returned HTTP ${res.status}`);
  return (await res.json()) as HealthInfo;
}

export interface SaveLedgerResponse {
  ok: boolean;
  duplicate?: boolean;
  added?: number;
  picks?: unknown[];
  summary?: unknown;
}

export interface LedgerPick {
  id: string;
  createdAt: string;
  eventDate?: string | null;
  eventId?: string | null;
  sport?: string | null;
  game?: string | null;
  selection: string;
  market?: string | null;
  line?: string | number | null;
  /** American odds captured at save time. */
  odds?: number | null;
  justification?: string | null;
  risk?: string | null;
  correlation?: string | null;
  confidence?: number | null;
  status: 'pending' | 'won' | 'lost' | 'push';
  settledAt?: string | null;
  settlementSource?: 'manual' | 'prediction-evaluator' | null;
}

export interface LedgerResponse {
  picks: LedgerPick[];
  summary?: unknown;
}

export async function fetchLedger(): Promise<LedgerResponse> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/ledger`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as
    | (Partial<LedgerResponse> & { error?: string })
    | null;
  if (!res.ok || !Array.isArray(payload?.picks)) {
    throw new Error(payload?.error || `Could not load tracked bets (HTTP ${res.status})`);
  }
  return payload as LedgerResponse;
}

export async function saveLedgerTicket(
  legs: readonly unknown[],
  idempotencyKey: string,
): Promise<SaveLedgerResponse> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/ledger`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ legs, idempotencyKey }),
  });
  const payload = (await res.json().catch(() => null)) as
    | (Partial<SaveLedgerResponse> & { error?: string })
    | null;
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Could not track bet (HTTP ${res.status})`);
  }
  return payload as SaveLedgerResponse;
}

export interface PerformanceBand {
  band: string;
  range: string;
  n: number;
  won: number;
  lost: number;
  pushes: number;
  hitRate: number | null;
  netUnits: number;
  priced: number;
}

export function displayPropMarket(value: string): string {
  const labels: Record<string, string> = {
    hits: 'Hits', totalBases: 'Total Bases', homeRuns: 'Home Runs', rbi: 'RBIs', runs: 'Runs',
    strikeouts: 'Strikeouts', outsRecorded: 'Outs Recorded', passingYards: 'Passing Yards',
    passingTouchdowns: 'Passing Touchdowns', rushingYards: 'Rushing Yards',
    rushingAttempts: 'Rushing Attempts', receivingYards: 'Receiving Yards',
    receptions: 'Receptions', receivingTargets: 'Receiving Targets',
    rushingReceivingYards: 'Rushing + Receiving Yards', touchdowns: 'Anytime Touchdowns',
    points: 'Points', rebounds: 'Rebounds', assists: 'Assists', threePointersMade: '3-Pointers',
    pointsReboundsAssists: 'Points + Rebounds + Assists',
    shotsOnGoal: 'Shots on Goal', hockeyPoints: 'Hockey Points', saves: 'Saves', goals: 'Goals',
  };
  return labels[value] ?? value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

export interface TopEdgePick {
  line?: string | number | null;
  predictionId: string;
  sport: string;
  matchup: string;
  selection: string;
  market: string;
  eventDate: string | null;
  recommendedAt: string;
  confidence: number;
  odds: number | null;
  impliedProbability: number | null;
  edgePct: number | null;
  model: string;
  source: string | null;
  /** Sample size behind the model probability, when the model reported one. */
  modelSampleSize?: number | null;
  /** Availability-gate note persisted at logging time (null = fully verified). */
  lineupStatus?: string | null;
}

export interface CalibrationDiagnostic {
  graded: number;
  averageConfidence: number | null;
  hitRate: number | null;
  gapPct: number | null;
  status: 'insufficient-data' | 'well-calibrated' | 'overconfident' | 'underconfident';
}

export interface ClvSummary {
  eligiblePriced: number;
  tracked: number;
  coveragePct: number | null;
  averagePriceEdgePct: number | null;
  averageImpliedMovePct: number | null;
  positiveClv: number;
  negativeClv: number;
  note: string;
}

export interface PerformanceSummary {
  storage: { backend: string; durable: boolean };
  generatedAt: string;
  overall: {
    graded: number; wins: number; losses: number; pushes: number;
    winRate: number | null; roiPct: number | null; units: number | null;
    brierScore: number | null; priced: number;
  };
  last7: { graded: number; winRate: number | null; roiPct: number | null };
  last30: { graded: number; winRate: number | null; roiPct: number | null };
  bySport: Array<{ sport: string; graded: number; winRate: number | null; roiPct: number | null }>;
  byMarket: Array<{ market: string; graded: number; winRate: number | null; roiPct: number | null }>;
  byConfidence: PerformanceBand[];
  models: Array<{ model: string; graded: number; winRate: number | null; roiPct: number | null }>;
  recent: Array<{
    predictionId: string; sport: string; matchup: string; betType: string;
    gradedAt: string | null; outcome: string; selection: string;
  }>;
  learning: unknown | null;
  insights: {
    topEdges: TopEdgePick[];
    calibration: CalibrationDiagnostic;
    clv: ClvSummary;
  };
}

export interface SportInfo {
  code: string;
  name: string;
  status: 'live' | 'planned';
  supportedMarkets: string[];
  inputs: string[];
  playerProps: boolean;
}

export async function fetchPerformance(): Promise<{ performance: PerformanceSummary; sports: SportInfo[] }> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/predictions/performance`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Performance data unavailable (HTTP ${res.status})`);
  return (await res.json()) as { performance: PerformanceSummary; sports: SportInfo[] };
}

export async function fetchSports(): Promise<SportInfo[]> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/sports`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Sports registry unavailable (HTTP ${res.status})`);
  const payload = (await res.json()) as { sports: SportInfo[] };
  return payload.sports;
}

export interface ProviderDiagnostic {
  id: string;
  label: string;
  status: 'ready' | 'fallback' | 'unavailable';
  configured: boolean;
  primaryFor: string[];
  fallback?: string | null;
  quota?: unknown;
  cacheTtl: string;
  source: string;
  note: string;
}

export interface DriftAlert {
  severity: 'info' | 'warning' | 'critical';
  scope: string;
  message: string;
  sampleSize?: number;
}

export interface DiagnosticsSnapshot {
  generatedAt: string;
  storage: { backend: string; durable: boolean };
  llm: { configured: boolean; provider: string | null; model: string | null };
  cron: { configured: boolean; schedule: string; timezone: string };
  providers: ProviderDiagnostic[];
  cachePolicy: Array<{ data: string; ttl: string; rationale: string }>;
  sourcePolicy: Record<string, string[]>;
  driftAlerts: DriftAlert[];
}

export async function fetchDiagnostics(): Promise<DiagnosticsSnapshot> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/predictions/diagnostics`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as { diagnostics?: DiagnosticsSnapshot; error?: string } | null;
  if (!res.ok || !payload?.diagnostics) {
    throw new Error(payload?.error || `Diagnostics unavailable (HTTP ${res.status})`);
  }
  return payload.diagnostics;
}

export type ProviderHealth = 'ready' | 'degraded' | 'stale' | 'failing' | 'unconfigured' | 'never-queried';

export interface FeedDiagnostics {
  generatedAt: string;
  leagues: string[];
  games: Array<{
    league: string;
    date: string;
    available: boolean;
    gameCount: number;
    games: Array<{ eventId: string; date: string; away: string; home: string }>;
    error: string | null;
  }>;
  playerStats: Array<{
    league: string;
    rosterPlayers: number;
    statsFeedAvailable: boolean;
    source: string;
    error: string | null;
  }>;
  oddsProviders: Array<{
    id: string;
    label: string;
    configured: boolean;
    health: ProviderHealth;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastError: string | null;
    quotaRemaining: number | null;
    coversProps: boolean;
  }>;
  odds: { missing: boolean; stale: boolean; note: string; reportingProviders: string[] };
  lastScreenRuns: Array<{
    league: string;
    date: string;
    at: string;
    modelEvaluations: number;
    qualifiedCandidates: number;
    verifiedCandidates: number;
    researchCandidates: number;
    priceProviderAvailable: boolean;
    priceProviderReason: string | null;
    gates: Record<string, number | undefined>;
  }>;
  candidates: {
    evaluated: number;
    verifiedRecommendations: number;
    researchCandidates: number;
    rejected: number;
  };
  rejectionReasons: Record<string, number>;
  providerErrors: Array<{ provider: string; at: string; error: string }>;
  quota: Array<{ provider: string; remaining: number | null; note: string | null }>;
  llm: { configured: boolean; provider: string | null; model: string | null };
  storage: { backend: string; durable: boolean };
  notes: string[];
}

export async function fetchFeedDiagnostics(date?: string): Promise<FeedDiagnostics> {
  const query = date ? `?date=${encodeURIComponent(date)}` : '';
  const res = await fetch(`${import.meta.env.BASE_URL}api/predictions/diagnostics/feeds${query}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as { feeds?: FeedDiagnostics; error?: string } | null;
  if (!res.ok || !payload?.feeds) {
    throw new Error(payload?.error || `Feed diagnostics unavailable (HTTP ${res.status})`);
  }
  return payload.feeds;
}

export async function downloadPredictionCsv(): Promise<void> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/predictions/export.csv`, {
    credentials: 'same-origin',
    headers: { Accept: 'text/csv' },
  });
  if (!res.ok) throw new Error(`Prediction export unavailable (HTTP ${res.status})`);
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = `sportsedge-predictions-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(href);
}

export interface CalibrationBucket {
  bucket: string;
  predictedProbMin: number;
  predictedProbMax: number;
  sampleSize: number;
  winRate: number;
  avgModelProb: number;
  calibrationError: number;
  brierScore: number;
  roi: number;
  clvBeatRate: number;
  avgClvPercent: number;
  /** 95% Clopper-Pearson interval for winRate. */
  winRateCiLow: number;
  winRateCiHigh: number;
  /** False when avgModelProb sits inside the win-rate interval (within noise). */
  calibrationDistinguishable: boolean;
}

/** Mirrors server/src/lib/clvTracker.ts SportMarketCalibration (GET /api/calibration rows). */
export interface SportMarketCalibration {
  sport: string;
  market: string;
  buckets: CalibrationBucket[];
  overall: {
    totalSample: number;
    overallWinRate: number;
    overallBrier: number;
    overallRoi: number;
    overallClvBeatRate: number;
    avgCalibrationError: number;
    /** 95% Clopper-Pearson interval for overallWinRate. */
    overallWinRateCiLow: number;
    overallWinRateCiHigh: number;
    /** Mean CLV across all evaluated legs (0 when no closing line was captured). */
    overallAvgClvPercent?: number | null;
  };
}

export interface CalibrationResponse {
  success: boolean;
  calibration: SportMarketCalibration[];
}

/** GET /api/calibration — model calibration report, optionally filtered by sport. */
export async function fetchCalibration(sport?: string): Promise<CalibrationResponse> {
  const params = sport ? `?sport=${encodeURIComponent(sport)}` : '';
  const res = await fetch(`${import.meta.env.BASE_URL}api/calibration${params}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as
    | (Partial<CalibrationResponse> & { error?: string })
    | null;
  if (!res.ok || !payload || !Array.isArray(payload.calibration)) {
    throw new Error(payload?.error || `Calibration data unavailable (HTTP ${res.status})`);
  }
  return payload as CalibrationResponse;
}

export interface PlayerProfile {
  id: string;
  name: string;
  teamId: string;
  teamName: string;
  teamAbbreviation: string;
  position: string | null;
  headshotUrl: string | null;
}

export interface PlayerProfileResponse {
  available: boolean;
  source: string;
  checkedAt: string;
  player?: PlayerProfile;
  reason?: string;
}

export async function fetchPlayerProfile(sport: string, name: string): Promise<PlayerProfileResponse> {
  const params = new URLSearchParams({ sport, name });
  const res = await fetch(`${import.meta.env.BASE_URL}api/player-profile?${params.toString()}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as PlayerProfileResponse | null;
  if (!res.ok || !payload) throw new Error(payload?.reason || `Player profile unavailable (HTTP ${res.status})`);
  return payload;
}

export interface PlayerResearchObservation {
  date: string | null;
  value: number;
  opponent: string | null;
  result: string | null;
  gameId: string | null;
}

export interface PlayerResearchResponse {
  available: boolean;
  source?: string;
  sport?: string;
  player?: string;
  playerId?: string;
  team?: string;
  position?: string;
  market?: string;
  season?: string | null;
  observations?: PlayerResearchObservation[];
  reason?: string;
}

export async function fetchPlayerResearch(
  sport: string,
  name: string,
  market: string,
  limit = 10,
): Promise<PlayerResearchResponse> {
  const params = new URLSearchParams({ sport, name, market, limit: String(limit) });
  const res = await fetch(`${import.meta.env.BASE_URL}api/player-research?${params.toString()}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as PlayerResearchResponse | null;
  if (!payload) throw new Error(`Player research unavailable (HTTP ${res.status})`);
  if (!res.ok && res.status !== 404) throw new Error(payload.reason || `Player research unavailable (HTTP ${res.status})`);
  return payload;
}

export interface InjuryEntry {
  playerName: string;
  team: string | null;
  position: string | null;
  designation: string;
  designationRaw: string;
  unavailable: boolean;
  injury: string | null;
  detail: string | null;
  shortComment: string | null;
  changedAt: string | null;
  source: string;
}

export interface InjuryReportPayload {
  available: boolean;
  sport?: string;
  checkedAt?: string;
  sources?: string[];
  unavailable?: Array<{ source: string; reason: string }>;
  count?: number;
  entries?: InjuryEntry[];
  reason?: string;
  error?: string;
}

export async function fetchInjuries(sport: string, player?: string): Promise<InjuryReportPayload> {
  const params = new URLSearchParams({ sport: sport.toLowerCase() });
  if (player?.trim()) params.set('player', player.trim());
  const res = await fetch(`${import.meta.env.BASE_URL}api/stats/injuries?${params.toString()}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => null)) as InjuryReportPayload | null;
  if (!payload) throw new Error(`Injury report unavailable (HTTP ${res.status})`);
  if (!res.ok && res.status !== 503) {
    throw new Error(payload.reason || payload.error || `Injury report unavailable (HTTP ${res.status})`);
  }
  return payload;
}
