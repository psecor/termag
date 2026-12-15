/**
 * The space orchestrator session's provenance state on `slack_agent_threads` (M2's migration 1: `mixedAt`,
 * `mixedReasons`, `memoryVersions`), behind provenance.ts's ThreadProvenanceStore. Keyed as the session layer
 * keys a thread, `<channel>:<threadTs>` (slack/session/claims.ts threadKey).
 *
 * Mixed only ever grows within a session: markMixed keeps the first `mixedAt` and merges the reasons, and the
 * memory snapshot is written once. A fresh session clears all three: Clear (claims.ts resetAgentConversation)
 * reaches it through clear.ts clearSpaceSession, which resets the box's chat first and clears these only if
 * nothing changed the row meanwhile (prismaClearDeps below; index.ts).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { sendForProject } from '../agentRegistry';
import { chatKeyFor } from '../chatRunner';
import type { ClearDeps } from './clear';
import { slackChatWorkstreamName } from './slackChat';
import { mergeReasons, type MixedReason, type StoredVersion, type ThreadProvenance, type ThreadProvenanceStore } from './provenance';

export interface ProvenanceDb {
  slackAgentThread: {
    findUnique(args: unknown): Promise<{ mixedAt: Date | null; mixedReasons: unknown; memoryVersions: unknown } | null>;
    upsert(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
}

function splitKey(key: string): { channelId: string; threadTs: string } {
  const i = key.indexOf(':');
  if (i <= 0) throw new Error(`not a thread key: ${key}`);
  return { channelId: key.slice(0, i), threadTs: key.slice(i + 1) };
}

const isReasons = (v: unknown): v is MixedReason[] => Array.isArray(v) && v.every(r => r && typeof r === 'object' && typeof (r as MixedReason).kind === 'string');

/**
 * `mixedReasons` as stored: `{ seq, reasons }`, `seq` moving on every markMixed, so Clear's compare-and-set
 * (clearProvenanceIfUnchanged) sees any mixing after its read, even one that merges to the same reasons. A
 * plain array (an earlier write) reads as seq 0.
 */
interface StoredReasons { seq: number; reasons: MixedReason[] }
function readReasons(v: unknown): StoredReasons | 'unreadable' | null {
  if (v == null) return null;
  if (isReasons(v)) return { seq: 0, reasons: v };
  const o = v as Partial<StoredReasons>;
  return o && typeof o === 'object' && typeof o.seq === 'number' && isReasons(o.reasons) ? { seq: o.seq, reasons: o.reasons } : 'unreadable';
}
const isVersions = (v: unknown): v is StoredVersion[] => Array.isArray(v) && v.every(x => x && typeof x === 'object' && typeof (x as StoredVersion).path === 'string');

export function prismaProvenanceStore(db: ProvenanceDb = prisma as unknown as ProvenanceDb): ThreadProvenanceStore {
  const where = (key: string) => ({ channelId_threadTs: splitKey(key) });
  return {
    async get(key) {
      const row = await db.slackAgentThread.findUnique({ where: where(key), select: { mixedAt: true, mixedReasons: true, memoryVersions: true } });
      if (!row) return null;
      const stored = readReasons(row.mixedReasons);
      const out: ThreadProvenance = {
        mixedAt: row.mixedAt,
        // A stored value this code can't read counts as mixed for an unknown reason, never as clean.
        mixedReasons: stored === null ? null : stored === 'unreadable' ? [{ kind: 'files', authors: [], unattributed: 1, truncated: true }] : stored.reasons,
        memoryVersions: isVersions(row.memoryVersions) ? row.memoryVersions : null,
      };
      if (stored === 'unreadable' && !out.mixedAt) out.mixedAt = new Date(0);
      return out;
    },
    async markMixed(key, reasons, at) {
      const before = await this.get(key);
      const raw = await db.slackAgentThread.findUnique({ where: where(key), select: { mixedAt: true, mixedReasons: true, memoryVersions: true } });
      const prev = readReasons(raw?.mixedReasons);
      const seq = (prev && prev !== 'unreadable' ? prev.seq : 0) + 1;
      const merged = { seq, reasons: mergeReasons(before?.mixedReasons ?? [], reasons) } as unknown as Prisma.InputJsonValue;
      const mixedAt = before?.mixedAt ?? at;
      await db.slackAgentThread.upsert({
        where: where(key),
        create: { ...splitKey(key), mixedAt, mixedReasons: merged },
        update: { mixedAt, mixedReasons: merged },
      });
    },
    async setMemoryVersions(key, versions) {
      const value = versions.map(v => ({ path: v.path, versionId: v.versionId, ...(v.etag !== undefined ? { etag: v.etag } : {}) })) as unknown as Prisma.InputJsonValue;
      // Only the session's first: a row with a snapshot keeps it.
      const { count } = await db.slackAgentThread.updateMany({ where: { ...splitKey(key), memoryVersions: { equals: Prisma.DbNull } }, data: { memoryVersions: value } });
      if (count === 0 && !(await db.slackAgentThread.findUnique({ where: where(key), select: { mixedAt: true, mixedReasons: true, memoryVersions: true } }))) {
        await db.slackAgentThread.upsert({ where: where(key), create: { ...splitKey(key), memoryVersions: value }, update: {} });
      }
    },
    async reset(key) {
      await db.slackAgentThread.updateMany({
        where: splitKey(key),
        data: { mixedAt: null, mixedReasons: Prisma.DbNull, memoryVersions: Prisma.DbNull },
      });
    },
  };
}

