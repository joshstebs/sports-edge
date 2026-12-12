// Screen-run telemetry for the diagnostics dashboard.
//
// Kept intentionally dependency-free: the screener imports this on every run,
// so it must not pull in the LLM client (which imports the tool registry, which
// imports the screener — a cycle). The dashboard reads it via feedDiagnostics.

export type ScreenRunLeague = 'mlb' | 'nhl' | 'nba' | 'nfl';

export interface ScreenRunSummary {
  league: ScreenRunLeague;
  date: string;
  at: string;
  modelEvaluations: number;
  qualifiedCandidates: number;
  verifiedCandidates: number;
  researchCandidates: number;
  priceProviderAvailable: boolean;
  priceProviderReason: string | null;
  gates: Record<string, number | undefined>;
}

const lastRuns = new Map<ScreenRunLeague, ScreenRunSummary>();

export function recordScreenRun(summary: Omit<ScreenRunSummary, 'at'>): void {
  lastRuns.set(summary.league, { ...summary, at: new Date().toISOString() });
}

export function recentScreenRuns(): ScreenRunSummary[] {
  return [...lastRuns.values()].sort((a, b) => a.league.localeCompare(b.league));
}

/** Test-only reset. */
export function resetScreenRuns(): void {
  lastRuns.clear();
}
