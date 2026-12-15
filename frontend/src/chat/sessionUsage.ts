// The context ring's Usage rows (chat/ContextRing.tsx): how many turns the chat has run, the tokens they
// used (input, output, cache read, cache write), how much of the prompt came from the cache, and what the last turn
// cost. The tokens come from each turn's record and turn-end (agent chat-runner.js turnTokens): the sum of the
// turn's results' usage, which is its main thread's (a subagent's calls are not in it). A reload reads the records
// again, so the totals survive it. Pure, so it's tested on its own.
//
// Claude models use Claude Code's reported cost. Managed Ergo uses a Bedrock list-price estimate from the runner.
// A Fireworks Auto turn's engine cost is null (Claude Code prices nothing on that gateway), so its tokens are priced
// at its serving model's list rates — the transcript names that model bare — from the rows GET /api/usage/prices
// serves (the table backend services/usageSpend.ts priceRow reads). The estimate is always labeled (≈ / "estimated"),
// never summed silently into engine dollars.
/** The gateway's Fireworks models' prefix (backend services/modelPricing.ts FIREWORKS_PREFIX; pages/insights/format.ts has it too). */
export const FIREWORKS_PREFIX = 'accounts/fireworks/models/';
const FIREWORKS_ROUTERS = 'accounts/fireworks/routers/';

/** Whether a model id is one of the gateway's own serving ids: a model's resource id, or a router's (incl. a host's `-us`). */
export function isFireworksServingId(model: string): boolean {
  return model.startsWith(FIREWORKS_PREFIX) || model.startsWith(FIREWORKS_ROUTERS);
}

/** One row of GET /api/usage/prices: $ per million tokens, cache writes already folded to their input rate. */
export interface ModelPriceRow { model: string; input: number; cacheRead: number; cacheWrite: number; output: number }
export type ModelPrices = readonly ModelPriceRow[];

/**
 * The row for a turn's model, bare (`glm-5p3-flash`), full-prefixed, or the US host's router id
 * (`accounts/fireworks/routers/glm-5p3-flash-us`; the same forms the backend pricer folds, and the
 * response-model normalization fireworksServingPrice applies); null when the table has none.
 */
export function modelPriceRow(model: string, prices: ModelPrices | null | undefined): ModelPriceRow | null {
  if (!prices) return null;
  const id = model.startsWith(FIREWORKS_PREFIX) ? model.slice(FIREWORKS_PREFIX.length)
    : model.startsWith(FIREWORKS_ROUTERS) ? model.slice(FIREWORKS_ROUTERS.length) : model;
  const bare = id.replace(/-us$/, '');
  return prices.find(p => p.model === bare) ?? null;
}

/**
 * What an engine-unpriced turn is estimated to have cost at its serving model's list rates, or
 * null when there is nothing to estimate: the engine named a cost, the record said no tokens or
 * model, or the model has no price row (`auto` itself never prices — never guessed).
 */
export function estimatedFireworksCost(turn: CostLike, prices: ModelPrices | null | undefined): number | null {
  if (turn.costUsd != null || !turn.tokens || !turn.model) return null;
  const p = modelPriceRow(turn.model, prices);
  if (!p) return null;
  const t = turn.tokens;
  const usd = (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1e6;
  return usd > 0 ? usd : null;
}

/**
 * What the chat's engine-unpriced turns add to its total as token-priced estimates: the turns
 * `chatCostTotal`/`chatCostSplit` leave out because the engine named no cost (a Fireworks Auto
 * turn), priced the same way the ring's Last turn row prices one. The turns the history's cap cut
 * (`extraUsage`) hold only lumped tokens, so they can't be priced apart and stay out.
 */
export function estimatedFireworksUsd(state: { costs: Record<string, CostLike> }, prices?: ModelPrices | null): number {
  let usd = 0;
  for (const t of Object.values(state.costs)) usd += estimatedFireworksCost(t, prices) ?? 0;
  return usd;
}

export interface TurnTokens { input: number; output: number; cacheRead: number; cacheWrite: number }

/** The turns whose records no bubble in view took (sdkChat.ts alignTurnCosts): they count in the totals all the same. */
export interface ExtraUsage { turns: number; counted: number; tokens: TurnTokens; models: string[]; estimated?: true; unreliableCost?: true }

export const noTokens: TurnTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** A record's or turn-end's tokens: all four counts, or null. */
export function tokensOf(v: unknown): TurnTokens | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const t = { input: count(o.input), output: count(o.output), cacheRead: count(o.cacheRead), cacheWrite: count(o.cacheWrite) };
  return t.input != null && t.output != null && t.cacheRead != null && t.cacheWrite != null ? (t as TurnTokens) : null;
}

