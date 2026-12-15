// Idle compaction: compact a long Claude chat that
// has sat idle for almost an hour, before its one-hour prompt cache goes cold,
// for an owner who has the setting on (services/idleCompactionSetting.ts).
//
// Each process follows the chats its own boxes relay (onChatEvent) and keeps,
// per chat, what the sweep needs: whether the last turn was the owner's own
// Claude turn, how big its context was at its last request, when that request
// was, and whether it wrote the one-hour cache. Memory only: a chat idle
// across a restart isn't compacted.
//
// The compact goes through the same path as the chat's Compact button
// (routes/chat.ts chatContextFor), so it is refused for an ask, a live
// automation run, a terminal that holds the session, a chat on another
// backend, and a box that isn't connected, and the box refuses it while a turn
// runs or one is queued. It never wakes a box. A session above the unattended
// permission ceiling (Full access) is refused, never lowered (another mode would
// miss its cache), unless its owner has chat-idle-compaction-full-access-enabled:
// then it runs as bypassPermissions, isolated from the box user's and the
// checkout's Claude config.
// The relay keeps the turn quiet (chatRunner.ts expectQuietCompact): no Working
// status, no turn push, no move of the box's idle clock.
import { onChatEvent, expectQuietCompact, cancelQuietCompact, type ChatEventSeen } from './chatRunner';
import { hasHeld } from './chatHeld';
import { idleCompactionFullAccess, idleCompactionOn } from './idleCompactionSetting';
import { recordProductEvent } from './productEvents';
import { failRoot, traceSweep } from './tracing/spans';
import { prisma } from '../db';
import type { FlagUser } from './featureFlags';

/** The smallest context worth compacting: below it, too few people come back to pay for one. */
export const IDLE_COMPACT_MIN_TOKENS = 150_000;
/** How long after the chat's last request the compact goes out: inside the hour its cache lasts. */
export const IDLE_COMPACT_AFTER_MS = 53 * 60_000;
/**
 * How long after the sweep's try our compact's turn-start may come: a compact that starts later is someone else's
 * (the Compact button's), and one that never started is forgotten. A minute past chatRunner.ts's two-minute quiet
 * mark, which starts after the lookups, so a compact still quiet is always recorded (Devin on #2355).
 */
const SENT_TURN_MS = 3 * 60_000;
/** Past this the cache is presumed cold: a compact would rewrite the whole context itself, so none is sent. */
export const IDLE_COMPACT_COLD_MS = 58 * 60_000;
const SWEEP_MS = 60_000;
/** A chat nobody has touched for this long is forgotten. */
const FORGET_MS = 3 * 60 * 60_000;

export interface IdleChat {
  projectId: string;
  workstreamId: string;
  instanceId: string;
  /** The last turn other than a compact was the owner's own, on Claude through Anthropic. */
  eligible: boolean;
  /** The main thread's context at its last request (input + cache read + cache write). */
  contextTokens: number;
  /** When that request was: its cache's hour runs from here. 0 until there is one. */
  cacheAt: number;
  /** The chat's last relayed event: one silent this long is forgotten, a turn whose end never came included. */
  seenAt: number;
  /** The cache those requests last wrote is the one-hour one (a box on the five-minute cache never qualifies). */
  oneHour: boolean;
  running: boolean;
  /** The running turn is a compact: its requests read the old context and say nothing of what is left. */
  compacting: boolean;
  /** Compacted, or tried, this idle period; the next request of a turn other than a compact clears it. */
  done: boolean;
  /** A try is in flight. */
  trying: boolean;
  /**
   * Our compact was taken: recorded as chat.idle_compacted when its turn ends. Only a compact turn that starts
   * within SENT_TURN_MS of the send is ours; any other turn's start drops it (Bugbot on #2355). fullAccess: it ran
   * as bypassPermissions under chat-idle-compaction-full-access-enabled. readOnly: why the box ran it read-only, from
   * its turn-start, which may come before the send's 202 does (Bugbot on #2357).
   */
  sent: { ownerId: string; contextTokens: number; idleMinutes: number; at: number; fullAccess: boolean; readOnly: string | null } | null;
}

