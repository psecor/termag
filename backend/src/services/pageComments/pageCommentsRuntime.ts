/**
 * The live wiring of page comments: the Prisma store,
 * the NOTIFY that sends a change to every process, the feed that hears it, and
 * `page-comments-enabled` for a caller.
 */
import { prisma } from '../../db';
import { projectSessionAccess } from '../sessionAccess';
import { boolVariation } from '../featureFlags';
import { onChatEvent, onChatSendsDropped, onChatSendTaken } from '../chatRunner';
import { onHeldRefused } from '../chatHeld';
import { listen } from '../pgListener';
import type { SpaceCaller } from '../spaces/spaceAccess';
import type { FeedClient } from '../spaces/spaceFileFeed';
import { prismaSpaceStore } from '../spaces/spaceStorePrisma';
import { commentChangePayload, PAGE_COMMENT_CHANNEL, pageCommentFeed, parseCommentChange, type CommentChange } from './pageCommentFeed';
import { prismaPageCommentStore } from './pageCommentStore';
import { isBatchId, sentSettle } from './sentSettle';

export const pageCommentStore = prismaPageCommentStore(prisma);

async function flagUser(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  });
}

/** page-comments-enabled for the person behind the caller (a box acts as its owner); off when it can't be read. */
export async function pageCommentsEnabledFor(caller: SpaceCaller): Promise<boolean> {
  try {
    const user = await flagUser(caller.userId);
    return !!user && await boolVariation('page-comments-enabled', user, false);
  } catch {
    return false;
  }
}

/** page-comments-send-enabled for the person; off when it can't be read. */
export async function pageCommentsSendEnabledFor(caller: SpaceCaller): Promise<boolean> {
  try {
    const user = await flagUser(caller.userId);
    return !!user && await boolVariation('page-comments-send-enabled', user, false);
  } catch {
    return false;
  }
}

/** The box whose agent last wrote the file in the space: its newest file.put (or signed put) a box token made, or null. */
export async function pageWriterBox(spaceId: string, path: string): Promise<string | null> {
  const e = await prisma.spaceEvent.findFirst({
    where: { spaceId, path, action: { in: ['file.put', 'file.put.signed'] }, actorInstanceId: { not: null } },
    orderBy: { at: 'desc' }, select: { actorInstanceId: true },
  });
  return e?.actorInstanceId ?? null;
}

/** Whether the person may message that session's agent: the chat send's own owner-or-share check (services/sessionAccess.ts). */
export async function mayMessageSession(userId: string, projectId: string, workstream: string): Promise<boolean> {
  try {
    (await projectSessionAccess(userId, projectId))('agent', workstream);
    return true;
  } catch {
    return false;
  }
}

/** Sends a comment change to every orchestrator process; a failure costs only the live update. */
export function notifyPageCommentChange(change: CommentChange): void {
  const payload = commentChangePayload(change);
  if (payload === null) return;
  prisma.$executeRaw`SELECT pg_notify(${PAGE_COMMENT_CHANNEL}, ${payload})`
    .catch(err => console.warn(`[COMMENTS] change notify failed: ${(err as Error).message}`));
}

/** Hears PAGE_COMMENT_CHANNEL in this process and pushes each change to the sockets allowed to see it. Returns the stop. */
export function startPageCommentFeed(clients: () => Iterable<FeedClient>): () => void {
  const feed = pageCommentFeed({ store: prismaSpaceStore, clients });
  let first = true;
  return listen(PAGE_COMMENT_CHANNEL, {
    onPayload: payload => {
      const change = parseCommentChange(payload);
      if (change) feed.deliver(change).catch(err => console.warn(`[COMMENTS] change push failed: ${(err as Error).message}`));
    },
    onListening: () => {
      if (first) { first = false; return; }
      feed.resync().catch(() => {});
    },
    missed: 'page comments meanwhile reach open pages only at the resync',
  });
}

/**
 * Settles sent threads at the end of the turn that took their batch (sentSettle.ts), the batch followed there by its
 * id: the ones the agent didn't touch go back to unsent, and so does a batch no turn took. Returns the stop.
 */
export function startSentSettle(): () => void {
  const settle = sentSettle({ comments: pageCommentStore, onChange: notifyPageCommentChange });
  const stops = [
    onChatEvent(settle.listener),
    onChatSendTaken(settle.taken),
    onChatSendsDropped(settle.dropped),
    // A held message keeps its chat's id; the batch was sent to it by name. Only a batch's send costs the read.
    onHeldRefused(m => {
      if (!isBatchId(m.sendId)) return;
      void prisma.workstream.findUnique({ where: { id: m.workstreamId }, select: { name: true } })
        .then(ws => { if (ws) settle.refused({ projectId: m.projectId, workstream: ws.name, senderId: m.senderId, sendId: m.sendId }); })
        .catch(err => { console.warn(`[PAGE-COMMENTS] taking back refused batch ${m.sendId} failed: ${(err as Error).message}`); });
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}
