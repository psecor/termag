/**
 * The chat turns running on each box, as the orchestrator knows them: the
 * permission mode of each chat-send it dispatched, and the turn-start and
 * turn-end frames its relay (services/chatRunner.ts handleChatFrame) saw. The
 * MCP audit log (services/mcpAuditLog.ts) reads it to say which chat and turn
 * a `tools/call` most likely came from. In memory, so a lookup is a map read;
 * the orchestrator runs as one replica (docs/container-deploy.md).
 *
 * Nothing the box sends with a tool call is read: only what the orchestrator
 * itself dispatched and relayed. A box that runs a chat turn and a terminal
 * session at once can't be told apart here, which is why the audit says
 * "inferred".
 */

export interface RunningTurn {
  chatKey: string;
  turnId: string;
  // The permission mode the orchestrator last sent for the chat before the turn started; null when it sent none since it started.
  permissionMode: string | null;
  startedAt: number;
}

// A turn-end that never arrives (the box went away mid-turn) must not leave a turn "running" forever.
const TURN_TTL_MS = 12 * 60 * 60_000;
const MAX_PER_BOX = 50;
const MODE_TTL_MS = 24 * 60 * 60_000;

const SWEEP_EVERY_MS = 60_000;
let lastSweep = 0;

const running = new Map<string, Map<string, RunningTurn>>();
const modes = new Map<string, { mode: string; at: number }>();

/** A chat-send went to the box: the mode it asked for, which the chat's next turn-start picks up. */
export function noteChatDispatch(chatKey: string, permissionMode: unknown, now: number = Date.now()): void {
  if (typeof permissionMode !== 'string' || !chatKey) return;
  for (const [k, v] of modes) if (now - v.at > MODE_TTL_MS) modes.delete(k);
  modes.set(chatKey, { mode: permissionMode.slice(0, 40), at: now });
}

/** Drops every expired turn, and every box left with none, at most once a minute: a box that never reports again is not asked about. */
function sweep(now: number): void {
  if (now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  for (const instanceId of running.keys()) pruneBox(instanceId, now);
}

function pruneBox(instanceId: string, now: number): Map<string, RunningTurn> | undefined {
  const turns = running.get(instanceId);
  if (!turns) return undefined;
  for (const [id, t] of turns) if (now - t.startedAt > TURN_TTL_MS) turns.delete(id);
  if (turns.size === 0) {
    running.delete(instanceId);
    return undefined;
  }
  return turns;
}

/** A turn-start frame from the box's relay. */
export function noteTurnStart(instanceId: string, chatKey: string, turnId: string, now: number = Date.now()): void {
  sweep(now);
  let turns = running.get(instanceId);
  if (!turns) running.set(instanceId, turns = new Map());
  turns.set(turnId, { chatKey, turnId, permissionMode: modes.get(chatKey)?.mode ?? null, startedAt: now });
  if (turns.size > MAX_PER_BOX) {
    const oldest = [...turns.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    turns.delete(oldest.turnId);
  }
}

/** A turn-end frame. */
export function noteTurnEnd(instanceId: string, turnId: string): void {
  const turns = running.get(instanceId);
  if (!turns) return;
  turns.delete(turnId);
  if (turns.size === 0) running.delete(instanceId);
}

/** A relayed chat-event frame of the box's: its turn-start adds the turn, its turn-end removes it. */
export function noteChatFrame(instanceId: string, msg: Record<string, unknown>): void {
  const type = (msg.event as { type?: unknown } | null)?.type;
  if (typeof msg.turnId !== 'string' || !msg.turnId) return;
  if (type === 'turn-start' && typeof msg.chatKey === 'string') noteTurnStart(instanceId, msg.chatKey, msg.turnId);
  else if (type === 'turn-end') noteTurnEnd(instanceId, msg.turnId);
}

/** The turns dispatched to the box and not yet seen to end, oldest first. */
export function runningTurnsForBox(instanceId: string, now: number = Date.now()): RunningTurn[] {
  const turns = pruneBox(instanceId, now);
  if (!turns) return [];
  return [...turns.values()].sort((a, b) => a.startedAt - b.startedAt);
}

export function runningBoxCountForTests(): number {
  return running.size;
}

export function resetRunningTurnsForTests(): void {
  lastSweep = 0;
  running.clear();
  modes.clear();
}
