// POST /api/chat — SSE stream. Streams meta, tool, delta, sgp and done events.

import { Router, Request, Response } from 'express';
import { SYSTEM_PROMPT, BET_GENERATION_ENGINE_RULES } from '../prompt/systemPrompt.js';
import { llmConfig, runAgent, deterministicScreenerCalls, ChatMessage } from '../llm/chatClient.js';
import { renderScreenerSummaryBlocks, type ScreenerMeta } from '../llm/screenerRenderer.js';
import { getToolSchemas } from '../llm/toolRegistry.js';
import { addPrediction, learningPromptBlock, loadModelEvidence, type ModelEvidence } from '../lib/predictionStore.js';
import {
  parseSportKey,
  playerFromSelection,
  verifyRecommendationAvailability,
  type RecommendationAvailability,
} from '../providers/playerAvailability.js';
import { normalizeMarket, supportsResearchFallback } from '../models/playerPropModel.js';
import { normalizeName } from '../providers/http.js';
import { parseParlayQualityPolicy, finalizeStructuredParlay } from '../lib/parlayQuality.js';
import { SPORTS } from '../providers/sportsConfig.js';
import { parseBetRequest, serializeBetRequestContext } from '../models/betRequest.js';
import { applyTrustedQuote } from '../lib/trustedQuotes.js';

export const chatRouter = Router();

function sse(res: Response, event: string, data: any) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  (res as any).flush?.();
}

function extractSgpBlocks(text: string): any[] {
  const blocks: any[] = [];
  const re = /```sgp\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && Array.isArray(parsed.legs)) blocks.push(parsed);
    } catch {
      // malformed sgp block — skip, don't crash the stream
    }
  }
  return blocks;
}

/** Extract [PREDICTION_LOG] JSON blocks (self-learning protocol). */
function parseJsonObjectAt(text: string, start: number): { value: any; end: number } | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try { return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 }; }
      catch { return null; }
    }
  }
  return null;
}

export function extractPredictionLogs(text: string): any[] {
  const out: any[] = [];
  let idx = 0;
  while (true) {
    const start = text.indexOf('[PREDICTION_LOG]', idx);
    if (start < 0) break;
    const contentStart = start + '[PREDICTION_LOG]'.length;
    const open = text.indexOf('{', contentStart);
    if (open < 0) break;
    // Do not accidentally consume ordinary prose JSON after a malformed marker.
    if (open - contentStart > 80) { idx = contentStart; continue; }
    const parsed = parseJsonObjectAt(text, open);
    if (parsed?.value && Array.isArray(parsed.value.legs)) out.push(parsed.value);
    idx = parsed?.end ?? contentStart;
  }
  return out;
}

export function parseAmericanOdds(value: unknown): number | null {
  const text = value == null ? '' : String(value).trim().replace(/−/g, '-');
  return /^[+-]?\d+$/.test(text) && Number(text) !== 0 ? Number(text) : null;
}

export function isClearlyNonPlayerLeg(leg: any): boolean {
  // Fail closed: text and market labels are model-authored and ambiguous
  // ("team total" can even appear in a player-prop description). Only the
  // explicit entity discriminator may bypass player status/model checks.
  if (leg?.player_id != null || String(leg?.player_name ?? '').trim()) return false;
  return /^(?:team|game)$/i.test(String(leg?.entity_type ?? '').trim());
}

export function recommendationSummary(legs: any[]): string {
  const unmodeledPlayers = legs.filter((leg) =>
    !isClearlyNonPlayerLeg(leg) && leg.__matchedPlayerModel !== true,
  ).length;
  const evidenceNote = unmodeledPlayers
    ? ` ${unmodeledPlayers} player ${unmodeledPlayers === 1 ? 'selection lacks' : 'selections lack'} a matching game-specific model and should be treated as analysis only.`
    : '';
  return `**Selections:** ${legs.length} structured ${legs.length === 1 ? 'leg passed' : 'legs passed'} the configured screening.${evidenceNote} Check current prices and player availability before betting.`;
}

export function canPersistPredictionLeg(leg: any): boolean {
  return isClearlyNonPlayerLeg(leg) || leg?.__matchedPlayerModel === true;
}

function playerForLeg(leg: any): string | null {
  const explicit = String(leg?.player_name ?? '').trim();
  const parsed = playerFromSelection(leg?.selection ?? leg?.leg_name);
  if (explicit && parsed && normalizeName(explicit) !== normalizeName(parsed)) return null;
  return explicit || parsed;
}

function legFingerprint(leg: any, contextSport: unknown): string {
  const sport = String(leg?.sport ?? contextSport ?? '').trim().toLowerCase();
  const selection = String(leg?.selection ?? leg?.leg_name ?? '').toLowerCase()
    .replace(/[^a-z0-9.+-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${sport}:${selection}`;
}

interface RecommendationContext {
  sport?: unknown;
  date?: unknown;
  gamePk?: unknown;
  eventId?: unknown;
  team?: unknown;
}

export function predictionLegKey(leg: any, context: RecommendationContext = {}): string {
  const date = String(leg?.game_date ?? leg?.gameDate ?? leg?.eventDate ?? context.date ?? '').slice(0, 10);
  const eventId = String(leg?.event_id ?? leg?.eventId ?? leg?.game_id ?? leg?.gamePk ?? context.eventId ?? context.gamePk ?? '').trim();
  return `${legFingerprint(leg, context.sport)}|${date}|${eventId}`;
}

