/**
 * Slip guard: the one place that decides whether a set of legs may become a slip.
 *
 * It converts SportsEdge's loose leg shapes (candidate legs, renderer sgp legs,
 * pooled chat legs) into the canonical shape used by
 * `lib/analytics/correlation.ts`, then reports three things:
 *
 *   1. duplicates  - the same player/market/side appears twice;
 *   2. opposing    - opposite sides of the same player/market ("over" and
 *                    "under" cannot both win);
 *   3. correlation - same-game legs that share a driver, with Frechet bounds on
 *                    the true joint probability instead of an invented rho.
 *
 * It deliberately does not price anything. A correlated same-game parlay is a
 * priced product at the sportsbook, not a value opportunity, and the old
 * "favorable" label encouraged exactly the wrong conclusion.
 */

import {
  parlayCorrelationReport,
  type DependencyKind,
  type ParlayCorrelationReport,
} from './analytics/correlation.js';
import { clampProbability } from './analytics/numeric.js';

export interface GuardLegInput {
  id?: string | null;
  eventId?: string | null;
  event_id?: string | null;
  gamePk?: string | number | null;
  game_id?: string | null;
  sport?: string | null;
  market?: string | null;
  side?: string | null;
  probability?: number | null;
  confidence?: number | null;
  model_probability?: number | null;
  playerName?: string | null;
  player_name?: string | null;
  playerId?: string | null;
  player_id?: string | null;
  team?: string | null;
  selection?: string | null;
  leg_name?: string | null;
}

export interface GuardedPair {
  /** Indices into the input array. */
  a: number;
  b: number;
  kind: DependencyKind;
  direction: -1 | 0 | 1;
  reason: string;
}

export interface LegGuardResult {
  report: ParlayCorrelationReport;
  /** True when the slip must not be offered at all. */
  blocked: boolean;
  duplicates: number[];
  opposing: number[];
  /** Indices of legs involved in a recognised dependency (not independent). */
  correlated: number[];
  pairs: GuardedPair[];
  requiresCorrelationPricing: boolean;
  explanation: string;
}

const MARKET_ALIASES: Record<string, string> = {
  passyards: 'passingyards',
  passingyds: 'passingyards',
  passyds: 'passingyards',
  proppassyards: 'passingyards',
  rushyards: 'rushingyards',
  rushingyds: 'rushingyards',
  rushyds: 'rushingyards',
  receivingyds: 'receivingyards',
  recyards: 'receivingyards',
  receiving: 'receptions',
  recs: 'receptions',
  totalbase: 'totalbases',
  tb: 'totalbases',
  hr: 'homeruns',
  home: 'homeruns',
  rbi: 'rbis',
  sog: 'shotsongoal',
  shots: 'shotsongoal',
  shotsongoal: 'shotsongoal',
  pts: 'points',
  points: 'points',
  reb: 'rebounds',
  rebounds: 'rebounds',
  ast: 'assists',
  assists: 'assists',
  threes: 'threesmade',
  threepointers: 'threesmade',
  threesmade: 'threesmade',
  goals: 'goals',
};

/** Canonical market name so "player_pass_yards", "passingYards" and "Pass Yds" agree. */
export function canonicalMarket(value: unknown): string {
  const raw = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  const stripped = raw.replace(/^(player|team|game)/, '');
  return MARKET_ALIASES[stripped] ?? stripped;
}

