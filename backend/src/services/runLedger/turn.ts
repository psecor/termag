// The run ledger's view of a turn end: what the box's chat runner put on it
// (agent/chat-runner.js turnRecord) re-validated, and its cost split by token class. Pure.
import { ERGO_PRICE, ERGO_PROFILE, priceFor, usdAt } from '../modelPricing';
import { turnCostOf } from '../chatTurnCost';

export interface LedgerTokens { input: number; cacheWrite: number; cacheRead: number; output: number }

export interface LedgerTurn {
  /** When it ended. */
  at: Date;
  durationMs: number | null;
  isError: boolean;
  /** The model its replies came from, as the engine names it; '' when it said none. */
  model: string;
  /** The effort it was sent with, when the box says (chat-runner.js, `effort` on the turn end); null from an older agent. '' is the model's own. */
  effort: string | null;
  /** The main thread's tokens; zeros when the turn end had none. */
  tokens: LedgerTokens;
  /** The whole turn's own cost, subagents included; null when the engine said none (turnCostOf). */
  costUsd: number | null;
  /** The main thread's share, when the box could tell it (Claude Code's turns). */
  mainCostUsd: number | null;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const usd = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * A turn end as the ledger keeps it, or null for any other event. Its cost is turnCostOf's, so a turn end from an
 * agent that put the session's running total in `costUsd` (gotcha `chat-turn-cost-session-total`) has none.
 */
export function ledgerTurnOf(event: unknown): LedgerTurn | null {
  if (!event || typeof event !== 'object') return null;
  const ev = event as Record<string, unknown>;
  if (ev.type !== 'turn-end' || typeof ev.at !== 'string') return null;
  const at = new Date(ev.at);
  if (Number.isNaN(at.getTime())) return null;
  const cost = turnCostOf(event);
  const t = ev.tokens && typeof ev.tokens === 'object' ? ev.tokens as Record<string, unknown> : null;
  const parts = t ? [count(t.input), count(t.cacheWrite), count(t.cacheRead), count(t.output)] : [];
  const tokens: LedgerTokens = parts.length === 4 && parts.every(n => n != null)
    ? { input: parts[0]!, cacheWrite: parts[1]!, cacheRead: parts[2]!, output: parts[3]! }
    : { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const main = cost ? usd(ev.mainCostUsd) : null;
  return {
    at,
    durationMs: count(ev.durationMs),
    // The runner's own verdict (a pi model error exits 0) or a failed exit; never a turn the person stopped (SIGINT,
    // which has no result, so the runner calls it an error).
    isError: ev.signal === 'SIGINT' ? false : ev.isError === true || (typeof ev.exitCode === 'number' && ev.exitCode !== 0),
    model: typeof ev.model === 'string' && ev.model.length <= 200 ? ev.model : '',
    effort: ev.effort === null || ev.effort === '' ? '' : typeof ev.effort === 'string' && /^[a-z]{1,20}$/.test(ev.effort) ? ev.effort : null,
    tokens,
    costUsd: cost ? cost.costUsd : null,
    mainCostUsd: main != null && cost ? Math.min(main, cost.costUsd) : null,
  };
}

export interface CostSplit { inputUsd: number; cacheWriteUsd: number; cacheReadUsd: number; outputUsd: number; subagentUsd: number }

/**
 * The turn's cost by token class. The share split is the main thread's (`mainCostUsd`) when the box told it, the
 * whole turn's for an engine with no subagents to tell apart (`wholeTurn`: Codex, pi, Cursor, Devin), and none
 * otherwise. Each class gets the share its tokens take at list price (services/modelPricing.ts), so the four add
 * up to the share whatever the real rates; the cache writes are priced as five-minute ones, the turn end not
 * telling the hour's apart. The rest of the turn's cost is the subagents'. Null when there is nothing to split.
 */
export function splitCost(turn: Pick<LedgerTurn, 'costUsd' | 'mainCostUsd' | 'tokens' | 'model'>, wholeTurn: boolean): CostSplit | null {
  if (turn.costUsd == null) return null;
  const share = turn.mainCostUsd ?? (wholeTurn ? turn.costUsd : null);
  if (share == null) return null;
  // The managed Ergo chat is billed on Bedrock, whose rates the analytics source uses for it (codexBedrockUsd). Claude's fallback
  // weights would keep the turn total but misplace its cache and output shares. Any other route keeps those weights.
  const p = turn.model === ERGO_PROFILE ? ERGO_PRICE : priceFor(turn.model);
  const t = turn.tokens;
  const parts = {
    input: usdAt(p, { input: t.input, output: 0, cacheRead: 0, cacheCreation: 0 }),
    cacheWrite: usdAt(p, { input: 0, output: 0, cacheRead: 0, cacheCreation: t.cacheWrite }),
    cacheRead: usdAt(p, { input: 0, output: 0, cacheRead: t.cacheRead, cacheCreation: 0 }),
    output: usdAt(p, { input: 0, output: t.output, cacheRead: 0, cacheCreation: 0 }),
  };
  const listed = parts.input + parts.cacheWrite + parts.cacheRead + parts.output;
  if (!(listed > 0)) return null;
  const r = (v: number) => Math.round(v * 1e10) / 1e10;
  const k = share / listed;
  return {
    inputUsd: r(parts.input * k),
    cacheWriteUsd: r(parts.cacheWrite * k),
    cacheReadUsd: r(parts.cacheRead * k),
    outputUsd: r(parts.output * k),
    subagentUsd: r(Math.max(0, turn.costUsd - share)),
  };
}
