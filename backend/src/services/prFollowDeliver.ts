/**
 * Sending a following session its update ("The
 * update"). The watcher (prFollowWatch.ts) hands over a session's follows once
 * one is due; this decides whether the session can take an update now and, if
 * so, sends the one message (prFollowMessage.ts) as a turn of its chat.
 *
 * - Never into a running turn: a session whose turn is running waits, and its
 *   changes keep piling up, so the turn's end gets one update with all of them.
 * - A parked box (stopped, hibernated) is woken through the chat's own wake: the
 *   send is the owner's, so it starts the box and the update waits in the session,
 *   shown there like any message sent to a parked box, until the box is up
 *   (routes/chat.ts holdIfContinuing). Nothing is sent to a box on its way up or
 *   down, or to one that's gone: a terminated box's chat continues on a new box
 *   only when its person sends, never for an update.
 * - Only the owner's own session: starting a box is the owner's alone.
 */

import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { isProjectAgentConnected } from './agentRegistry';
import type { FollowRow } from './prFollowWatch';
import { isLoud, mergePending, readPending, readSnapshot, type FollowInstruction, type FollowPending } from './prFollow';
import { followUpdateText } from './prFollowMessage';
import { getStatus } from './status';
import * as tmux from './tmux';

export interface SessionFacts {
  projectId: string;
  workstream: string;
  ownerId: string;
  archived: boolean;
  box: { status: string; kind: string } | null;
  connected: boolean;
  /** The chat's turn is running (its status is working). */
  turnRunning: boolean;
}

export type DeliveryDecision =
  | { act: 'send'; via: 'ready' | 'parked' }
  | { act: 'wait'; why: string }
  | { act: 'gone' };

const PARKED = new Set(['stopped', 'hibernated']);

export function deliveryDecision(f: SessionFacts | null, followUserId: string): DeliveryDecision {
  if (!f || f.archived || f.ownerId !== followUserId) return { act: 'gone' };
  // A project with no box can't run a chat turn (chatRunner.ts chatTargetError refuses one, no-box), and the chat
  // treats it as a box terminated (chatNewBox.ts sendPlanFor): the update waits, as for any box gone, and only the
  // person's own send continues the chat onto a new one (review, Devin and Bugbot, #2035).
  if (!f.box) return { act: 'wait', why: 'no box' };
  if (PARKED.has(f.box.status)) return f.box.kind === 'ec2' ? { act: 'send', via: 'parked' } : { act: 'wait', why: `box ${f.box.status}` };
  if (f.box.status !== 'ready') return { act: 'wait', why: `box ${f.box.status}` };
  if (!f.connected) return { act: 'wait', why: 'box agent not connected' };
  if (f.turnRunning) return { act: 'wait', why: 'a turn is running' };
  return { act: 'send', via: 'ready' };
}

/**
 * Sends an update as a turn of the chat, as its owner, queued after any turn running; routes/chat.ts's, handed in by
 * index.ts. Not ready is tried on a later tick; refused (anything that clears by waiting) after the gap; gone (one
 * of the few refusals waiting can't clear: routes/chat.ts followSendResult) ends the follows.
 */
export type FollowChatSender = (n: { userId: string; projectId: string; workstream: string; text: string; sendId?: string }) =>
  Promise<{ kind: 'sent' } | { kind: 'not-ready' } | { kind: 'refused'; error: string } | { kind: 'gone'; error: string }>;

let chatSender: FollowChatSender | null = null;

export function setFollowChatSender(fn: FollowChatSender | null): void {
  chatSender = fn;
}

