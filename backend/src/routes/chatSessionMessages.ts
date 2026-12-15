/**
 * Which `<termag-message>` elements in a chat were really sent into it (
 * "In the chat"):
 *
 *   GET /api/projects/:id/chat/session-messages?workstream=<ws>&ids=<id>,<id>
 *     → { messages: [{ id, label, reply, re, conversation, hop, createdAt, textSha256, sender }] }
 *
 * The chat draws a "Message from" bubble only for an id this answers, and only when the user message's
 * text hashes to `textSha256`, the prompt the message went in as: a typed lookalike, a copy of a message
 * sent somewhere else, or a copy that reuses a real id with other text stays plain text. For whoever may open the chat (its owner
 * and anyone it is shared with; assertSessionAccess, 404 on any denial). `sender` (the sending
 * session, to link to) is only for the person who sent it: a share sees the label alone. Behind
 * `session-messages-enabled` for the viewer; off, 404.
 */
import { Router } from 'express';
import { prisma } from '../db';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { boolVariation } from '../services/featureFlags';
import type { FlagUser } from '../services/featureFlags';
import { assertSessionAccess, SessionAccessError } from '../services/sessionAccess';
import { replyState, sessionName } from '../services/sessionMessages';

interface Result { status: number; body: unknown }

const MAX_WORKSTREAM_CHARS = 200;
/** The most ids one lookup takes: a page of the transcript holds far fewer messages. */
export const MAX_LOOKUP_IDS = 100;
const ID = /^[a-z0-9]{8,40}$/;

/** `ids` from the query: comma-separated message ids, deduplicated; null when malformed or too many. */
export function parseLookupIds(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  const ids = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length || ids.length > MAX_LOOKUP_IDS || !ids.every(id => ID.test(id))) return null;
  return ids;
}

export async function chatSessionMessagesFor(viewer: FlagUser & { id: string }, projectId: string, query: Record<string, unknown>): Promise<Result> {
  if (!(await boolVariation('session-messages-enabled', viewer, false))) return { status: 404, body: { error: 'Not found' } };
  const workstream = typeof query.workstream === 'string' && query.workstream ? query.workstream : 'main';
  if (workstream.length > MAX_WORKSTREAM_CHARS) return { status: 400, body: { error: 'workstream is too long' } };
  const ids = parseLookupIds(query.ids);
  if (!ids) return { status: 400, body: { error: `ids must be 1-${MAX_LOOKUP_IDS} message ids, comma-separated` } };
  try {
    await assertSessionAccess(viewer.id, projectId, 'agent', workstream);
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
  const ws = await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name: workstream } }, select: { id: true } });
  if (!ws) return { status: 200, body: { messages: [] } };
  const rows = await prisma.sessionMessage.findMany({
    // Sent into this session: one the chat refused never reached its transcript.
    where: { id: { in: ids }, workstreamId: ws.id, projectId, outcome: { not: 'refused' } },
    select: {
      id: true, label: true, senderUserId: true, senderWorkstreamId: true, replyTo: true, replyExpected: true,
      inReplyToId: true, conversationId: true, hop: true, createdAt: true, textSha256: true,
    },
  });
  // The sending sessions, for the sender's own chip to link to.
  const senderIds = [...new Set(rows.filter(r => r.senderUserId === viewer.id && r.senderWorkstreamId).map(r => r.senderWorkstreamId!))];
  const senders = senderIds.length ? await prisma.workstream.findMany({
    where: { id: { in: senderIds }, archived: false, project: { userId: viewer.id, archived: false } },
    select: { id: true, name: true, projectId: true, sessionTitle: true, project: { select: { name: true, instance: { select: { name: true } } } } },
  }) : [];
  const byId = new Map(senders.map(s => [s.id, s]));
  return {
    status: 200,
    body: {
      messages: rows.map(r => {
        const s = r.senderUserId === viewer.id && r.senderWorkstreamId ? byId.get(r.senderWorkstreamId) : undefined;
        return {
          id: r.id, label: r.label, reply: replyState({ replyExpected: r.replyExpected, sender: r.replyTo }),
          re: r.inReplyToId, conversation: r.conversationId, hop: r.hop, createdAt: r.createdAt.toISOString(),
          // The chat draws the bubble only for a user message whose text hashes to this.
          textSha256: r.textSha256,
          sender: s ? { projectId: s.projectId, workstream: s.name, name: sessionName(s.project.instance?.name ?? null, s.project.name, s.name), title: s.sessionTitle } : null,
        };
      }),
    },
  };
}

export function chatSessionMessagesRouter(): Router {
  const router = Router();
  router.get('/:id/chat/session-messages', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatSessionMessagesFor(req.user!, req.params.id, req.query);
    res.status(r.status).json(r.body);
  }));
  return router;
}
