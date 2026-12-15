// What a session's chat turns have cost (Workstream.costUsd), added up as each turn
// ends. The box's chat runner puts the turn's record on its turn-end (agent/chat-runner.js turnRecord): `costUsd` is
// what the Claude session's running total grew by in that turn when the record also has `sessionCostUsd`; an older
// agent's record has the session's total in `costUsd` instead and no `sessionCostUsd`, so it isn't counted (gotcha
// `chat-turn-cost-session-total`). An ask's turns run in its own chat workstream, so an ask's cost is that row's.
//
// A turn the engine priced nothing for (a Fireworks Auto turn: Claude Code reports no cost on that gateway, the
// record's costUsd and sessionCostUsd are both null) is **estimated** instead: its turn-end record's tokens (its
// main thread's) at its serving model's list price — the transcript names the model that served it bare, priced by
// the same lookup the ledger uses (`priceRow`). The estimate goes to Workstream.costEstimatedUsd, never costUsd:
// the two are never mixed silently, and every reader labels the estimate. The two share the once-guard
// (costTurnAt), which is sound because a turn is exactly one of the two.
import { prisma } from '../db';
import { fireworksServingPrice } from './modelPricing';
import { priceRow } from './usageSpend';

export interface TurnCost {
  /** The turn's own cost, in US dollars. */
  costUsd: number;
  /** When the turn ended, from its record. */
  at: Date;
}

/** A turn-end's own cost and end, or null for any other event, an older agent's record, or a turn with no cost. */
export function turnCostOf(event: unknown): TurnCost | null {
  if (!event || typeof event !== 'object') return null;
  const ev = event as { type?: unknown; costUsd?: unknown; sessionCostUsd?: unknown; at?: unknown };
  if (ev.type !== 'turn-end' || !('sessionCostUsd' in ev)) return null;
  if (typeof ev.costUsd !== 'number' || !Number.isFinite(ev.costUsd) || ev.costUsd < 0) return null;
  if (typeof ev.at !== 'string') return null;
  const at = new Date(ev.at);
  if (Number.isNaN(at.getTime())) return null;
  return { costUsd: ev.costUsd, at };
}

/**
 * Add a turn's cost to its session's, once: only a turn that ended after the last one counted (costTurnAt) is added,
 * so a turn-end the box sends again (a reconnect's replay) changes nothing. Raw SQL, so updatedAt is untouched.
 * Whether it was added.
 */
export async function saveTurnCost(projectId: string, workstreamId: string, cost: TurnCost): Promise<boolean> {
  const written = await prisma.$executeRaw`
    UPDATE "workstreams" SET "costUsd" = COALESCE("costUsd", 0) + ${cost.costUsd}, "costTurnAt" = ${cost.at}
    WHERE "id" = ${workstreamId} AND "projectId" = ${projectId}
      AND ("costTurnAt" IS NULL OR "costTurnAt" < ${cost.at})`;
  return written > 0;
}

const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * What a turn the engine priced nothing for is estimated to have cost, or null when there is
 * nothing to estimate. Same record shape `turnCostOf` reads, and the same gotcha guard: only a
 * record with the `sessionCostUsd` key (the box runner's current schema) is ever counted, so an
 * older agent's session-total record stays out. Estimated only when the engine named no cost
 * (`costUsd` null, as a Fireworks Auto turn's is) but its record carries its main thread's
 * tokens and the model that served them; the model must be a Fireworks serving model the
 * price table knows (`fireworksServingPrice`) — an unpriced serving model, `auto` itself, or
 * any other engine's model stays null, never guessed.
 */
export function turnEstimateOf(event: unknown): TurnCost | null {
  if (!event || typeof event !== 'object') return null;
  const ev = event as { type?: unknown; costUsd?: unknown; sessionCostUsd?: unknown; at?: unknown; model?: unknown; tokens?: unknown };
  if (ev.type !== 'turn-end' || !('sessionCostUsd' in ev)) return null;
  if (ev.costUsd != null) return null; // the engine priced it; `turnCostOf` owns that record
  const t = ev.tokens && typeof ev.tokens === 'object' ? ev.tokens as Record<string, unknown> : null;
  if (!t) return null;
  const input = tokenCount(t.input); const output = tokenCount(t.output);
  const cacheRead = tokenCount(t.cacheRead); const cacheWrite = tokenCount(t.cacheWrite);
  if (input == null || output == null || cacheRead == null || cacheWrite == null) return null;
  if (input + output + cacheRead + cacheWrite <= 0) return null;
  if (typeof ev.model !== 'string' || ev.model.length === 0 || ev.model.length > 200) return null;
  if (typeof ev.at !== 'string') return null;
  const at = new Date(ev.at);
  if (Number.isNaN(at.getTime())) return null;
  if (!fireworksServingPrice(ev.model)) return null; // a Fireworks serving model's row: never another model guessed
  const usd = priceRow({ model: ev.model, provider: 'claude', input, output, cacheRead, cacheCreate: cacheWrite, cacheCreate1h: 0, reasoning: 0 }, at.toISOString().slice(0, 10));
  if (usd == null || usd <= 0) return null;
  return { costUsd: usd, at };
}

/** saveTurnCost, for the estimate column: same once-guard, so a turn counted for engine cost can't also count here. */
export async function saveTurnEstimate(projectId: string, workstreamId: string, cost: TurnCost): Promise<boolean> {
  const written = await prisma.$executeRaw`
    UPDATE "workstreams" SET "costEstimatedUsd" = COALESCE("costEstimatedUsd", 0) + ${cost.costUsd}, "costTurnAt" = ${cost.at}
    WHERE "id" = ${workstreamId} AND "projectId" = ${projectId}
      AND ("costTurnAt" IS NULL OR "costTurnAt" < ${cost.at})`;
  return written > 0;
}

// Each workstream's writes still out, chained: the box sends a session's turn-ends in order, and the relay handles
// them in order, but doesn't wait for a write, and two writes on the pool's connections could land the other way
// round. The later turn's would then move costTurnAt past the earlier one's, which the guard would then refuse for
// good. Chained, each lands after the one before it.
const pending = new Map<string, Promise<void>>();

/**
 * saveTurnCost, after any of the same workstream's still out; never rejects (a failed write goes to `onError` and
 * the next one still runs, even when `onError` throws). The relay calls it without waiting.
 */
export function queueTurnCost(projectId: string, workstreamId: string, cost: TurnCost, onError: (err: unknown) => void): Promise<void> {
  return queueTurnWrite(projectId, workstreamId, () => saveTurnCost(projectId, workstreamId, cost), onError);
}

/** queueTurnCost, for the estimate column: the same workstream's writes chain, whichever column they land in. */
export function queueTurnEstimate(projectId: string, workstreamId: string, cost: TurnCost, onError: (err: unknown) => void): Promise<void> {
  return queueTurnWrite(projectId, workstreamId, () => saveTurnEstimate(projectId, workstreamId, cost), onError);
}

function queueTurnWrite(projectId: string, workstreamId: string, write: () => Promise<boolean>, onError: (err: unknown) => void): Promise<void> {
  const next = (pending.get(workstreamId) ?? Promise.resolve())
    .then(write)
    // A callback that throws mustn't leave a rejection in the chain: every later write would skip.
    .then(() => undefined, err => { try { onError(err); } catch { /* reported as best it could be */ } });
  pending.set(workstreamId, next);
  void next.then(() => { if (pending.get(workstreamId) === next) pending.delete(workstreamId); });
  return next;
}
