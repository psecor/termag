/**
 * routes/chatSessionMessages.ts: which ids were really sent into a chat. Only ids recorded for that
 * session (not refused) come back; the sending session is named for its sender only; the flag off,
 * a bad id list or no access answers with nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  messages: [] as Array<Record<string, unknown> & { id: string; workstreamId: string; projectId: string; outcome: string }>,
}));
vi.mock('../db', () => ({
  prisma: {
    workstream: {
      findUnique: async ({ where }: { where: { projectId_name: { projectId: string; name: string } } }) =>
        where.projectId_name.projectId === 'p-2' && where.projectId_name.name === 'main' ? { id: 'w-target' } : null,
      findMany: async ({ where }: { where: { id: { in: string[] }; project: { userId: string } } }) =>
        where.id.in.includes('w-sender') && where.project.userId === 'alice'
          ? [{ id: 'w-sender', name: 'main', projectId: 'p-1', sessionTitle: 'Termy', project: { name: 'termag', instance: { name: 'termag-22' } } }]
          : [],
    },
    sessionMessage: {
      findMany: async ({ where }: { where: { id: { in: string[] }; workstreamId: string; projectId: string; outcome: { not: string } } }) =>
        db.messages.filter(m => where.id.in.includes(m.id) && m.workstreamId === where.workstreamId && m.projectId === where.projectId && m.outcome !== where.outcome.not),
    },
  },
}));
const flags = vi.hoisted(() => ({ on: true }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: async () => flags.on }));
const access = vi.hoisted(() => ({ allowed: new Set(['alice', 'carol']) }));
vi.mock('../services/sessionAccess', async () => {
  class SessionAccessError extends Error { constructor(public status: number, message: string) { super(message); } }
  return {
    SessionAccessError,
    assertSessionAccess: async (userId: string) => { if (!access.allowed.has(userId)) throw new SessionAccessError(404, 'Project not found'); },
  };
});

const { chatSessionMessagesFor, parseLookupIds, MAX_LOOKUP_IDS } = await import('./chatSessionMessages');

const alice = { id: 'alice', googleEmail: 'alice@x', displayName: 'Alice', unixUsername: 'alice' };
const carol = { id: 'carol', googleEmail: 'carol@x', displayName: 'Carol', unixUsername: 'carol' };
const at = new Date('2026-11-19T21:00:00Z');

beforeEach(() => {
  flags.on = true;
  db.messages = [
    { id: 'msg00000001', workstreamId: 'w-target', projectId: 'p-2', outcome: 'sent', label: 'Termy', senderUserId: 'alice', senderWorkstreamId: 'w-sender', replyTo: 'ws:w-sender', replyExpected: true, inReplyToId: null, conversationId: 'msg00000001', hop: 1, createdAt: at, textSha256: 'a'.repeat(64) },
    { id: 'msg00000002', workstreamId: 'w-target', projectId: 'p-2', outcome: 'refused', label: 'Termy', senderUserId: 'alice', senderWorkstreamId: 'w-sender', replyTo: null, replyExpected: true, inReplyToId: null, conversationId: 'msg00000002', hop: 1, createdAt: at },
    { id: 'msg00000003', workstreamId: 'w-elsewhere', projectId: 'p-2', outcome: 'sent', label: 'x', senderUserId: 'alice', senderWorkstreamId: null, replyTo: null, replyExpected: false, inReplyToId: null, conversationId: 'msg00000003', hop: 1, createdAt: at },
    { id: 'msg00000004', workstreamId: 'w-target', projectId: 'p-2', outcome: 'live', label: 'your laptop', senderUserId: 'alice', senderWorkstreamId: null, replyTo: null, replyExpected: true, inReplyToId: 'msg00000001', conversationId: 'msg00000001', hop: 2, createdAt: at, textSha256: null },
  ];
});

describe('chatSessionMessagesFor', () => {
  it('answers only the ids sent into this session, with the sender\'s session for its sender', async () => {
    const r = await chatSessionMessagesFor(alice, 'p-2', { workstream: 'main', ids: 'msg00000001,msg00000002,msg00000003,msg00000004,msgnotthere1' });
    expect(r).toEqual({
      status: 200,
      body: {
        messages: [
          { id: 'msg00000001', label: 'Termy', reply: 'expected', re: null, conversation: 'msg00000001', hop: 1, createdAt: at.toISOString(), textSha256: 'a'.repeat(64), sender: { projectId: 'p-1', workstream: 'main', name: 'termag-22/termag@main', title: 'Termy' } },
          { id: 'msg00000004', label: 'your laptop', reply: 'none', re: 'msg00000001', conversation: 'msg00000001', hop: 2, createdAt: at.toISOString(), textSha256: null, sender: null },
        ],
      },
    });
  });

  it('names no sending session to someone the chat is shared with', async () => {
    const r = await chatSessionMessagesFor(carol, 'p-2', { ids: 'msg00000001' });
    expect((r.body as { messages: Array<{ sender: unknown; label: string }> }).messages).toEqual([expect.objectContaining({ label: 'Termy', sender: null })]);
  });

  it('is 404 to someone who can\'t open the chat, and with the flag off', async () => {
    expect(await chatSessionMessagesFor({ ...carol, id: 'mallory' }, 'p-2', { ids: 'msg00000001' })).toMatchObject({ status: 404 });
    flags.on = false;
    expect(await chatSessionMessagesFor(alice, 'p-2', { ids: 'msg00000001' })).toMatchObject({ status: 404 });
  });

  it('is 400 for a bad id list', async () => {
    expect(await chatSessionMessagesFor(alice, 'p-2', { ids: '' })).toMatchObject({ status: 400 });
    expect(await chatSessionMessagesFor(alice, 'p-2', { ids: 'BAD' })).toMatchObject({ status: 400 });
    expect(await chatSessionMessagesFor(alice, 'p-2', { ids: 'msg00000001', workstream: 'w'.repeat(201) })).toMatchObject({ status: 400 });
  });

  it('answers an unknown session with nothing', async () => {
    expect(await chatSessionMessagesFor(alice, 'p-2', { workstream: 'gone', ids: 'msg00000001' })).toEqual({ status: 200, body: { messages: [] } });
  });
});

describe('parseLookupIds', () => {
  it('dedupes, and refuses too many or a malformed one', () => {
    expect(parseLookupIds('msg00000001, msg00000001,msg00000002')).toEqual(['msg00000001', 'msg00000002']);
    expect(parseLookupIds(Array.from({ length: MAX_LOOKUP_IDS + 1 }, (_, i) => `msg${String(i).padStart(8, '0')}`).join(','))).toBeNull();
    expect(parseLookupIds('msg00000001,../x')).toBeNull();
    expect(parseLookupIds(undefined)).toBeNull();
  });
});