export interface DeliverDeps {
  facts: (workstreamId: string) => Promise<SessionFacts | null>;
  send: () => FollowChatSender | null;
  /**
   * The claim, before the send: what waited is cleared and the gap starts. An update is sent at most once: a send
   * that lands is never sent again, whatever happens to this process after (Bugbot and Devin, #2041). Returns the
   * ids it claimed: a follow ended (unfollowed) or replaced (followed again) since it was read isn't one of them.
   */
  claim: (ids: string[], at: Date) => Promise<string[]>;
  /**
   * The send didn't land (the chat not ready, or refused): what waited goes back on the rows as it was. Refused keeps
   * the gap (`keepGap`), so it's tried again after it; not ready doesn't.
   */
  restore: (rows: FollowRow[], at: Date, keepGap: boolean) => Promise<void>;
  end: (ids: string[], at: Date) => Promise<void>;
  /** Changes waited past FOLLOW_GIVE_UP_MS: dropped, the follow kept. */
  giveUp: (ids: string[], at: Date) => Promise<void>;
  /**
   * Which of these follows are still live now, with their instruction now: one unfollowed since the tick read it
   * sends nothing, and one switched between Act on it and Just tell me goes with the new one.
   */
  live?: (ids: string[]) => Promise<Map<string, FollowInstruction>>;
}

/**
 * The facts the decision runs on, from this process: its agent sockets and status cache. Delivery runs on the lease
 * holder (startLeaderWork), which is the one serving process, so it holds the box agents' sockets, as every other
 * leader-only send does (startAskNoticeSweep's notices, the automation scheduler). During a deploy's overlap a
 * draining process refuses new agent sockets and closes the box agents' within ORCHESTRATOR_DRAIN_GRACE_MS (120 s in
 * production, 45 s by default), so an agent there looks disconnected for about
 * two minutes: the update waits a few ticks, inside FOLLOW_GIVE_UP_MS, and nothing is dropped (Bugbot, #2035).
 */
export async function sessionFacts(workstreamId: string): Promise<SessionFacts | null> {
  const ws = await prisma.workstream.findUnique({
    where: { id: workstreamId },
    select: {
      name: true, archived: true,
      project: { select: { id: true, name: true, userId: true, archived: true, instanceId: true, user: { select: { unixUsername: true } }, instance: { select: { status: true, kind: true } } } },
    },
  });
  if (!ws) return null;
  const p = ws.project;
  const session = tmux.sessionName(p.user.unixUsername, p.name, 'agent', ws.name);
  return {
    projectId: p.id,
    workstream: ws.name,
    ownerId: p.userId,
    archived: ws.archived || p.archived,
    box: p.instance ? { status: p.instance.status, kind: p.instance.kind } : null,
    connected: isProjectAgentConnected({ userId: p.userId, instanceId: p.instanceId }),
    turnRunning: getStatus(session, p.instanceId).status === 'working',
  };
}

/**
 * DeliverDeps.claim against the database: one row at a time (an update covers at most MAX_PRS_PER_UPDATE), so each
 * says whether it was still there to claim, all in one transaction, so a write that fails rolls back the claims before
 * it and nothing is cleared without going (Devin, #2041).
 */
export async function claimFollows(ids: string[], at: Date): Promise<string[]> {
  return prisma.$transaction(async tx => {
    const claimed: string[] = [];
    for (const id of ids) {
      const r = await tx.prFollow.updateMany({ where: { id, endedAt: null }, data: { deliveredAt: at, pending: Prisma.DbNull, pendingSince: null } });
      if (r.count) claimed.push(id);
    }
    return claimed;
  });
}

/**
 * DeliverDeps.restore against the database: an update that didn't go goes back on its follows, checked against the PR
 * as it is now and under anything a read recorded since the claim. All its follows in one transaction, as the claim
 * was, each row locked while it's read and written: a restore lands whole or not at all, never leaving some follows
 * claimed and others put back (Bugbot, #2041). One that fails whole means the database is failing; the claim then
 * stands (an update is sent at most once) and the caller says so.
 */
