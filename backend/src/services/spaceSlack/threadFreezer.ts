/**
 * Freezing a channel's termag threads at link and unlink, on `slack_agent_threads.frozenAt` (M2):
 *
 * - at link, every thread in the channel, operator `personal` threads too,
 *   so a personal session never runs inside a space channel, and any space
 *   thread an earlier link's failed unlink freeze left behind. The same-space
 *   no-op's repeat (`repeat`) skips `space` threads, which are then the live
 *   link's own;
 * - at unlink, the channel's `space` threads.
 *
 * A thread already frozen keeps its first `frozenAt`. The rows are the
 * source of truth; this process's in-memory bindings (slack/session/claims.ts)
 * are updated too, so a thread loaded here sees the freeze at once. Another
 * process sees it when it reads the row.
 */
import { prisma } from '../../db';
import { setThreadBinding, threadBindingOf, threadKey } from '../../slack/session/claims';
import { isPersonalBinding, parseThreadScope, type ThreadBinding } from '../../slack/session/scope';
import type { ThreadFreezer } from './link';

type Where = { channelId: string; frozenAt: null; scope?: string | { not: string }; threadTs?: { in: string[] } };

type Client = Pick<typeof prisma, 'slackAgentThread'>;

/** Freezes the matching rows through Prisma (so @updatedAt and its UTC clock apply); returns the rows frozen. */
async function freezeRows(db: Client, where: Where, at: Date): Promise<{ threads: FrozenRow[]; count: number }> {
  const threads = await db.slackAgentThread.findMany({
    where, select: { channelId: true, threadTs: true, scope: true, spaceId: true, routeSeq: true },
  });
  if (!threads.length) return { threads, count: 0 };
  const done = await db.slackAgentThread.updateMany({ where: { ...where, threadTs: { in: threads.map(t => t.threadTs) } }, data: { frozenAt: at } });
  return { threads, count: done.count };
}

async function freeze(where: Where, at: Date): Promise<number> {
  const { threads, count } = await freezeRows(prisma, where, at);
  followBindings(threads, at);
  return count;
}

type FrozenRow = { channelId: string; threadTs: string; scope: string; spaceId: string | null; routeSeq: number | null };

/** This process's in-memory bindings follow the rows just frozen. */
function followBindings(threads: FrozenRow[], at: Date): void {
  for (const t of threads) {
    const key = threadKey(t.channelId, t.threadTs);
    // A binding this process holds is the newest; otherwise threadBindingOf
    // answers PERSONAL_BINDING for any unloaded thread, so build it from the row
    // instead, or a space or router thread would be written back as personal.
    const held = threadBindingOf(key);
    const binding: ThreadBinding = isPersonalBinding(held)
      ? { scope: parseThreadScope(t.scope), spaceId: t.spaceId ?? null, routeSeq: t.routeSeq ?? 0, frozenAt: null }
      : held;
    if (!binding.frozenAt) setThreadBinding(key, { ...binding, frozenAt: at });
  }
}

/**
 * The reconcile's retry of an unlink's freeze: the channel's unfrozen `space`
 * threads, only while its link row is still unlinked. The row is locked first
 * (as claimChannel locks), so a relink either committed before (and this sees
 * it linked, and freezes nothing) or waits until the freeze has committed.
 * The freeze itself is Prisma's updateMany, as for every other freeze.
 */
async function refreezeUnlinked(channelId: string, at: Date): Promise<number> {
  const { threads, count } = await prisma.$transaction(async tx => {
    const unlinked = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM space_channels WHERE "channelId" = ${channelId} AND "unlinkedAt" IS NOT NULL FOR UPDATE`;
    if (!unlinked.length) return { threads: [], count: 0 };
    // Lock the unfrozen threads too: a freeze another writer commits first is
    // re-checked out by FOR UPDATE, so its time is never overwritten here, in
    // the row or in this process's bindings.
    const open = await tx.$queryRaw<Array<{ threadTs: string }>>`
      SELECT "threadTs" FROM slack_agent_threads
      WHERE "channelId" = ${channelId} AND scope = 'space' AND "frozenAt" IS NULL FOR UPDATE`;
    if (!open.length) return { threads: [], count: 0 };
    return freezeRows(tx, { channelId, frozenAt: null, scope: 'space', threadTs: { in: open.map(t => t.threadTs) } }, at);
  });
  followBindings(threads, at);
  return count;
}

export const prismaThreadFreezer: ThreadFreezer = {
  freezeAtLink: (channelId, _spaceName, at, opts) =>
    freeze({ channelId, frozenAt: null, ...(opts?.repeat ? { scope: { not: 'space' } } : {}) }, at),
  freezeAtUnlink: (channelId, _spaceName, at) => freeze({ channelId, frozenAt: null, scope: 'space' }, at),
  spaceThreadCount: channelId => prisma.slackAgentThread.count({ where: { channelId, frozenAt: null, scope: 'space' } }),
  refreezeUnlinked,
  async unfrozenUnlinkedChannels() {
    const threads = await prisma.slackAgentThread.findMany({ where: { frozenAt: null, scope: 'space' }, select: { channelId: true }, distinct: ['channelId'] });
    if (!threads.length) return [];
    const rows = await prisma.spaceChannel.findMany({
      where: { channelId: { in: threads.map(t => t.channelId) }, unlinkedAt: { not: null } }, select: { channelId: true },
    });
    return rows.map(r => r.channelId);
  },
};