export function applyModelEvidence(
  rawLegs: unknown,
  contextSport: unknown,
  evidence: ModelEvidence[],
  context: RecommendationContext = {},
): { legs: any[]; blocked: string[] } {
  const legs = Array.isArray(rawLegs) ? rawLegs : [];
  const blocked: string[] = [];
  // Evidence gate: 'strict' withholds any leg lacking a learned, verified
  // positive-edge model (intended for when per-market evidence loading is
  // wired). 'relaxed' (default) displays analysis-only legs — the model's
  // own confidence still rides on each leg; nothing is invented.
  const gate = (process.env.EVIDENCE_GATE ?? 'relaxed').toLowerCase();
  const accepted = legs.flatMap((leg: any) => {
    if (isClearlyNonPlayerLeg(leg)) return [{ ...leg, __matchedPlayerModel: false }];
    const selection = String(leg?.selection ?? leg?.leg_name ?? '');
    const player = playerForLeg(leg);
    const sport = String(leg?.sport ?? contextSport ?? '').toLowerCase();
    const market = normalizeMarket(String(leg?.market ?? ''));
    const side = String(leg?.side ?? (/\bunder\b/i.test(selection) ? 'under' : 'over')).toLowerCase();
    const line = Number(leg?.line ?? leg?.target_line ?? selection.match(/\b(?:over|under)\s*([0-9.]+)/i)?.[1]);
    const eventDate = String(leg?.game_date ?? leg?.gameDate ?? leg?.eventDate ?? context.date ?? '').slice(0, 10);
    const eventId = String(leg?.event_id ?? leg?.eventId ?? leg?.game_id ?? leg?.gamePk ?? context.eventId ?? context.gamePk ?? '').trim();
    // Historical calibration records have no game identity. They can inform
    // learning context, but must never override an exact-game live model.
    const match = player && /^\d{4}-\d{2}-\d{2}$/.test(eventDate) && eventId && evidence.find((item) =>
      normalizeName(item.player) === normalizeName(player) && item.sport === sport &&
      normalizeMarket(item.market) === market && item.side === side && Number(item.line) === line &&
      item.eventDate === eventDate && String(item.eventId ?? '').trim() === eventId
    );
    // A result without verified positive edge, or a D grade, is analysis-only.
    if (!match || match.grade === 'D' || match.estimatedEdge == null || match.estimatedEdge <= 0) {
      if (gate !== 'strict') return [{ ...leg, __matchedPlayerModel: false }];
      blocked.push(legFingerprint(leg, contextSport));
      return [];
    }
    const probabilityPct = Math.round(match.probability * 1000) / 10;
    return [{
      ...leg,
      __matchedPlayerModel: true,
      confidence: Math.round(probabilityPct),
      model_probability: String(probabilityPct),
      model_version: match.modelVersion,
      model_sample_size: match.sampleSize,
      model_source: match.source,
      market: leg.market ?? match.market,
      side: leg.side ?? match.side,
      line: leg.line != null && String(leg.line).trim() !== '' && Number.isFinite(Number(leg.line)) ? Number(leg.line) : match.line,
    }];
  });
  return { legs: accepted, blocked };
}

async function filterRecommendationLegs(
  rawLegs: unknown,
  context: RecommendationContext,
  cache: Map<string, Promise<RecommendationAvailability | null>>,
): Promise<{ legs: any[]; blocked: string[] }> {
  const legs = Array.isArray(rawLegs) ? rawLegs : [];
  const blocked: string[] = [];
  // RELAXED GATE (2026-08-17): legs we cannot fully verify (missing context)
  // PASS with a note instead of being dropped - restores multi-leg slips.
  // Verified-ineligible (injured/inactive) still blocks.
  const gateMode = (process.env.EVIDENCE_GATE ?? 'relaxed').toLowerCase();
  const passUnverifiable = gateMode !== 'strict';
  const checked = await Promise.all(legs.map(async (leg: any) => {
    const selection = leg?.selection ?? leg?.leg_name;
    if (isClearlyNonPlayerLeg(leg)) return leg;
    const player = playerForLeg(leg);
    if (!player) {
      if (passUnverifiable) { leg.__gateNote = 'unverifiable: no player parsed'; return leg; }
      blocked.push(legFingerprint(leg, context.sport));
      console.warn('Availability gate blocked an unparseable recommendation leg:', String(selection ?? '').slice(0, 120));
      return null;
    }
    const sport = parseSportKey(leg?.sport ?? context.sport);
    if (!sport) {
      if (passUnverifiable) { leg.__gateNote = 'unverifiable: no sport parsed'; return leg; }
      blocked.push(legFingerprint(leg, context.sport));
      return null;
    }
    const date = typeof context.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(context.date)
      ? context.date.slice(0, 10) : undefined;
    if (!date) {
      if (passUnverifiable) { leg.__gateNote = 'unverifiable: no event date'; return leg; }
      blocked.push(legFingerprint(leg, context.sport));
      console.warn(`Availability gate blocked ${player}: exact event date missing`);
      return null;
    }
    const rawEventId = context.eventId ?? context.gamePk;
    const eventId = rawEventId != null && String(rawEventId).trim() ? String(rawEventId).trim() : undefined;
    const gamePk = Number(context.gamePk ?? context.eventId);
    const key = `${sport}:${normalizeName(player)}:${date ?? ''}:${eventId ?? ''}`;
    let promise = cache.get(key);
    if (!promise) {
      promise = verifyRecommendationAvailability({
        player,
        sport,
        team: typeof context.team === 'string' ? context.team : undefined,
        date,
        gamePk: sport === 'mlb' && Number.isInteger(gamePk) ? gamePk : undefined,
        eventId,
      }).then((status) => {
        if (!status.recommendationEligible) {
          console.warn(
            `Availability gate ${status.rosterAndInjuryEligible ? 'unconfirmed' : 'blocked'} ${status.player}: ${status.reason} ${status.gameDay?.reason ?? ''}`,
          );
        }
        return status;
      }).catch((error) => {
        console.error(`Availability gate failed for ${player}:`, error);
        return null;
      });
      cache.set(key as never, promise as never);
    }
    const verdict = await promise;
    if (verdict?.recommendationEligible) return leg;
    // RELAXED GATE: block only CONFIRMED-OUT (injury/roster). "Not yet confirmed"
    // (lineup unposted / probable not linked) passes with a note so slots populate.
    if (passUnverifiable && verdict?.rosterAndInjuryEligible) {
      leg.__gateNote = 'lineup not yet confirmed at check time - verify before betting';
      return leg;
    }
    const why = verdict?.gameDay?.reason ?? verdict?.reason ?? 'unavailable';
    console.warn(`Availability gate blocked ${player}: ${why}`);
    blocked.push(legFingerprint(leg, context.sport));
    return null;
  }));
  return { legs: checked.filter((leg): leg is any => leg !== null), blocked };
}