const chats = new Map<string, IdleChat>();

/** A compact asked as bypass that the box ran read-only: the audit's correction, and no Full access on its event. */
function ranReadOnly(c: IdleChat, sent: NonNullable<IdleChat['sent']>): void {
  sent.fullAccess = false;
  console.log('[IDLE-COMPACT-FULL-ACCESS] %s/%s ran read-only instead: %s', c.projectId, c.workstreamId, sent.readOnly);
}
const keyOf = (projectId: string, workstreamId: string) => `${projectId}|${workstreamId}`;

interface Usage { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_creation?: { ephemeral_1h_input_tokens?: unknown; ephemeral_5m_input_tokens?: unknown } }
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function mainThreadUsage(event: unknown): Usage | null {
  const ev = event as { type?: unknown; parent_tool_use_id?: unknown; message?: { model?: unknown; usage?: Usage } } | null;
  if (!ev || ev.type !== 'assistant' || ev.parent_tool_use_id) return null;
  const m = ev.message;
  if (!m || m.model === '<synthetic>' || !m.usage) return null;
  return m.usage;
}

/** The context a main-thread assistant message reports, or null (frontend/src/chat/contextUsage.ts withMessageUsage). */
export function mainThreadContext(event: unknown): number | null {
  const u = mainThreadUsage(event);
  if (!u) return null;
  const total = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  return total > 0 ? total : null;
}

/**
 * Which cache a request wrote: '1h' only when every write went to the one-hour cache, '5m' when any went to the
 * five-minute one (or the split is missing), null when it wrote nothing (a read keeps the tier it read).
 */
export function cacheTierOf(u: Usage): '1h' | '5m' | null {
  const written = n(u.cache_creation_input_tokens);
  const split = u.cache_creation;
  if (!split) return written > 0 ? '5m' : null;
  if (n(split.ephemeral_5m_input_tokens) > 0) return '5m';
  if (n(split.ephemeral_1h_input_tokens) > 0) return '1h';
  return written > 0 ? '5m' : null;
}

/** Fold one relayed chat event into what the sweep knows of its chat. */
export function noteChatEvent(seen: ChatEventSeen, now: number = Date.now()): void {
  if (!seen.workstreamId) return;
  const ev = seen.event as { type?: unknown; compact?: unknown; ownerTurn?: unknown; engine?: unknown; exitCode?: unknown; readOnly?: unknown } | null;
  if (!ev || typeof ev.type !== 'string') return;
  const key = keyOf(seen.projectId, seen.workstreamId);
  let c = chats.get(key);
  if (ev.type === 'turn-start') {
    if (!c) {
      c = {
        projectId: seen.projectId, workstreamId: seen.workstreamId, instanceId: seen.instanceId, eligible: false, contextTokens: 0,
        cacheAt: 0, seenAt: now, oneHour: false, running: true, compacting: false, done: false, trying: false, sent: null,
      };
      chats.set(key, c);
    }
    c.seenAt = now;
    c.instanceId = seen.instanceId;
    c.running = true;
    // Ours only if it starts soon after the send; any other turn means ours never started.
    if (c.sent && (ev.compact !== true || now - c.sent.at > SENT_TURN_MS)) c.sent = null;
    if (ev.compact === true) {
      // The box ran it read-only (its own check of the checkout, turnModeFor). Asked as bypass, the audit says so, and
      // the event doesn't count it as Full access (Devin on #2357); before the 202, the send does both (Bugbot on #2357).
      if (c.sent && typeof ev.readOnly === 'string') {
        c.sent.readOnly = ev.readOnly;
        if (c.sent.fullAccess) ranReadOnly(c, c.sent);
      }
      // Any compact, the button's or ours: what follows is a summary, nothing left to compact this idle period.
      c.compacting = true;
      c.contextTokens = 0;
      c.done = true;
      return;
    }
    c.compacting = false;
    // The owner's own Claude turn (no engine tag). turn-start says nothing of an ask or another backend, which
    // chatContextFor refuses anyway (ask-chat, context-unsupported), as the Compact button's is (Bugbot on #2355).
    c.eligible = ev.ownerTurn === true && ev.engine === undefined;
    return;
  }
  if (!c) return;
  c.seenAt = now;
  if (ev.type === 'turn-end') {
    c.running = false;
    if (c.compacting && c.sent) {
      // Only a clean exit: a lost turn ends with a null exit code, whether or not its process ever started.
      const outcome = ev.exitCode === 0 ? 'ok' : 'failed';
      recordProductEvent('chat.idle_compacted', { user: c.sent.ownerId, box: c.instanceId }, {
        project: c.projectId, outcome, contextTokens: c.sent.contextTokens, idleMinutes: c.sent.idleMinutes, fullAccess: c.sent.fullAccess,
      });
      console.log('[IDLE-COMPACT] %s/%s compact turn ended: %s', c.projectId, c.workstreamId, outcome);
    }
    c.compacting = false;
    c.sent = null;
    return;
  }
  // Only a model request moves the clock: a local command (/context) makes none, and leaves the cache as it was.
  if (c.compacting) return;
  const u = mainThreadUsage(seen.event);
  const tokens = mainThreadContext(seen.event);
  if (!u || tokens == null) return;
  c.contextTokens = tokens;
  c.cacheAt = now;
  const tier = cacheTierOf(u);
  if (tier) c.oneHour = tier === '1h';
  c.done = false;
}