export async function restoreFollows(rows: FollowRow[], at: Date, keepGap: boolean): Promise<void> {
  await prisma.$transaction(async tx => {
    for (const r of rows) {
      const [cur] = await tx.$queryRaw<{ pending: unknown; pendingSince: Date | null; snapshot: unknown }[]>`
        SELECT "pending", "pendingSince", "snapshot" FROM "pr_follows" WHERE "id" = ${r.id} AND "endedAt" IS NULL FOR UPDATE`;
      if (!cur) {
        // Ended since the claim (unfollowed): nothing to put back, but the claim's time comes off it, so a send that
        // didn't go doesn't start the session's gap through it (lastDelivered counts ended follows; Bugbot, #2041).
        // By the PR, not the row: following again since makes a new row carrying the old one's deliveredAt, the claim's
        // time included, and deletes the old (routes/follows.ts), so the claim's time comes off that one too (Bugbot).
        if (!keepGap) {
          await tx.prFollow.updateMany({
            where: { workstreamId: r.workstreamId, repo: r.repo, number: r.number, deliveredAt: at },
            data: { deliveredAt: r.deliveredAt },
          });
        }
        continue;
      }
      const pending = restoredPending(r.pending, readPending(cur.pending), readSnapshot(cur.snapshot));
      // As a read sets it: only while something worth an update waits, from the earliest it began to.
      const since = [r.pendingSince, cur.pendingSince].filter((d): d is Date => d != null).sort((a, b) => a.getTime() - b.getTime())[0] ?? at;
      await tx.prFollow.update({
        where: { id: r.id },
        data: {
          pending: pending ? (pending as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          pendingSince: pending?.changes.some(isLoud) ? since : null,
          deliveredAt: keepGap ? at : r.deliveredAt,
        },
      });
    }
  });
}

const defaultDeps: DeliverDeps = {
  facts: sessionFacts,
  send: () => chatSender,
  claim: claimFollows,
  restore: restoreFollows,
  async giveUp(ids) {
    await prisma.prFollow.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { pending: Prisma.DbNull, pendingSince: null } });
  },
  async live(ids) {
    const rows = await prisma.prFollow.findMany({ where: { id: { in: ids }, endedAt: null }, select: { id: true, instruction: true } });
    return new Map(rows.map(r => [r.id, r.instruction === 'tell' ? 'tell' : 'act'] as const));
  },
  async end(ids, at) {
    await prisma.prFollow.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { endedAt: at, endReason: 'gone', pending: Prisma.DbNull, pendingSince: null } });
  },
};

/**
 * What an update that didn't go puts back on its follow: its own changes checked against the PR as the follow's
 * snapshot has it now (a conflict since cleared, an approval undone, a failure pushed over no longer goes), with any a
 * read recorded since the claim merged after them (mergePending's rules). Null when nothing is left (Bugbot, #2041).
 */
export function restoredPending(
  old: FollowPending | null, newer: FollowPending | null, snap: { head: string | null; mergeable: string | null; reviewDecision: string | null } | null,
): FollowPending | null {
  const has = (p: FollowPending | null): p is FollowPending => !!p && p.changes.length > 0;
  if (!has(old)) return has(newer) ? newer : null;
  // Never read (no snapshot): nothing to check against, so as it was, anything newer after it.
  if (!snap) return has(newer) ? { changes: [...old.changes, ...newer.changes], dropped: old.dropped + newer.dropped } : old;
  const merged = mergePending(old, newer?.changes ?? [], { head: snap.head, mergeable: snap.mergeable, reviewDecision: snap.reviewDecision });
  return merged.changes.length ? { ...merged, dropped: merged.dropped + (newer?.dropped ?? 0) } : null;
}

/** The most PRs one update carries; the rest wait for the next one (the gap applies to the session, not the PR). */
export const MAX_PRS_PER_UPDATE = 10;
/**
 * Changes that have waited this long without going (a box that never comes back, a chat that refuses every
 * time) are dropped, the follow kept: as an ask's notice gives up after a day (askNotice.ts NOTICE_GIVE_UP_MS).
 */