function displayKeyPart(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function isDisplayGameMarket(candidate: any): boolean {
  return candidate?.candidateType === 'game_market'
    || candidate?.entityType === 'team'
    || String(candidate?.market ?? '').toLowerCase() === 'moneyline';
}

/** Stable identity for a screener candidate, matching recommendationLegDisplayKey. */
export function screenerCandidateDisplayKey(candidate: any): string {
  const eventId = displayKeyPart(candidate?.eventId ?? candidate?.gamePk);
  if (isDisplayGameMarket(candidate)) {
    return ['team', displayKeyPart(candidate?.team), eventId].join('|');
  }
  const line = candidate?.marketLine ?? candidate?.suggestedLine;
  return [
    'prop',
    displayKeyPart(candidate?.player),
    displayKeyPart(normalizeMarket(String(candidate?.market ?? ''))),
    displayKeyPart(candidate?.side),
    displayKeyPart(line),
    eventId,
  ].join('|');
}

/** Stable identity for a finalized recommendation leg, matching the screener row. */
export function recommendationLegDisplayKey(leg: any): string {
  const entity = displayKeyPart(leg?.entity_type);
  const eventId = displayKeyPart(leg?.event_id ?? leg?.eventId ?? leg?.gamePk);
  if (entity === 'team' || entity === 'game') {
    return ['team', displayKeyPart(leg?.team), eventId].join('|');
  }
  const player = leg?.player_name ?? playerFromSelection(leg?.selection ?? leg?.leg_name);
  const line = leg?.line ?? leg?.target_line;
  return [
    'prop',
    displayKeyPart(player),
    displayKeyPart(normalizeMarket(String(leg?.market ?? ''))),
    displayKeyPart(leg?.side),
    displayKeyPart(line),
    eventId,
  ].join('|');
}

function isDisplayResearchCandidate(candidate: any): boolean {
  if (isDisplayGameMarket(candidate)) return false;
  if (candidate?.recommendationType === 'research' || candidate?.researchOnly === true) return true;
  // Defense in depth: an explicit non-positive modeled edge is research even if
  // a caller failed to mark it.
  const edge = candidate?.estimatedEdge;
  return edge != null && Number.isFinite(Number(edge)) && Number(edge) <= 0;
}

/** Remove machine-readable blocks; they are delivered as separate SSE events. */
export function stripStructuredBlocks(text: string): string {
  const cut = text.search(/\n\s*(?:```sgp|\[PREDICTION_LOG\])/);
  return (cut >= 0 ? text.slice(0, cut) : text).trimEnd();
}

function renderQualifiedLegList(legs: any[]): string {
  const lines = [`**Verified picks — ${legs.length} qualified.**`];
  legs.forEach((leg, index) => {
    const odds = Number(leg?.odds);
    const oddsText = Number.isFinite(odds) && odds !== 0 ? ` · ${odds > 0 ? '+' : ''}${odds}` : '';
    const confidence = Number(leg?.confidence);
    const confidenceText = Number.isFinite(confidence) ? ` · model ${Math.round(confidence)}%` : '';
    const game = String(leg?.game ?? '').trim();
    const selection = String(leg?.selection ?? leg?.leg_name ?? 'Selection').trim();
    lines.push(`${index + 1}. **${selection}**${game ? ` (${game})` : ''}${oddsText}${confidenceText}`);
  });
  return lines.join('\n');
}

export interface OrdinaryRecommendationInput {
  candidates: any[];
  qualifiedLegs: any[];
  requested: number;
  meta?: ScreenerMeta;
  shortfallReasons?: string[];
}

/**
 * Display an ordinary (non-SGP) pick request. Verified survivors and
 * independently supported research-only rows are rendered together, capped at
 * the requested count. Incomplete verified coverage is shown with its reasons
 * instead of withholding the whole answer. Research rows never enter the slip.
 */
export function composeOrdinaryRecommendation(input: OrdinaryRecommendationInput): string {
  const requested = Math.max(1, Math.floor(Number(input.requested) || 1));
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const qualified = Array.isArray(input.qualifiedLegs) ? input.qualifiedLegs : [];
  const qualifiedKeys = new Set(qualified.map(recommendationLegDisplayKey));
  const survivors = candidates.filter((candidate) => qualifiedKeys.has(screenerCandidateDisplayKey(candidate)));
  const research = candidates.filter(isDisplayResearchCandidate);
  const meta = input.meta ?? {};

  let text: string;
  if (survivors.length || research.length) {
    text = stripStructuredBlocks(renderScreenerSummaryBlocks([...survivors, ...research], requested, meta));
  } else if (qualified.length) {
    // No screener rows were captured (for example a model-authored slip); still
    // show every qualified verified pick rather than hiding the answer.
    text = renderQualifiedLegList(qualified);
  } else {
    text = '**No picks qualified.** No verified sportsbook pick or explicitly labeled research candidate survived the current evidence checks. No data was invented to fill the request.';
  }

  if (qualified.length < requested) {
    const reasons = (input.shortfallReasons ?? []).filter(Boolean);
    const researchShown = Math.min(research.length, Math.max(0, requested - qualified.length));
    text += `\n\n**Verification shortfall:** ${qualified.length} of ${requested} requested verified picks passed current line, evidence and quality checks${reasons.length ? ` (${reasons.join('; ')})` : ''}.`;
    if (researchShown) {
      text += ` ${researchShown} research candidate${researchShown === 1 ? '' : 's'} shown separately ${researchShown === 1 ? 'is' : 'are'} not a sportsbook recommendation.`;
    }
    text += ' No picks were invented to fill the request.';
  }

  return text.trim();
}

chatRouter.post('/chat', async (req: Request, res: Response) => {
  const cfg = llmConfig();

  const body = req.body ?? {};
  const userId = req.auth!.userId;
  const rawMessages: any[] = Array.isArray(body.messages) ? body.messages : [];
  if (!Array.isArray(body.messages) || rawMessages.length < 1 || rawMessages.length > 40) {
    res.status(400).json({ ok: false, error: 'Chat history must contain 1–40 messages.' });
    return;
  }
  let totalCharacters = 0;
  for (const message of rawMessages) {
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string' || message.content.length > 20_000) {
      res.status(400).json({ ok: false, error: 'Every chat message requires a valid role and at most 20,000 characters.' });
      return;
    }
    if (Array.isArray(message.images) && message.images.length > 4) {
      res.status(400).json({ ok: false, error: 'Too many images (max 4 per message, 8 per request).' });
      return;
    }
    totalCharacters += message.content.length;
  }
  if (totalCharacters > 100_000) {
    res.status(400).json({ ok: false, error: 'Combined chat history exceeds 100,000 characters.' });
    return;
  }
  const requestedSport = typeof body.sport === 'string' ? body.sport.trim().toUpperCase() : '';
  const sport: string | null = requestedSport && SPORTS.some((candidate) => candidate.code === requestedSport) ? requestedSport : null;
  if (requestedSport && !sport) {
    res.status(400).json({ ok: false, error: 'Unsupported sport selection.' });
    return;
  }

  // Server-side attachment validation (client checks are trivially bypassed):
  // only data:image/* base64 payloads — no http(s) URLs (which would make the
  // LLM provider fetch arbitrary URLs server-side), max 4 per message /
  // 8 per request / ~8MB each. MUST run before the SSE headers are sent.
  const allImages: string[] = (
    rawMessages.flatMap((m: any) => (Array.isArray(m?.images) ? m.images : [])) as string[]
  ).filter((i: any): i is string => typeof i === 'string');
  if (allImages.length > 8) {
    res.status(400).json({ ok: false, error: 'Too many images (max 4 per message, 8 per request).' });
    return;
  }
  for (const img of allImages) {
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(img) || img.length > 11_000_000) {
      res
        .status(400)
        .json({ ok: false, error: 'Invalid image attachment — only base64 data:image payloads up to ~8MB are accepted.' });
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  if (!cfg.configured && !deterministicScreenerCalls(rawMessages, sport).length) {
    sse(res, 'error', { message: 'No LLM provider configured. Set COMMAND_CODE_API_KEY (or COMMANDCODE_API_KEY/CMD_API_KEY) or OPENROUTER_API_KEY in the server environment.' });
    res.end();
    return;
  }

  const controller = new AbortController();
  const requestDeadline = setTimeout(() => controller.abort(), 59_000);
  // Node 18+: req 'close' fires when the request BODY is consumed, not on
  // disconnect — that would abort every request instantly. Detect real client
  // disconnects via 'aborted' + res 'close' while the response is unfinished.
  req.on('aborted', () => controller.abort());
  res.on('close', () => {
    clearTimeout(requestDeadline);
    if (!res.writableEnded) controller.abort();
  });
  res.on('finish', () => clearTimeout(requestDeadline));

  try {
    sse(res, 'meta', { model: cfg.model, sport, llmConfigured: cfg.configured, provider: cfg.provider });

    // ── Bet Generation Engine: parse the latest user message for a BetRequest ──
    // This runs deterministically BEFORE the LLM sees any messages.
    // If valid, we inject BET_GENERATION_ENGINE_RULES + the ACTIVE_BET_REQUEST
    // context block into the system prompt so the model knows exact constraints.
    const latestUserMessage = rawMessages
      .filter((m: any) => m.role === 'user')
      .slice(-1)[0]?.content ?? '';
    const betRequestParsed = parseBetRequest(latestUserMessage);
    const betEngineInjection = betRequestParsed.valid && betRequestParsed.request
      ? BET_GENERATION_ENGINE_RULES + '\n\n' + serializeBetRequestContext(betRequestParsed.request)
      : '';

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          SYSTEM_PROMPT +
          // Bet generation engine rules (injected only when a structured BetRequest is detected)
          betEngineInjection +
          // Learning context is optional enrichment: a corrupt/hanging Redis read
          // must degrade to "no learning context", never 500 the whole chat SSE
          // (previously an unguarded await killed the request before any token
          // streamed, surfacing as a bare "Agent loop failed").
          await learningPromptBlock().catch((error) => {
            console.error('learningPromptBlock failed (continuing without learning context):', error instanceof Error ? error.message : error);
            return '';
          }) +
          // The LLM has no clock. Pin the current date (America/Toronto) so it
          // passes the right date to slate_candidate_screener and never
          // analyzes a stale/off-season slate by accident.
          `\nCurrent date: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())}. When a tool needs a date for "today", use this date.` +
          (sport ? `\nFocus analysis on ${sport}.` : ''),
      },
      ...(rawMessages.map((m: any): ChatMessage | null => {
        if (!m || typeof m.content !== 'string') return null;
        const role: ChatMessage['role'] = m.role === 'assistant' ? 'assistant' : 'user';
        const images: string[] = Array.isArray(m.images)
          ? m.images.filter((i: any) => typeof i === 'string')
          : [];
        if (images.length === 0) return { role, content: m.content };
        // Multimodal: text + image_url parts (data: URLs from the client).
        return {
          role,
          content: [
            { type: 'text', text: m.content || '' },
            ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        };
      }).filter((m): m is ChatMessage => m !== null)),
    ];

    const modelEvidence: ModelEvidence[] = await loadModelEvidence();
    const trustedQuoteCandidates: any[] = [];
    let screenerGateMeta: ScreenerMeta = {};
    const { content: finalText, modelUsed } = await runAgent(cfg, messages, getToolSchemas(), {
      signal: controller.signal,
      // Recommendation text is buffered until the server validates every
      // structured leg. Streaming it here would display an injured/unmodeled
      // pick before the later safety gates had a chance to remove it.
      onDelta: () => undefined,
      onToolEvent: (ev) => {
        if ((ev.name === 'slate_candidate_screener' || ev.name === 'game_market_screener') &&
            ev.status === 'done' && Array.isArray(ev.data?.candidates)) {
          trustedQuoteCandidates.push(...ev.data.candidates);
        }
        if (ev.status === 'done' && ev.data?.slate && typeof ev.data.slate === 'object') {
          const slate = ev.data.slate;
          const minimumSample = Number(slate.minimumSample);
          screenerGateMeta = {
            insufficientSamples: Number(slate.insufficientSamples) || 0,
            ...(Number.isFinite(minimumSample) ? { minimumSample } : {}),
            ...(typeof slate.priceProviderAvailable === 'boolean' ? { priceProviderAvailable: slate.priceProviderAvailable } : {}),
            ...(slate.priceProviderReason ? { priceProviderReason: String(slate.priceProviderReason) } : {}),
            ...(slate.gates && typeof slate.gates === 'object' ? { gates: slate.gates } : {}),
          };
        }
        if (ev.name === 'player_prop_model' && ev.status === 'done' && ev.data && Number.isFinite(ev.data.probability)) {
          modelEvidence.push(ev.data as ModelEvidence);
        }
        if (ev.name === 'slate_candidate_screener' && ev.status === 'done' && Array.isArray(ev.data?.candidates)) {
          for (const candidate of ev.data.candidates) {
            if (candidate.marketLine == null || candidate.marketProbability == null || candidate.estimatedEdge == null) continue;
            modelEvidence.push({
              player: candidate.player, sport: candidate.sport, market: candidate.market,
              side: candidate.side, line: Number(candidate.marketLine),
              probability: Number(candidate.marketProbability), grade: candidate.grade,
              estimatedEdge: Number(candidate.estimatedEdge) / 100,
              modelVersion: candidate.modelVersion, sampleSize: candidate.sampleSize,
              source: candidate.source, eventDate: candidate.eventDate, eventId: String(candidate.eventId),
            });
          }
        }
        sse(res, 'tool', {
          name: ev.name,
          status: ev.status,
          summary: ev.summary ?? null,
          data: ev.data ?? null,
        });
      },
    });

    const availabilityCache = new Map<string, Promise<RecommendationAvailability | null>>();
    const rawSgpBlocks = extractSgpBlocks(finalText);
    const rawLogs = extractPredictionLogs(finalText);
    const hadStructuredCandidates = rawLogs.some((log) => Array.isArray(log?.legs) && log.legs.length) ||
      rawSgpBlocks.some((block) => Array.isArray(block?.legs) && block.legs.length);
    const logContextBySelection = new Map<string, RecommendationContext>();
    for (const log of rawLogs) {
      for (const leg of Array.isArray(log?.legs) ? log.legs : []) {
        const key = legFingerprint(leg, '').split(':').slice(1).join(':');
        logContextBySelection.set(key, {
          sport: log.sport,
          date: log.game_date ?? log.gameDate ?? log.timestamp,
          gamePk: log.gamePk ?? log.event_id ?? log.game_id,
          eventId: log.event_id ?? log.game_id ?? log.gamePk,
          team: leg.team,
        });
      }
    }
    let filteredLogs: any[] = [];
    const availabilityBlocked = new Set<string>();
    const modelBlocked = new Set<string>();
    for (const log of rawLogs) {
      const logContext = {
        sport: log.sport,
        date: log.game_date ?? log.gameDate ?? log.timestamp,
        gamePk: log.gamePk ?? log.event_id ?? log.game_id,
        eventId: log.event_id ?? log.game_id ?? log.gamePk,
      };
      const checked = await filterRecommendationLegs(log.legs, logContext, availabilityCache);
      checked.blocked.forEach((key) => availabilityBlocked.add(key));
      const modeled = applyModelEvidence(checked.legs, log.sport, modelEvidence, logContext);
      modeled.blocked.forEach((key) => modelBlocked.add(key));
      if (modeled.legs.length) filteredLogs.push({ ...log, legs: modeled.legs });
    }

    const acceptedSgpBlocks: any[] = [];
    for (const block of rawSgpBlocks) {
      // Data hygiene: the model sometimes writes the full explanation INTO the
      // selection field. Keep the title short; move the rest to justification
      // so both the chat panel and the slip render cleanly.
      const tidyLeg = (leg: any) => {
        if (!leg || typeof leg.selection !== 'string') return leg;
        // Placeholder hygiene (2026-08-19): the model sometimes emits the
        // literal word "Player" in selection/player_name instead of the real
        // athlete's name (copied from an old template). Substitute the real
        // name when we have one; drop the placeholder otherwise.
        const sel = leg.selection;
        const realName = String(leg?.player_name ?? '').trim();
        const realNameIsPlaceholder = /^Player\b/i.test(realName);
        const hasPlaceholderName = /^Player\b/i.test(sel) || realNameIsPlaceholder;
        if (hasPlaceholderName && realName && !realNameIsPlaceholder) {
          leg.selection = sel.replace(/^Player\s+/i, `${realName} `).trim();
        } else if (/^Player\s+/i.test(sel) && (!realName || realNameIsPlaceholder)) {
          leg.selection = sel.replace(/^Player\s+/i, '');
        }
        if (realNameIsPlaceholder && !/^Player\b/i.test(leg.selection)) {
          const parsed = playerFromSelection(leg.selection);
          if (parsed) leg.player_name = parsed;
          else delete leg.player_name;
        }
        if (sel.length > 90 && !leg.justification) {
          const m = sel.match(/^(.{0,80}?[.!?:])\s+(.*)$/s);
          if (m) {
            leg.selection = m[1];
            leg.justification = m[2];
          } else {
            leg.selection = `${sel.slice(0, 85)}…`;
            leg.justification = sel;
          }
        }
        return leg;
      };
      // Honest confidence fallback: if the model omitted `confidence` on a leg
      // but stated its own model_probability (0-1 or "55" style), map that onto
      // confidence rather than leaving the leg at N/A. Never invents numbers.
      if (Array.isArray(block?.legs)) {
        block.legs = block.legs.map((leg: any) => {
          if (leg && typeof leg.confidence !== 'number' && leg.model_probability != null) {
            const p = Number(leg.model_probability);
            const pct = p <= 1 ? p * 100 : p;
            if (Number.isFinite(pct)) leg.confidence = Math.max(0, Math.min(100, Math.round(pct)));
          }
          return tidyLeg(leg);
        });
      }
      const modeledLegs: any[] = [];
      for (const leg of Array.isArray(block?.legs) ? block.legs : []) {
        const selectionKey = legFingerprint(leg, '').split(':').slice(1).join(':');
        const logContext = logContextBySelection.get(selectionKey);
        const legContext = logContext ?? {
          sport: sport ?? leg?.sport,
          date: leg?.game_date ?? leg?.gameDate,
          gamePk: leg?.gamePk ?? leg?.event_id ?? leg?.game_id,
          eventId: leg?.event_id ?? leg?.game_id ?? leg?.gamePk,
          team: leg?.team,
        };
        const checked = await filterRecommendationLegs([leg], legContext, availabilityCache);
        checked.blocked.forEach((key) => availabilityBlocked.add(key));
        const modeled = applyModelEvidence(checked.legs, sport ?? leg?.sport, modelEvidence, legContext);
        modeled.blocked.forEach((key) => modelBlocked.add(key));
        const eventDate = String(legContext.date ?? '').slice(0, 10);
        const eventId = String(legContext.eventId ?? legContext.gamePk ?? '').trim();
        modeledLegs.push(...modeled.legs.map((modeledLeg) => ({
          ...modeledLeg,
          ...( /^\d{4}-\d{2}-\d{2}$/.test(eventDate) ? { eventDate } : {}),
          ...(eventId ? { eventId } : {}),
        })));
      }
      block.legs = modeledLegs;
      if (!block.legs.length) continue;
      acceptedSgpBlocks.push(block);
    }

    // Reliability fallback: the model sometimes omits the ```sgp fence but
    // reliably writes the [PREDICTION_LOG]. Derive the slip from the log so
    // the Parlay Slip always populates after a picks response.
    if (acceptedSgpBlocks.length === 0) {
      for (const log of filteredLogs) {
        const legs = (Array.isArray(log.legs) ? log.legs : [])
          .map((l: any) => {
            if (!l) return null;
            // The documented PREDICTION_LOG schema may omit leg_name. Derive the
            // same selection string the slip uses instead of dropping the leg.
            const logSelection = typeof l.leg_name === 'string' && l.leg_name.trim()
              ? l.leg_name
              : typeof l.selection === 'string' && l.selection.trim()
                ? l.selection
                : l.player_name
                  ? `${l.player_name} ${String(l.side ?? 'over').toUpperCase()} ${l.line ?? l.target_line ?? ''} ${l.market ?? ''}`.trim()
                  : '';
            if (!logSelection) return null;
            const oddsNum = parseAmericanOdds(l.implied_odds);
            const prob = l.model_probability != null ? Number(String(l.model_probability).replace('%', '')) : NaN;
            return {
              sport: log.sport ?? 'MLB',
              game: log.matchup ?? '',
              eventDate: String(log.game_date ?? log.gameDate ?? '').slice(0, 10) || undefined,
              eventId: String(log.event_id ?? log.game_id ?? log.gamePk ?? '').trim() || undefined,
              entity_type: l.entity_type ?? (l.player_name ? 'player' : undefined),
              player_name: l.player_name,
              team: l.team,
              selection: logSelection,
              market: l.market ?? null,
              side: l.side ?? (/\bunder\b/i.test(logSelection) ? 'under' : 'over'),
              line: l.line ?? (l.target_line != null ? String(l.target_line) : null),
              odds: oddsNum,
              game_odds: null,
              line_verified: l.line_verified,
              line_source: l.line_source,
              line_checked_at: l.line_checked_at,
              __matchedPlayerModel: l.__matchedPlayerModel === true,
              provisional: l.provisional,
              confidence: Number.isFinite(prob)
                ? Math.max(0, Math.min(100, prob <= 1 && prob > 0 ? Math.round(prob * 100) : Math.round(prob)))
                : undefined,
            };
          })
          .filter((l: any): l is any => l !== null);
        if (legs.length) acceptedSgpBlocks.push({ legs });
      }
    }

    // If prose looks like a player-prop recommendation but the model omitted
    // both machine-readable protocols, it cannot be checked and is withheld.
    const looksLikeUnstructuredProp = /\b(?:over|under)\s+\d+(?:\.\d+)?\s+(?:points?|rebounds?|assists?|hits?|total bases?|strikeouts?|passing yards?|rushing yards?|receiving yards?|shots?(?: on goal)?|saves?)\b/i.test(finalText) ||
      /\b\d+(?:\.\d+)?\+\s+(?:points?|rebounds?|assists?|hits?|total bases?|strikeouts?|passing yards?|rushing yards?|receiving yards?|shots?(?: on goal)?|saves?)\b/i.test(finalText) ||
      /\banytime\s+(?:touchdown|goal)\s+(?:scorer|market)\b/i.test(finalText);
    const lastUserText = [...rawMessages].reverse().find((message) => message?.role !== 'assistant' && typeof message?.content === 'string')?.content ?? '';
    const asksForRecommendation = /\b(?:give|build|make|create|recommend|suggest|find|show|add|save)\b[\s\S]{0,60}\b(?:bet|bets|pick|picks|prop|props|parlay|parlays|sgp|wager|wagers)\b/i.test(lastUserText) ||
      /\b(?:best|top)\s+(?:bet|bets|pick|picks|prop|props|parlay|parlays|wager|wagers)\b/i.test(lastUserText);

    // --- Server-side structured recommendation enforcement ---
    // Pool every candidate before selection so rejected top rows can be
    // backfilled from verified alternates. A requested multi-leg parlay is
    // all-or-nothing: no partial slip is emitted or written to the ledger.
    const parlayPolicy = parseParlayQualityPolicy(lastUserText);
    // Pool every structured source. The model is asked for a ```sgp``` block,
    // but a PREDICTION_LOG-only answer is a real failure mode (seen on mixed
    // game-line + prop requests); those legs carry the same verified fields and
    // must reach the same gate instead of being invisible to it.
    const pooledLegs = [
      ...acceptedSgpBlocks.flatMap((block) => Array.isArray(block?.legs) ? block.legs : []),
      ...filteredLogs.flatMap((log) => (Array.isArray(log?.legs) ? log.legs : []).map((leg: any) => ({
        ...leg,
        sport: leg?.sport ?? log?.sport,
        game: leg?.game ?? log?.matchup,
        game_date: leg?.game_date ?? leg?.eventDate ?? leg?.gameDate ?? log?.game_date,
        event_id: leg?.event_id ?? leg?.eventId ?? log?.event_id,
      }))),
    ].map((leg) => applyTrustedQuote(leg, trustedQuoteCandidates))
      .map((leg) => {
        const entity = String((leg as any)?.entity_type ?? '').toLowerCase();
        const isPlayer = entity !== 'team' && entity !== 'game';
        if (!isPlayer || (leg as any)?.__matchedPlayerModel === true) return leg;
        // A player leg the server could not match to its own model must never
        // carry model-authored confidence into the quality gate. Missing
        // confidence fails closed there, so this cannot become a "65% core"
        // pick that only the LLM believed in.
        const { confidence, model_probability, quality_source, ...rest } = leg as any;
        return rest;
      });
    const finalizedParlay = finalizeStructuredParlay(pooledLegs, parlayPolicy);
    const qualityBlocked = new Set(
      finalizedParlay.blocked.map((leg) => legFingerprint(leg, sport ?? leg?.sport)),
    );
    const lineBlocked = new Set(
      finalizedParlay.lineBlocked.map((leg) => legFingerprint(leg, sport ?? leg?.sport)),
    );

    // Explicit SGP construction stays all-or-nothing. Ordinary pick requests
    // display every verified survivor (plus research rows) even when the
    // requested count cannot be fully satisfied.
    const isExplicitSgp = parlayPolicy.sameGameIntent || /\bparlay(?:s)?\b/i.test(lastUserText);
    const displayedVerifiedLegs = isExplicitSgp ? finalizedParlay.legs : finalizedParlay.qualified;
    acceptedSgpBlocks.length = 0;
    if (displayedVerifiedLegs.length) {
      acceptedSgpBlocks.push({ legs: displayedVerifiedLegs });
    }

    // Store exactly the displayed, verified picks. This prevents invisible or
    // rejected candidates from poisoning the performance history and ensures
    // every displayed selection has one corresponding durable ledger record.
    const selectedLegs = new Set(
      displayedVerifiedLegs.map((leg) => predictionLegKey(leg, { sport })),
    );
    const preQualityLogCount = filteredLogs.length;
    filteredLogs = filteredLogs
      .map((log) => ({
        ...log,
        legs: (Array.isArray(log?.legs) ? log.legs : []).map((leg: any) => applyTrustedQuote({
          ...leg,
          sport: leg?.sport ?? log.sport,
          eventDate: leg?.eventDate ?? leg?.game_date ?? log.game_date ?? log.gameDate,
          eventId: leg?.eventId ?? leg?.event_id ?? log.event_id ?? log.game_id ?? log.gamePk,
        }, trustedQuoteCandidates)).filter((leg: any) =>
          leg.line_verified === true && selectedLegs.has(predictionLegKey(leg, { sport: log.sport })) && canPersistPredictionLeg(leg),
        ),
      }))
      .filter((log) => log.legs.length > 0);
    const qualityRemovedLogs = preQualityLogCount - filteredLogs.length;

    const gateMode = (process.env.EVIDENCE_GATE ?? 'relaxed').toLowerCase();
    // Explicitly labeled research-only statistical picks are not betting
    // recommendations, so strict unstructured-recommendation mode must allow
    // them through while still withholding unverified prose picks.
    const hasLabeledResearch = /Research candidates? — NOT verified sportsbook lines|Research Candidate — Odds Unavailable/i.test(finalText);
    if (gateMode === 'strict' && !hadStructuredCandidates && !hasLabeledResearch && (looksLikeUnstructuredProp || asksForRecommendation)) {
      modelBlocked.add('unstructured-player-prop');
    }

    const blockedLegs = availabilityBlocked.size;
    const modelBlockedLegs = modelBlocked.size;
    const qualityBlockedLegs = qualityBlocked.size;
    const lineBlockedLegs = lineBlocked.size;
    const requestedShortfall = hadStructuredCandidates ? finalizedParlay.shortfall : 0;
    const requestedPickCount = Math.max(1, Math.floor(Number(parlayPolicy.requestedMax ?? parlayPolicy.requestedMin ?? 5)));
    const shortfallReasons = [
      blockedLegs ? `${blockedLegs} failed current roster, injury, or game-day verification` : '',
      modelBlockedLegs ? `${modelBlockedLegs} lacked an exact non-D evidence model with verified positive edge` : '',
      qualityBlockedLegs ? `${qualityBlockedLegs} missed the parlay quality threshold` : '',
      lineBlockedLegs ? `${lineBlockedLegs} lacked a current sportsbook line and price` : '',
    ].filter(Boolean);
    const notes = [
      blockedLegs ? `${blockedLegs} leg${blockedLegs === 1 ? '' : 's'} failed current roster, injury, or game-day verification` : '',
      modelBlockedLegs ? `${modelBlockedLegs} leg${modelBlockedLegs === 1 ? '' : 's'} lacked an exact non-D evidence model with verified positive edge` : '',
      qualityBlockedLegs ? `${qualityBlockedLegs} leg${qualityBlockedLegs === 1 ? '' : 's'} did not meet the parlay quality threshold` : '',
      lineBlockedLegs ? `${lineBlockedLegs} leg${lineBlockedLegs === 1 ? '' : 's'} lacked a current sportsbook line and price` : '',
      requestedShortfall ? `only ${finalizedParlay.qualified.length} of ${parlayPolicy.requestedMin} requested legs survived verification` : '',
    ].filter(Boolean).join('; ');
    const strictUnstructuredWithheld = gateMode === 'strict'
      && !hadStructuredCandidates && !hasLabeledResearch
      && (looksLikeUnstructuredProp || asksForRecommendation);

    if (isExplicitSgp) {
      // All-or-nothing: an explicit SGP must be complete before any of it is
      // shown or added to the slip.
      if (notes && !finalizedParlay.complete) {
        // Show the legs that DID pass verification, without emitting a partial
        // slip: the user asked for six and must not be left with no information.
        const qualifiedPreview = finalizedParlay.qualified
          .slice(0, 6)
          .map((leg: any) => {
            const selection = String(leg?.selection ?? leg?.leg_name ?? '').trim();
            const confidence = leg?.confidence ?? leg?.model_probability;
            return selection ? `- ${selection}${confidence != null ? ` (model ${confidence}%)` : ''}` : '';
          })
          .filter(Boolean)
          .join('\n');
        sse(res, 'delta', {
          text: `**Recommendation withheld:** ${notes}. The unverified recommendation text was not displayed. No partial bet was added to the slip.`
            + (qualifiedPreview
              ? `\n\nDefensible legs that did pass verification (not a complete parlay):\n${qualifiedPreview}`
              : ''),
        });
      } else if (hadStructuredCandidates) {
        // Never display model-authored recommendation prose. It can mention
        // extra picks that were not represented in the machine-readable blocks
        // and therefore never passed availability/model verification.
        sse(res, 'delta', {
          text: recommendationSummary(finalizedParlay.legs),
        });
      } else {
        sse(res, 'delta', { text: finalText });
      }
    } else if (hadStructuredCandidates) {
      // Ordinary pick research: show every verified survivor and independently
      // labeled research row, with an explicit reason when the requested count
      // could not be met. Research rows never enter the slip or ledger.
      sse(res, 'delta', {
        text: composeOrdinaryRecommendation({
          candidates: trustedQuoteCandidates,
          qualifiedLegs: finalizedParlay.qualified,
          requested: requestedPickCount,
          meta: screenerGateMeta,
          shortfallReasons,
        }),
      });
    } else if (strictUnstructuredWithheld) {
      sse(res, 'delta', {
        text: `**Recommendation withheld:** ${notes || 'the response could not be verified'}. The unverified recommendation text was not displayed. No partial bet was added to the slip.`,
      });
    } else {
      sse(res, 'delta', { text: finalText });
    }
    for (const block of acceptedSgpBlocks) sse(res, 'sgp', block);

    // Self-learning protocol: persist every [PREDICTION_LOG] block.
    let stored = 0;
    let failed = 0;
    for (const log of filteredLogs) {
      try {
        await addPrediction({ ...log, userId });
        stored++;
      } catch (error) {
        failed++;
        console.error('Prediction log storage failed:', error);
      }
    }
    if (rawLogs.length) sse(res, 'log', {
      stored, failed,
      blocked: blockedLegs,
      modelBlocked: modelBlockedLegs,
      qualityBlocked: qualityBlockedLegs,
      lineBlocked: lineBlockedLegs,
      requestedShortfall,
      qualityRemovedLogs,
      ...(failed ? { error: 'Prediction history could not be saved; durable storage may not be configured.' } : {}),
    });
    sse(res, 'done', { modelUsed });
    res.end();
  } catch (e) {
    if (res.writableEnded) return;
    const msg = e instanceof Error ? e.message : String(e);
    sse(res, 'error', { message: `Agent loop failed: ${msg}` });
    res.end();
  }
});