export type IdleCompactOutcome = 'sent' | 'off' | 'held' | 'desktop' | 'gone' | 'refused' | 'failed';

/** routes/chat.ts chatContextFor, given at startup so this service doesn't import a route. */
export type CompactChat = (ownerId: string, projectId: string, body: Record<string, unknown>, ldUser: FlagUser, opts: { unattended: boolean; fullAccess: boolean }) => Promise<{ status: number; body: unknown }>;

/** The chats due a compact now: idle 53 to 58 minutes since their last request, big enough, the owner's, not yet tried. */
export function dueChats(now: number = Date.now()): IdleChat[] {
  const due: IdleChat[] = [];
  for (const [key, c] of chats) {
    const idle = now - c.cacheAt;
    if (!c.trying && now - c.seenAt > FORGET_MS) { chats.delete(key); continue; }
    if (c.done || c.trying || c.running || !c.eligible || !c.oneHour || c.contextTokens < IDLE_COMPACT_MIN_TOKENS) continue;
    if (idle < IDLE_COMPACT_AFTER_MS || idle >= IDLE_COMPACT_COLD_MS) continue;
    due.push(c);
  }
  return due;
}

/**
 * Compact one chat, if its owner has the setting on, nothing waits to be sent to it, and the desktop doesn't hold
 * it. The setting being off or a held message is checked again next minute, inside the window; anything else ends
 * this idle period's try.
 */
