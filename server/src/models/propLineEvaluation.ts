import { buildPlayerPropModel, type HistoricalObservation, type ModelSport, type PlayerPropModelResult, type ModelSide } from './playerPropModel.js';

export interface PropLineEvaluationInput {
  sport: ModelSport;
  market: string;
  line: number;
  observations: HistoricalObservation[];
  source: string;
  calibration?: { n: number; averageConfidence: number | null; hitRate: number } | null;
  oddsOver?: number | null;
  oddsUnder?: number | null;
  requestedSide?: ModelSide | null;
}

export interface PropLineEvaluation {
  chosen: PlayerPropModelResult | null;
  over: PlayerPropModelResult | null;
  under: PlayerPropModelResult | null;
  edgeOver: number | null;
  edgeUnder: number | null;
}

function usable(model: PlayerPropModelResult | null): model is PlayerPropModelResult {
  return Boolean(model?.available && model.probability != null);
}

/**
 * Re-score both sides at the exact displayed sportsbook line. When no side
 * was requested, only a side with positive expected value may be chosen. If
 * both priced sides have zero or negative edge, no selection is returned: a
 * forced negative-edge pick is not a recommendation. Unpriced sides (no
 * sportsbook offer) are evaluated on probability for research use only, so a
 * genuine offer is always preferred over a model-derived screening line.
 */
export function evaluatePropLine(input: PropLineEvaluationInput): PropLineEvaluation {
  const over = buildPlayerPropModel({
    sport: input.sport, market: input.market, side: 'over', line: input.line,
    observations: input.observations, source: input.source, calibration: input.calibration,
    americanOdds: input.oddsOver ?? null,
  });
  const under = buildPlayerPropModel({
    sport: input.sport, market: input.market, side: 'under', line: input.line,
    observations: input.observations, source: input.source, calibration: input.calibration,
    americanOdds: input.oddsUnder ?? null,
  });
  const options = [over, under].filter(usable);
  if (!options.length) return { chosen: null, over: null, under: null, edgeOver: null, edgeUnder: null };
  let chosen: PlayerPropModelResult | null = null;
  if (input.requestedSide) {
    // An explicit side request is still bounded by value when a price exists.
    // An unpriced side has no edge to reject, so it remains a research choice.
    const explicit = input.requestedSide === 'over' ? (usable(over) ? over : null) : (usable(under) ? under : null);
    chosen = explicit && (explicit.estimatedEdge == null || explicit.estimatedEdge > 0) ? explicit : null;
  } else {
    const priced = options.filter((row) => row.side === 'over' ? input.oddsOver != null : input.oddsUnder != null);
    const pool = priced.length ? priced : options;
    const positiveValue = pool.filter((row) => row.estimatedEdge != null && row.estimatedEdge > 0);
    // No positive edge: unpriced rows may still be researched, but a priced row
    // at zero/negative value is never forced into a recommendation.
    const selectable = positiveValue.length
      ? positiveValue
      : pool.filter((row) => row.estimatedEdge == null);
    const ranked = [...selectable].sort((a, b) =>
      (b.estimatedEdge ?? -Infinity) - (a.estimatedEdge ?? -Infinity)
      || (b.probability ?? 0) - (a.probability ?? 0)
    );
    chosen = ranked[0] ?? null;
  }
  return {
    chosen,
    over: usable(over) ? over : null,
    under: usable(under) ? under : null,
    edgeOver: usable(over) && over.estimatedEdge != null ? over.estimatedEdge : null,
    edgeUnder: usable(under) && under.estimatedEdge != null ? under.estimatedEdge : null,
  };
}
