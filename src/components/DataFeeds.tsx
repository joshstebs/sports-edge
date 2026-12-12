import { useCallback, useEffect, useState } from 'react';
import {
  fetchFeedDiagnostics,
  type FeedDiagnostics,
  type ProviderHealth,
} from '../lib/api';
import { EmptyHint, Section, Skeleton, SportTag, Stat } from './ui/primitives';

const HEALTH_TONE: Record<ProviderHealth, string> = {
  ready: 'bg-edge/10 text-edge border-edge/25',
  degraded: 'bg-warn/10 text-warn border-warn/25',
  stale: 'bg-warn/10 text-warn border-warn/25',
  failing: 'bg-danger/10 text-danger border-danger/25',
  unconfigured: 'bg-panel2 text-frost2 border-line',
  'never-queried': 'bg-panel2 text-frost2 border-line',
};

const HEALTH_LABEL: Record<ProviderHealth, string> = {
  ready: 'live',
  degraded: 'degraded',
  stale: 'stale',
  failing: 'failing',
  unconfigured: 'not configured',
  'never-queried': 'not queried',
};

const REASON_LABELS: Record<string, string> = {
  noGameHistory: 'No usable recent game log',
  insufficientSample: 'Sample below minimum',
  insufficientCurrentSample: 'Too few current-season games',
  modelUnavailable: 'No valid model probability',
  belowConfidence: 'Below the confidence floor',
  duplicatePlayer: 'Second market for an already-selected player',
  injuryExcluded: 'Out or inactive on the injury report',
  negativeOrZeroEdge: 'No positive modeled edge at the offered price',
  missingOrStaleOdds: 'Missing or stale sportsbook odds',
};