export function addTokens(a: TurnTokens, b: TurnTokens): TurnTokens {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

/** One more turn no bubble took. */
export function withExtraTurn(extra: ExtraUsage | undefined, turn: CostLike): ExtraUsage {
  const e: ExtraUsage = extra ?? { turns: 0, counted: 0, tokens: noTokens, models: [] };
  return {
    turns: e.turns + 1,
    counted: e.counted + (turn.tokens ? 1 : 0),
    tokens: turn.tokens ? addTokens(e.tokens, turn.tokens) : e.tokens,
    models: turn.model && !estimatedErgoCost(turn) && !e.models.includes(turn.model) ? [...e.models, turn.model] : e.models,
    ...(e.estimated || estimatedErgoCost(turn) ? { estimated: true } : {}),
    ...(e.unreliableCost || unreliableCost(turn) ? { unreliableCost: true } : {}),
  };
}

const isErgo = (model: string) => model === 'us.amazon.ergo-1.0' || model === 'ergo-1.0';
const ERGO_COST_GAP = 'Some Amazon Ergo turns have no estimate';

export function estimatedErgoCost(turn: CostLike | null | undefined): boolean {
  return turn?.costUsd != null && turn.model != null && isErgo(turn.model);
}

/** Whether the chat's cost total includes an estimate (a managed Ergo turn, or a Fireworks turn priced from its tokens): a chat header marks it ≈. */
export function chatCostEstimated(state: { costs: Record<string, CostLike>; extraUsage?: ExtraUsage; lastTurn?: CostLike | null }, prices?: ModelPrices | null): boolean {
  const fireworksEstimated = (t: CostLike) => estimatedFireworksCost(t, prices) != null;
  return Boolean(state.extraUsage?.estimated || Object.values(state.costs).some(t => estimatedErgoCost(t) || fireworksEstimated(t))
    || estimatedErgoCost(state.lastTurn) || (state.lastTurn && fireworksEstimated(state.lastTurn)));
}

/** Explains missing costs or unreliable fallback prices for models in chat. `prices` says which Fireworks models the rows price, whose turns are estimated rather than unpriced. */
export function unpricedReason(model: string, prices?: ModelPrices | null): string | null {
  // A Fireworks model, asked-for (`auto`, the routers) or the bare serving id a transcript names.
  if (model === 'auto' || model.startsWith(FIREWORKS_PREFIX) || model.startsWith(FIREWORKS_ROUTERS) || modelPriceRow(model, prices)) {
    // A serving model the price table has: its turns are estimated from their tokens, not unpriced.
    // `auto` itself never prices (no serving model named), and neither does an unknown bare id.
    return modelPriceRow(model, prices) ? null : 'No cost for Fireworks models: Claude Code only guesses their price';
  }
  if (/claude/i.test(model)) return null;
  if (isErgo(model)) return ERGO_COST_GAP;
  if (/gpt|openai|codex/i.test(model)) return 'No cost for GPT models: Codex reports none';
  return 'No cost for this model: Claude Code only guesses its price';
}

function unreliableCost(turn: CostLike): boolean {
  return turn.costUsd != null && turn.model != null && !estimatedErgoCost(turn) && unpricedReason(turn.model) != null;
}

export interface SessionUsage {
  /** Turns the chat ran (each one's record or turn-end). */
  turns: number;
  /** Of them, the ones whose tokens are known: an older box agent's records don't say. */
  counted: number;
  tokens: TurnTokens;
  /** Cache reads as a share of all the prompt tokens (input, cache read, cache write), 0-100; null with no prompt. */
  cacheHit: number | null;
  /** What the newest finished turn cost; null when it said nothing, or the chat is unpriced. */
  lastTurnUsd: number | null;
  /** The chat total includes a Bedrock estimate and can be shown with its coverage note. */
  estimated?: true;
  lastTurnEstimated?: true;
  /** Explains any gap or unreliable costs in the session. */
  unpriced: string | null;
}

/** The turn records' and turn-ends' numbers as chat/sdkChat.ts keeps them (TurnCost). */
interface CostLike { costUsd: number | null; tokens?: TurnTokens | null; model?: string | null }

/**
 * The chat's Usage rows. `model` is the latest call's (the ring's usage.model), which says how the chat runs now even
 * before its first turn-end, and where the records don't name one (an older box agent). Null before any turn.
 */
export function sessionUsage(
  state: { costs: Record<string, CostLike>; extraUsage?: ExtraUsage; lastTurn?: CostLike | null },
  model: string | null,
  prices?: ModelPrices | null,
): SessionUsage | null {
  const turns = Object.values(state.costs);
  const extra = state.extraUsage;
  const total = turns.length + (extra?.turns ?? 0);
  if (total === 0) return null;
  let tokens = extra?.tokens ?? noTokens;
  let counted = extra?.counted ?? 0;
  for (const t of turns) {
    if (!t.tokens) continue;
    tokens = addTokens(tokens, t.tokens);
    counted += 1;
  }
  const estimated = chatCostEstimated(state, prices);
  const lastEstimate = state.lastTurn ? estimatedFireworksCost(state.lastTurn, prices) : null;
  const lastTurnEstimated = estimatedErgoCost(state.lastTurn) || lastEstimate != null;
  const models = [...turns.filter(t => !estimatedErgoCost(t) && estimatedFireworksCost(t, prices) == null).map(t => t.model),
    ...(extra?.models ?? []),
    estimated && model && isErgo(model) ? null : model].filter((m): m is string => typeof m === 'string' && m.length > 0);
  const reasons = models.map(m => unpricedReason(m, prices));
  const unpriced = reasons.find(r => r != null && r !== ERGO_COST_GAP) ?? (reasons.includes(ERGO_COST_GAP) ? ERGO_COST_GAP : null);
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return {
    turns: total,
    counted,
    tokens,
    cacheHit: counted > 0 && prompt > 0 ? Math.round((tokens.cacheRead / prompt) * 100) : null,
    lastTurnUsd: unpriced && !lastTurnEstimated ? null : state.lastTurn?.costUsd ?? lastEstimate,
    ...(estimated && !extra?.unreliableCost && !turns.some(unreliableCost) && { estimated: true }),
    ...(lastTurnEstimated && { lastTurnEstimated: true }),
    unpriced,
  };
}