/** clear.ts's side effects: the thread's row, the binding's chat, the box's chat-reset, the conditional clear. */
export const prismaClearDeps: ClearDeps = {
  thread: (channelId, threadTs) => prisma.slackAgentThread.findUnique({
    where: { channelId_threadTs: { channelId, threadTs } }, select: { scope: true, spaceId: true, routeSeq: true, mixedReasons: true, memoryVersions: true },
  }),
  async spaceChat(spaceId, channelId, threadTs, routeSeq) {
    const ss = await prisma.spaceSlack.findUnique({ where: { spaceId }, select: { projectId: true, instanceId: true, runnerUserId: true } });
    if (!ss?.projectId || !ss.instanceId) return null;
    const names = (['owner', 'guest'] as const).map(p => slackChatWorkstreamName(channelId, threadTs, routeSeq, p));
    const found = await prisma.workstream.findMany({ where: { projectId: ss.projectId, name: { in: names } }, select: { id: true, name: true } });
    const projectId = ss.projectId;
    return {
      host: { userId: ss.runnerUserId, instanceId: ss.instanceId },
      chats: found.map(ws => ({ chatKey: chatKeyFor(projectId, ws.id), projectId, workstream: ws.name, workstreamId: ws.id })),
    };
  },
  async markReset(channelId, threadTs, at) {
    // Not saveThread: that write is fenced by a running turn's claim, and this mark is how such a turn learns of it.
    await prisma.slackAgentThread.updateMany({ where: { channelId, threadTs }, data: { resetAt: at } });
  },
  async owedReset(channelId, threadTs) {
    const row = await prisma.slackAgentThread.findUnique({ where: { channelId_threadTs: { channelId, threadTs } }, select: { boxResetOwedAt: true } });
    return row?.boxResetOwedAt ?? null;
  },
  async oweReset(channelId, threadTs, mark) {
    // Forward only: a late write for an older Clear never stands for a newer one.
    await prisma.slackAgentThread.updateMany({
      where: { channelId, threadTs, OR: [{ boxResetOwedAt: null }, { boxResetOwedAt: { lt: mark } }] },
      data: { boxResetOwedAt: mark },
    });
  },
  async settleReset(channelId, threadTs, mark) {
    // Only what this reset covers: a Clear owed after it (a later mark) stays owed.
    await prisma.slackAgentThread.updateMany({ where: { channelId, threadTs, boxResetOwedAt: { lte: mark } }, data: { boxResetOwedAt: null } });
  },
  async resetBoxChat(host, chat) {
    await sendForProject(host, 'chat-reset', { chatKey: chat.chatKey, projectId: chat.projectId, workstream: chat.workstream, workstreamId: chat.workstreamId }, 15_000);
  },
  async clearProvenanceIfUnchanged(channelId, threadTs, seen) {
    // The provenance columns themselves, not updatedAt: a run's claim release touches the row too (review 4497261498).
    const json = (v: unknown) => (v == null ? { equals: Prisma.DbNull } : { equals: v as Prisma.InputJsonValue });
    const { count } = await prisma.slackAgentThread.updateMany({
      where: { channelId, threadTs, mixedReasons: json(seen.mixedReasons), memoryVersions: json(seen.memoryVersions) },
      data: { mixedAt: null, mixedReasons: Prisma.DbNull, memoryVersions: Prisma.DbNull },
    });
    return count > 0;
  },
  log: line => console.warn(line),
};

/** The driver's cross-process session mark: the thread's resetAt, which a Clear in any process writes (claims.ts). */
export async function sessionMarkOf(key: string): Promise<string | null> {
  const { channelId, threadTs } = splitKey(key);
  const row = await prisma.slackAgentThread.findUnique({ where: { channelId_threadTs: { channelId, threadTs } }, select: { resetAt: true } });
  return row?.resetAt ? row.resetAt.toISOString() : null;
}