function HealthPill({ health }: { health: ProviderHealth }) {
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide ${HEALTH_TONE[health]}`}>
      {HEALTH_LABEL[health]}
    </span>
  );
}

function when(iso: string | null): string {
  if (!iso) return 'never';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Data Feeds — the user-facing diagnostics dashboard.
 *
 * Answers, from live provider reads only: which games exist, whether player
 * statistics are reachable, which odds providers are configured and healthy,
 * whether prices are missing or stale, how many candidates were evaluated and
 * why the rest were rejected. Nothing here is estimated; an unreachable feed
 * reads as unreachable rather than being filled in.
 */
export default function DataFeeds({ initialData = null }: { initialData?: FeedDiagnostics | null } = {}) {
  const [data, setData] = useState<FeedDiagnostics | null>(initialData);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initialData);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback((initial: boolean) => {
    if (initial) setLoading(true); else setRefreshing(true);
    fetchFeedDiagnostics()
      .then((feeds) => { setData(feeds); setError(null); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Failed to load feed status'))
      .finally(() => { setLoading(false); setRefreshing(false); });
  }, []);

  useEffect(() => { if (!initialData) load(true); }, [load, initialData]);

  const totalGames = data?.games.reduce((sum, game) => sum + game.gameCount, 0) ?? 0;
  const totalPlayers = data?.playerStats.reduce((sum, row) => sum + row.rosterPlayers, 0) ?? 0;
  const reporting = data?.odds.reportingProviders ?? [];
  const reasons = Object.entries(data?.rejectionReasons ?? {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));

  return (
    <div className="mx-auto w-full max-w-6xl px-3 py-4 pb-24 sm:px-5 md:pb-8">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold tracking-tight text-head">Data Feeds</h2>
          <p className="text-[11px] text-muted">
            Live availability of games, player statistics and sportsbook odds. Values are observed, never estimated.
          </p>
        </div>
        <button
          type="button"
          onClick={() => load(false)}
          disabled={refreshing || loading}
          className="rounded-lg border border-line bg-panel px-3 py-2 text-[11px] font-semibold text-frost hover:bg-panel2 disabled:opacity-50"
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {loading && (
        <div className="space-y-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-40" />
          <Skeleton className="h-40" />
        </div>
      )}

      {error && !loading && (
        <div className="mb-4 rounded-xl border border-danger/30 bg-danger/5 p-4 text-sm text-danger">{error}</div>
      )}

      {data && !loading && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Scheduled games" value={String(totalGames)} sub={`across ${data.leagues.length} active leagues`} />
            <Stat label="Players observed" value={String(totalPlayers)} sub="from live rosters" />
            <Stat
              label="Odds reporting"
              value={reporting.length ? String(reporting.length) : '0'}
              sub={data.odds.missing ? 'no provider returned prices' : data.odds.stale ? 'stale prices' : 'prices fresh'}
              tone={data.odds.missing ? 'negative' : 'positive'}
            />
            <Stat
              label="Verified picks"
              value={String(data.candidates.verifiedRecommendations)}
              sub={`${data.candidates.researchCandidates} research candidates`}
            />
          </div>

          {data.notes.length > 0 && (
            <div className="space-y-2">
              {data.notes.map((note, index) => (
                <div key={index} className="rounded-lg border border-warn/25 bg-warn/5 p-3 text-[11px] leading-relaxed text-warn">
                  {note}
                </div>
              ))}
            </div>
          )}

          <Section title="Games by league">
            <div className="grid gap-3 sm:grid-cols-2">
              {data.games.map((game) => (
                <div key={game.league} className="rounded-xl border border-line/60 bg-card/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <SportTag sport={game.league} />
                      <span className="text-[11px] text-muted">{game.date}</span>
                    </div>
                    <span className="font-mono text-[11px] text-frost">{game.gameCount} game{game.gameCount === 1 ? '' : 's'}</span>
                  </div>
                  {game.error ? (
                    <p className="mt-2 text-[10px] text-danger">Feed error: {game.error}</p>
                  ) : game.games.length === 0 ? (
                    <p className="mt-2 text-[10px] text-muted">No scheduled games. Nothing invented.</p>
                  ) : (
                    <ul className="mt-2 space-y-1">
                      {game.games.slice(0, 6).map((row) => (
                        <li key={row.eventId} className="truncate text-[10px] text-frost2">{row.away} @ {row.home}</li>
                      ))}
                      {game.games.length > 6 && (
                        <li className="text-[10px] text-muted">+{game.games.length - 6} more</li>
                      )}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </Section>

          <Section title="Player statistics">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-[9px] uppercase tracking-wide text-frost2">
                  <tr>
                    <th className="py-1.5">League</th>
                    <th>Roster players</th>
                    <th>Stats feed</th>
                    <th>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {data.playerStats.map((row) => (
                    <tr key={row.league} className="border-t border-line/50">
                      <td className="py-1.5"><SportTag sport={row.league} /></td>
                      <td className="font-mono text-frost">{row.rosterPlayers}</td>
                      <td className={row.statsFeedAvailable ? 'text-edge' : 'text-warn'}>
                        {row.statsFeedAvailable ? 'reachable' : 'unavailable'}
                      </td>
                      <td className="font-mono text-[10px] text-muted">{row.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <Section title="Odds providers">
            {data.oddsProviders.length === 0 ? (
              <EmptyHint>No odds provider has been observed in this process yet.</EmptyHint>
            ) : (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {data.oddsProviders.map((provider) => (
                  <div key={provider.id} className="rounded-xl border border-line/60 bg-card/50 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[12px] font-semibold text-head">{provider.label}</p>
                      <HealthPill health={provider.health} />
                    </div>
                    <div className="mt-2 space-y-1 text-[10px] text-muted">
                      <p><span className="text-frost2">Last success:</span> {when(provider.lastSuccessAt)}</p>
                      <p><span className="text-frost2">Last failure:</span> {when(provider.lastFailureAt)}</p>
                      <p><span className="text-frost2">Props:</span> {provider.coversProps ? 'covered' : 'game lines only'}</p>
                      {provider.quotaRemaining != null && (
                        <p><span className="text-frost2">Quota:</span> {provider.quotaRemaining} remaining</p>
                      )}
                      {provider.lastError && (
                        <p className="text-danger" title={provider.lastError}>Error: {provider.lastError}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-3 text-[10px] leading-relaxed text-frost2">{data.odds.note}</p>
          </Section>

          <Section title="Candidates evaluated">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="Evaluated" value={String(data.candidates.evaluated)} sub="model evaluations" />
              <Stat label="Verified" value={String(data.candidates.verifiedRecommendations)} tone="positive" sub="with positive edge" />
              <Stat label="Research" value={String(data.candidates.researchCandidates)} sub="no verified edge" />
              <Stat label="Rejected" value={String(data.candidates.rejected)} tone="negative" sub="failed a gate" />
            </div>
            {data.lastScreenRuns.length === 0 && (
              <p className="mt-3 text-[10px] text-muted">
                No screener run has been observed in this process. Ask SportsEdge for picks to populate this panel.
              </p>
            )}
          </Section>

          <Section title="Rejection reasons">
            {reasons.length === 0 ? (
              <EmptyHint>No rejections recorded yet.</EmptyHint>
            ) : (
              <div className="space-y-2">
                {reasons.map(([key, count]) => (
                  <div key={key} className="flex items-center justify-between gap-2 rounded-lg border border-line/50 bg-panel/40 px-3 py-2">
                    <span className="text-[11px] text-frost2">{REASON_LABELS[key] ?? key}</span>
                    <span className="font-mono text-[11px] text-frost">{count}</span>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Last screener runs">
              {data.lastScreenRuns.length === 0 ? (
                <EmptyHint>No screener run observed yet.</EmptyHint>
              ) : (
                <div className="space-y-2">
                  {data.lastScreenRuns.map((run) => (
                    <div key={`${run.league}-${run.date}`} className="rounded-lg border border-line/50 bg-panel/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <SportTag sport={run.league} />
                          <span className="text-[10px] text-muted">{run.date}</span>
                        </div>
                        <span className={`text-[10px] font-semibold ${run.priceProviderAvailable ? 'text-edge' : 'text-warn'}`}>
                          {run.priceProviderAvailable ? 'odds live' : 'no odds'}
                        </span>
                      </div>
                      <p className="mt-1 text-[10px] text-frost2">
                        {run.modelEvaluations} evaluated · {run.verifiedCandidates} verified · {run.researchCandidates} research
                      </p>
                      {!run.priceProviderAvailable && run.priceProviderReason && (
                        <p className="mt-0.5 text-[10px] text-warn">Odds unavailable: {run.priceProviderReason}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Section>

            <Section title="Provider errors & quota">
              {data.providerErrors.length === 0 && data.quota.length === 0 ? (
                <EmptyHint>No provider errors or quota limits observed.</EmptyHint>
              ) : (
                <div className="space-y-2">
                  {data.providerErrors.map((row, index) => (
                    <div key={`${row.provider}-${index}`} className="rounded-lg border border-danger/25 bg-danger/5 p-2.5 text-[10px] text-danger">
                      <span className="font-semibold">{row.provider}</span> · {when(row.at)} — {row.error}
                    </div>
                  ))}
                  {data.quota.map((row) => (
                    <div key={`quota-${row.provider}`} className="rounded-lg border border-line/50 bg-panel/40 p-2.5 text-[10px] text-frost2">
                      <span className="font-semibold text-frost">{row.provider}</span>
                      {row.remaining != null ? ` · ${row.remaining} requests remaining` : ''}
                      {row.note ? ` · ${row.note}` : ''}
                    </div>
                  ))}
                </div>
              )}
            </Section>
          </div>

          <p className="text-[10px] leading-relaxed text-frost2/70">
            Snapshot {new Date(data.generatedAt).toLocaleString()} · storage {data.storage.backend}
            {data.storage.durable ? ' (durable)' : ' (not durable)'} · LLM{' '}
            {data.llm.configured ? `${data.llm.provider ?? 'configured'} · ${data.llm.model ?? ''}` : 'not configured'}.
            Research candidates never enter slips, verified prediction logs, performance ledgers or stake sizing.
          </p>
        </div>
      )}
    </div>
  );
}