export async function compactIdleChat(c: IdleChat, compact: CompactChat, now: number = Date.now()): Promise<IdleCompactOutcome> {
  c.trying = true;
  try {
    // By id, as it is now: a chat renamed while it sat is compacted under its new name (Bugbot on #2355).
    const ws = await prisma.workstream.findUnique({
      where: { id: c.workstreamId },
      select: { name: true, projectId: true, chatHolder: true, project: { select: { userId: true } } },
    });
    if (!ws || ws.projectId !== c.projectId || !ws.project?.userId) { c.done = true; return 'gone'; }
    // The desktop's thread drives it (services/chatHolder.ts): a compact would take the session back from it.
    if (ws.chatHolder === 't3') { c.done = true; return 'desktop'; }
    const owner = await prisma.user.findUnique({
      where: { id: ws.project.userId },
      select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true, idleCompaction: true },
    });
    if (!owner) { c.done = true; return 'gone'; }
    if (!(await idleCompactionOn(owner))) return 'off';
    // A message held for this chat goes first (services/chatHeld.ts); compacting under it would make it wait.
    if (await hasHeld(c.workstreamId)) return 'held';
    // A Full access session is refused unless its owner allows it to run as bypass with nobody watching (the flag).
    const fullAccess = await idleCompactionFullAccess(owner);
    c.done = true;
    // Taken before the send: the compact's turn-start can arrive while it is in flight, and zeroes the chat's count
    // (Bugbot on #2355). Recorded once that turn ends (noteChatEvent): a 202 is only the box taking it.
    const sent = { ownerId: owner.id, contextTokens: c.contextTokens, idleMinutes: Math.round((now - c.cacheAt) / 60_000), at: now, fullAccess: false, readOnly: null as string | null };
    c.sent = sent;
    expectQuietCompact(c.projectId, c.workstreamId);
    let r: { status: number; body: unknown };
    try {
      r = await compact(owner.id, c.projectId, { workstream: ws.name, action: 'compact' }, owner, { unattended: true, fullAccess });
    } catch (err) {
      c.sent = null;
      cancelQuietCompact(c.projectId, c.workstreamId);
      failRoot(err);
      console.error('[IDLE-COMPACT] %s/%s failed: %s', c.projectId, c.workstreamId, err instanceof Error ? err.message : String(err));
      return 'failed';
    }
    if (r.status !== 202) {
      c.sent = null;
      cancelQuietCompact(c.projectId, c.workstreamId);
      const code = (r.body as { code?: unknown } | null)?.code;
      console.log('[IDLE-COMPACT] %s/%s not compacted: %d %s', c.projectId, c.workstreamId, r.status, typeof code === 'string' ? code : '');
      return 'refused';
    }
    if ((r.body as { unattendedBypass?: unknown } | null)?.unattendedBypass === true) {
      // The audit line for the trust call: a bypass turn nobody watched.
      sent.fullAccess = true;
      // The box's word that it checked the checkout (agent chat-compact-unchanged-v1), which the route requires.
      const guard = (r.body as { checkoutUnchanged?: unknown }).checkoutUnchanged === true
        ? "on the checkout unchanged since the owner's last turn"
        : 'with no checkout check from the box';
      // And that it started it with none of the box user's or the checkout's Claude config (chat-compact-isolated-v1).
      const isolation = (r.body as { isolated?: unknown }).isolated === true
        ? "isolated from the box user's and the checkout's Claude config"
        : 'with no word from the box that it was isolated';
      console.log('[IDLE-COMPACT-FULL-ACCESS] %s/%s compacting, asked as bypassPermissions, unattended, %s, %s, for owner %s (chat-idle-compaction-full-access-enabled) at %d tokens after %d min idle', c.projectId, c.workstreamId, guard, isolation, owner.id, sent.contextTokens, sent.idleMinutes);
      // Its turn-start came first and said it ran read-only.
      if (sent.readOnly !== null) ranReadOnly(c, sent);
      return 'sent';
    }
    console.log('[IDLE-COMPACT] %s/%s compacting at %d tokens after %d min idle', c.projectId, c.workstreamId, sent.contextTokens, sent.idleMinutes);
    return 'sent';
  } finally {
    c.trying = false;
  }
}

/** One sweep: try every chat that is due. */
export async function sweepIdleChats(compact: CompactChat, now: number = Date.now()): Promise<void> {
  await Promise.all(dueChats(now).map(c => compactIdleChat(c, compact, now).catch(err => {
    // Caught, so the sweep's root span keeps it only if marked (docs/agents/gotchas.md, server tracing).
    failRoot(err);
    console.error('[IDLE-COMPACT] sweep failed:', err instanceof Error ? err.message : String(err));
  })));
}

let timer: ReturnType<typeof setInterval> | null = null;
let unsubscribe: (() => void) | null = null;

/** Every process: follow its boxes' chats, and once a minute compact the ones due. */
export function startIdleCompaction(compact: CompactChat): void {
  if (timer) return;
  unsubscribe = onChatEvent(seen => noteChatEvent(seen));
  const sweep = traceSweep('idle-compaction', () => sweepIdleChats(compact));
  timer = setInterval(() => {
    void sweep().catch(err => console.error('[IDLE-COMPACT] sweep failed:', err instanceof Error ? err.message : String(err)));
  }, SWEEP_MS);
  timer.unref?.();
}

export function stopIdleCompaction(): void {
  if (timer) { clearInterval(timer); timer = null; }
  unsubscribe?.(); unsubscribe = null;
}

export function resetIdleCompactionForTests(): void {
  stopIdleCompaction();
  chats.clear();
}