function canonicalName(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function legEventId(leg: GuardLegInput, index: number): string {
  const explicit = leg.eventId ?? leg.event_id ?? leg.game_id ?? leg.gamePk;
  if (explicit != null && String(explicit).trim() !== '') return String(explicit);
  // No event id: treat the leg as its own game so a missing field can never
  // manufacture a "same-game" correlation warning.
  return `unknown-event-${index}`;
}

function legProbability(leg: GuardLegInput): number {
  const raw = leg.probability ?? leg.confidence ?? leg.model_probability;
  const parsed = Number(String(raw ?? '').replace('%', '').trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return 0.5;
  const probability = parsed > 1 ? parsed / 100 : parsed;
  return clampProbability(probability);
}

function legEntity(leg: GuardLegInput): string {
  const player = leg.playerId ?? leg.player_id ?? leg.playerName ?? leg.player_name;
  if (player != null && String(player).trim() !== '') return `p:${canonicalName(player)}`;
  const team = leg.team;
  if (team != null && String(team).trim() !== '') return `t:${canonicalName(team)}`;
  return `x:${canonicalName(leg.selection ?? leg.leg_name)}`;
}

function legSide(leg: GuardLegInput): 'over' | 'under' {
  return String(leg.side ?? '').toLowerCase() === 'under' ? 'under' : 'over';
}

/**
 * Blocking check that does not depend on event grouping: the same entity and
 * market twice is a duplicate (same side) or a contradiction (opposite sides),
 * whichever slate it appears on.
 */
function blockingPairs(legs: readonly GuardLegInput[]): { duplicates: number[]; opposing: number[] } {
  const duplicates: number[] = [];
  const opposing: number[] = [];
  const seen = new Map<string, { index: number; side: 'over' | 'under' }>();
  legs.forEach((leg, index) => {
    const market = canonicalMarket(leg.market);
    if (!market) return;
    // Scope to the event so the same name in two different games is not a
    // duplicate. A leg with no event id uses a wildcard, so missing data still
    // cannot smuggle the same selection in twice.
    const explicitEvent = leg.eventId ?? leg.event_id ?? leg.game_id ?? leg.gamePk;
    const eventPart = explicitEvent != null && String(explicitEvent).trim() !== ''
      ? canonicalName(explicitEvent)
      : '*';
    const key = `${eventPart}|${legEntity(leg)}|${market}`;
    const previous = seen.get(key);
    if (!previous) {
      seen.set(key, { index, side: legSide(leg) });
      return;
    }
    if (previous.side === legSide(leg)) {
      if (!duplicates.includes(previous.index)) duplicates.push(previous.index);
      duplicates.push(index);
    } else {
      if (!opposing.includes(previous.index)) opposing.push(previous.index);
      opposing.push(index);
    }
  });
  return { duplicates, opposing };
}

/**
 * Guard a set of legs. `blocked` means the slip must not be shown; `correlated`
 * means it may be shown but its combined probability is an independent-product
 * assumption, not a priced truth.
 */
export function guardLegs(legs: readonly GuardLegInput[]): LegGuardResult {
  const input = Array.isArray(legs) ? legs : [];
  const parlayLegs = input.map((leg, index) => {
    const playerId = leg.playerId ?? leg.player_id ?? leg.playerName ?? leg.player_name ?? null;
    const entity = legEntity(leg);
    return {
      id: `leg-${index}`,
      eventId: legEventId(leg, index),
      sport: String(leg.sport ?? '').toLowerCase(),
      market: canonicalMarket(leg.market),
      side: legSide(leg),
      probability: legProbability(leg),
      ...(entity.startsWith('p:') ? { playerId: String(playerId ?? entity) } : {}),
      ...(leg.team ? { team: String(leg.team) } : {}),
    };
  });

  const report = parlayCorrelationReport(parlayLegs);
  const { duplicates, opposing } = blockingPairs(input);

  const pairs: GuardedPair[] = report.pairs
    .map((pair) => {
      const a = Number(String(pair.legA).replace('leg-', ''));
      const b = Number(String(pair.legB).replace('leg-', ''));
      return { a, b, kind: pair.kind, direction: pair.direction, reason: pair.reason };
    })
    .filter((pair) => Number.isInteger(pair.a) && Number.isInteger(pair.b));

  const correlated = [...new Set(
    pairs
      .filter((pair) => pair.kind !== 'independent' && pair.kind !== 'duplicate' && pair.kind !== 'opposing')
      .flatMap((pair) => [pair.a, pair.b]),
  )].sort((x, y) => x - y);

  const blocked = duplicates.length > 0 || opposing.length > 0;
  const blockingReasons: string[] = [];
  if (duplicates.length > 0) {
    const names = [...new Set(duplicates.map((index) => describeLeg(input[index])))];
    blockingReasons.push(`the same selection appears more than once (${names.join('; ')})`);
  }
  if (opposing.length > 0) {
    const names = [...new Set(opposing.map((index) => describeLeg(input[index])))];
    blockingReasons.push(`opposite sides of the same market are present (${names.join('; ')})`);
  }

  const explanation = blocked
    ? `This slip cannot be built: ${blockingReasons.join(', and ')}. A parlay with duplicate or contradictory legs is not a valid bet.`
    : report.level === 'warning'
      ? 'At least one pair of legs is correlated. The combined probability shown assumes independence, and sportsbooks price same-game correlation into the odds, so no extra edge is implied.'
      : report.level === 'info'
        ? 'Some legs share a driver and tend to move together, so the independent product is approximate.'
        : 'Legs are independent or structurally unrelated.';

  return {
    report,
    blocked,
    duplicates,
    opposing,
    correlated,
    pairs,
    requiresCorrelationPricing: report.requiresCorrelationPricing,
    explanation,
  };
}

function describeLeg(leg: GuardLegInput | undefined): string {
  if (!leg) return 'unknown leg';
  const subject = String(leg.playerName ?? leg.player_name ?? leg.team ?? leg.selection ?? 'selection').trim();
  const market = String(leg.market ?? '').trim();
  const side = String(leg.side ?? '').toLowerCase();
  return `${subject} ${side ? side.toUpperCase() + ' ' : ''}${market}`.trim();
}