export const FOLLOW_GIVE_UP_MS = 24 * 60 * 60_000;

/**
 * The send id of an update (chatSendId: the box takes a send id once, agent/chat-send-ids.js): the same follows and
 * the same waiting changes give the same id, so an update sent but not marked delivered (a database error after the
 * 202, a retry) is never a second turn. New changes since give a new id (Bugbot, #2035).
 */
export function followSendId(rows: Pick<FollowRow, 'id' | 'pendingSince' | 'pending'>[]): string {
  // Canonical: `pending` comes back from jsonb with its keys in jsonb's order, not the order it was written in, so the
  // tick that sent and the one that retries must hash the same thing (Bugbot, #2035).
  const key = canonical([...rows].sort((a, b) => a.id.localeCompare(b.id)).map(r => [r.id, r.pendingSince?.getTime() ?? null, r.pending]));
  return `follow-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
}

/** JSON with every object's keys sorted: the same value, however its keys were ordered, is the same string. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Why each session last waited, so a wait is logged once, not every minute. */
const lastWait = new Map<string, string>();

/** An update that didn't go, put back; one that can't be (the database failing) is said, since its changes are lost. */
async function putBack(rows: FollowRow[], at: Date, keepGap: boolean, where: string, deps: DeliverDeps): Promise<void> {
  try {
    await deps.restore(rows, at, keepGap);
  } catch (err) {
    console.error(`[FOLLOW] ${where}: the update didn't go and couldn't be put back, so its changes are lost: ${(err as Error).message}`);
    throw err;
  }
}

/** One session's due follows (all of one workstream): the update sent, or why not. */
export async function deliverFollowUpdate(rows: FollowRow[], now: number, deps: DeliverDeps = defaultDeps): Promise<DeliveryDecision['act'] | 'not-ready' | 'refused'> {
  const waiting = rows.filter(r => r.pending?.changes.length);
  // The tick read these a while ago: a follow unfollowed (or merged) since then is dropped here, just before the send.
  const live = deps.live && waiting.length ? await deps.live(waiting.map(r => r.id)) : null;
  let sendable = live ? waiting.filter(r => live.has(r.id)).map(r => ({ ...r, instruction: live.get(r.id)! })) : waiting;
  if (!sendable.length) return 'wait';
  const ws = sendable[0].workstreamId;
  const at = new Date(now);
  const facts = await deps.facts(ws);
  // Only the session owner's follows are its: anyone else's (a share can't make one, but nothing here assumes it)
  // ends alone, never the owner's with it, and never goes out in the owner's send (review, #2035).
  const others = facts ? sendable.filter(r => r.userId !== facts.ownerId) : [];
  if (others.length) {
    await deps.end(others.map(r => r.id), at);
    console.log(`[FOLLOW] ${others.map(r => `${r.repo}#${r.number}`).join(', ')} → session ${ws}: not the session owner's; those follows end`);
    sendable = sendable.filter(r => !others.includes(r));
    if (!sendable.length) return 'gone';
  }
  // A session that's gone (archived, not the owner's) ends its follows before anything else: dropping its stale
  // changes first would leave the follows read forever, with nothing ever due again (Bugbot, #2035).
  const decision = deliveryDecision(facts, facts?.ownerId ?? sendable[0].userId);
  if (decision.act === 'gone') {
    await deps.end(sendable.map(r => r.id), at);
    lastWait.delete(ws);
    console.log(`[FOLLOW] ${sendable.map(r => `${r.repo}#${r.number}`).join(', ')} → session ${ws}: the session is gone; the follows end`);
    return 'gone';
  }
  // Waited a day without going: dropped, so a session that can't take them doesn't carry them forever.
  const stale = sendable.filter(r => r.pendingSince && now - r.pendingSince.getTime() > FOLLOW_GIVE_UP_MS);
  if (stale.length) {
    await deps.giveUp(stale.map(r => r.id), at);
    console.warn(`[FOLLOW] ${stale.map(r => `${r.repo}#${r.number}`).join(', ')} → session ${ws}: changes waited over a day; dropped`);
    sendable = sendable.filter(r => !stale.includes(r));
    // Only quiet changes left (checks passed, a comment from someone not quoted): they wait for one worth an update,
    // as they would have with nothing stale, rather than start a parked box by themselves (review, #2035).
    if (!sendable.some(r => r.pending!.changes.some(isLoud))) return 'wait';
  }
  // The oldest waiting first, at most MAX_PRS_PER_UPDATE: the rest go in the next update.
  sendable = [...sendable].sort((a, b) => (a.pendingSince?.getTime() ?? now) - (b.pendingSince?.getTime() ?? now)).slice(0, MAX_PRS_PER_UPDATE);
  const ids = sendable.map(r => r.id);
  const where = `${sendable.map(r => `${r.repo}#${r.number}`).join(', ')} → session ${ws}`;
  if (decision.act === 'wait') {
    if (lastWait.get(ws) !== decision.why) console.log(`[FOLLOW] ${where}: the update waits (${decision.why})`);
    lastWait.set(ws, decision.why);
    return 'wait';
  }
  const send = deps.send();
  if (!send || !facts) return 'not-ready';
  // Claimed before it's sent: a send that lands is never sent again (the mark after it could fail, the process could
  // stop). The send id, of exactly what goes, still covers the one gap left: a send the box took though its answer
  // never came back (a timeout), restored and sent again unchanged, is answered as the first (agent/chat-send-ids.js).
  const claimed = new Set(await deps.claim(ids, at));
  // A follow unfollowed or followed again since the recheck above isn't claimed, and nothing of it goes: with none
  // claimed, nothing is sent and no box is woken (Bugbot, #2041).
  if (claimed.size < sendable.length) {
    console.log(`[FOLLOW] ${where}: ${sendable.length - claimed.size} ended since the tick read them; not in the update`);
    sendable = sendable.filter(r => claimed.has(r.id));
    if (!sendable.length) return 'wait';
  }
  const text = followUpdateText(sendable.map(r => ({ repo: r.repo, number: r.number, instruction: r.instruction, pending: r.pending! })));
  let r: Awaited<ReturnType<FollowChatSender>>;
  try {
    r = await send({ userId: sendable[0].userId, projectId: facts.projectId, workstream: facts.workstream, text, sendId: followSendId(sendable) });
  } catch (err) {
    await putBack(sendable, at, false, where, deps);
    throw err;
  }
  if (r.kind === 'not-ready') { await putBack(sendable, at, false, where, deps); return 'not-ready'; }
  lastWait.delete(ws);
  if (r.kind === 'gone') {
    await deps.end(sendable.map(f => f.id), at);
    console.warn(`[FOLLOW] ${where}: the chat refused the update, which waiting won't change; the follows end: ${r.error}`);
    // Nothing ran, so the claim's time comes off the ended follows, as for one unfollowed since the claim
    // (restoreFollows): following the PR again (after a Codex chat goes back to Claude, say) starts no gap through it
    // (Devin, #2041). A failure here costs one gap at most, so it's logged, not thrown.
    try {
      await deps.restore(sendable, at, false);
    } catch (err) {
      console.error(`[FOLLOW] ${where}: the claim's time couldn't come off the ended follows: ${(err as Error).message}`);
    }
    return 'gone';
  }
  if (r.kind === 'refused') {
    await putBack(sendable, at, true, where, deps);
    console.warn(`[FOLLOW] ${where}: the chat refused the update, tried again after the gap: ${r.error}`);
    return 'refused';
  }
  console.log(`[FOLLOW] ${where}: update sent (${decision.via === 'parked' ? 'its parked box is starting for it' : 'box ready'})`);
  return 'send';
}
