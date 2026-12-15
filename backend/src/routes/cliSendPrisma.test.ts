/**
 * routes/cliSendPrisma.ts: a message goes in as the owner's own chat send, framed as a
 * <termag-message> element; only into a chat session of the caller's own on a box of theirs (any
 * box); the sending session is believed only when it checks out; `--re` threads; a retry is
 * answered once; and every refusal path answers with its code and sends nothing.
 */
import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CliUser } from '../services/cliStore';
import { parseMessageElement, parseSendBody, type SendRequest } from '../services/sessionMessages';

interface Ws { id: string; name: string; archived: boolean; sessionTitle: string | null; projectId: string; provider: string; askThreadId?: string; askTitle?: string }
interface Proj { id: string; name: string; userId: string; archived: boolean; instanceId: string | null; shares: string[] }
interface Box { id: string; name: string; status: string; userId: string }
type Msg = Record<string, unknown> & { id: string };

const db = vi.hoisted(() => ({
  workstreams: [] as Ws[], projects: [] as Proj[], boxes: [] as Box[], threads: [] as Array<{ id: string; chatWorkstreamId: string | null }>,
  messages: new Map<string, Msg>(),
}));

const row = (w: Ws) => {
  const p = db.projects.find(x => x.id === w.projectId)!;
  const box = db.boxes.find(b => b.id === p.instanceId) ?? null;
  return {
    id: w.id, name: w.name, archived: w.archived, sessionTitle: w.sessionTitle, projectId: w.projectId, updatedAt: new Date(),
    project: { name: p.name, userId: p.userId, archived: p.archived, instance: box ? { name: box.name, status: box.status, userId: box.userId } : null },
    workflows: [{ provider: w.provider }],
    askThread: w.askThreadId ? { id: w.askThreadId, title: w.askTitle ?? null } : null,
  };
};

vi.mock('../db', () => ({
  prisma: {
    workstream: {
      findUnique: async ({ where }: { where: { id: string } }) => { const w = db.workstreams.find(x => x.id === where.id); return w ? row(w) : null; },
      findFirst: async ({ where }: { where: { projectId: string; name: string } }) => {
        const w = db.workstreams.find(x => x.projectId === where.projectId && x.name === where.name); return w ? row(w) : null;
      },
      findMany: async ({ where }: { where: { project: { userId: string } } }) => db.workstreams
        .filter(w => { const p = db.projects.find(x => x.id === w.projectId)!; const b = db.boxes.find(x => x.id === p.instanceId); return !w.archived && !p.archived && p.userId === where.project.userId && b?.userId === where.project.userId; })
        .map(row),
    },
    project: {
      findMany: async ({ where }: { where: { name: string; instance: { name: string }; OR: Array<{ userId?: string; shares?: { some: { userId: string } } }> } }) => {
        const uid = where.OR[0].userId!;
        return db.projects.filter(p => !p.archived && p.name === where.name && db.boxes.find(b => b.id === p.instanceId)?.name === where.instance.name && (p.userId === uid || p.shares.includes(uid)))
          .map(p => ({ id: p.id, userId: p.userId }));
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const p = db.projects.find(x => x.id === where.id);
        const box = db.boxes.find(b => b.id === p?.instanceId);
        return p ? { userId: p.userId, archived: p.archived, instanceId: p.instanceId, instance: box ? { userId: box.userId } : null, workstreams: db.workstreams.filter(w => w.projectId === p.id).map(w => ({ name: w.name, archived: w.archived })) } : null;
      },
      count: async ({ where }: { where: { id: string; shares: { some: { userId: string } } } }) =>
        db.projects.filter(p => p.id === where.id && p.shares.includes(where.shares.some.userId)).length,
    },
    agentThread: { findUnique: async ({ where }: { where: { id: string } }) => db.threads.find(t => t.id === where.id) ?? null },
    instance: { findUnique: async ({ where }: { where: { id: string } }) => db.boxes.find(b => b.id === where.id) ?? null },
    sessionMessage: {
      findUnique: async ({ where }: { where: { id: string } }) => db.messages.get(where.id) ?? null,
      create: async ({ data }: { data: Msg }) => {
        if (db.messages.has(data.id)) throw Object.assign(new (await import('@prisma/client')).Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
        const m = { outcome: 'sending', outcomeDetail: null, ...data }; db.messages.set(data.id, m); return m;
      },
      update: async ({ where, data }: { where: { id: string }; data: Msg }) => { const m = { ...db.messages.get(where.id)!, ...data }; db.messages.set(where.id, m); return m; },
    },
    user: { findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
  },
}));

const owner = vi.hoisted(() => ({ chatSendMode: null as string | null }));
vi.mock('./cliLifecyclePrisma', () => ({ fullUser: async (u: CliUser) => ({ ...u, chatSendMode: owner.chatSendMode }) }));
const flags = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: async (key: string) => flags.on.has(key) }));
const sessions = vi.hoisted(() => ({ map: new Map<string, { projectId: string; workstream: string }>() }));
vi.mock('../services/sessionResolver', () => ({
  resolveSessionProject: async (s: string) => sessions.map.get(s) ?? null,
  isAmbiguousSession: () => false,
}));
const chat = vi.hoisted(() => ({ calls: [] as unknown[][], answer: { status: 202, body: { turnId: 't1' } as unknown } }));
vi.mock('./chat', () => ({
  chatSendFor: async (...args: unknown[]) => { chat.calls.push(args); return chat.answer; },
}));

const { prismaCliSend } = await import('./cliSendPrisma');

const alice: CliUser = { id: 'alice', googleEmail: 'alice@example.com', unixUsername: 'alice', displayName: 'Alice' };
const BOX = { kind: 'box' as const, boxId: 'b-1' };
const LAPTOP = { kind: 'device' as const, boxId: null };

function req(body: Record<string, unknown>): SendRequest {
  const r = parseSendBody({ id: 'msg00000001', ...body });
  if ('error' in r) throw new Error(r.error);
  return r;
}

const sentText = (i = 0) => (chat.calls[i][2] as { text: string }).text;

beforeEach(() => {
  db.boxes = [
    { id: 'b-1', name: 'termag-22', status: 'ready', userId: 'alice' },
    { id: 'b-2', name: 'termag-23', status: 'ready', userId: 'alice' },
    { id: 'b-bob', name: 'bobs-box', status: 'ready', userId: 'bob' },
  ];
  db.projects = [
    { id: 'p-1', name: 'termag', userId: 'alice', archived: false, instanceId: 'b-1', shares: [] },
    { id: 'p-2', name: 'desktop', userId: 'alice', archived: false, instanceId: 'b-2', shares: [] },
    { id: 'p-bob', name: 'bobs', userId: 'bob', archived: false, instanceId: 'b-bob', shares: ['alice'] },
    { id: 'p-stranger', name: 'secret', userId: 'bob', archived: false, instanceId: 'b-bob', shares: [] },
    { id: 'p-mine-on-bob', name: 'borrowed', userId: 'alice', archived: false, instanceId: 'b-bob', shares: [] },
  ];
  db.workstreams = [
    { id: 'wsender00001', name: 'main', archived: false, sessionTitle: 'Termy', projectId: 'p-1', provider: 'claude-chat' },
    { id: 'wtarget00001', name: 'main', archived: false, sessionTitle: 'Desktop work', projectId: 'p-2', provider: 'claude-chat' },
    { id: 'wpane0000001', name: 'pane', archived: false, sessionTitle: null, projectId: 'p-2', provider: 'claude' },
    { id: 'wold00000001', name: 'old', archived: true, sessionTitle: null, projectId: 'p-2', provider: 'claude-chat' },
    { id: 'wbob00000001', name: 'main', archived: false, sessionTitle: null, projectId: 'p-bob', provider: 'claude-chat' },
    { id: 'wstranger001', name: 'main', archived: false, sessionTitle: null, projectId: 'p-stranger', provider: 'claude-chat' },
    { id: 'wborrowed001', name: 'main', archived: false, sessionTitle: null, projectId: 'p-mine-on-bob', provider: 'claude-chat' },
    { id: 'waskchat0001', name: 'ask-thread0001', archived: false, sessionTitle: null, projectId: 'p-2', provider: 'claude-chat', askThreadId: 'thread0001', askTitle: 'Fix it' },
  ];
  db.threads = [{ id: 'thread0001', chatWorkstreamId: 'waskchat0001' }];
  db.messages = new Map();
  sessions.map = new Map([['alice-termag-agent-main', { projectId: 'p-1', workstream: 'main' }]]);
  chat.calls = [];
  chat.answer = { status: 202, body: { turnId: 't1' } };
  owner.chatSendMode = null;
  flags.on = new Set(['session-messages-enabled']);
});

describe('send', () => {
  it('sends a message from a checked session on one box to the owner\'s session on another, as the owner\'s own send', async () => {
    const r = await prismaCliSend.send(alice, BOX, req({ target: 'termag-23/desktop', text: 'Is it ready?', sender: { projectId: 'p-1', workstream: 'main' } }));
    expect(r.status).toBe(202);
    expect(r.body).toEqual({
      id: 'msg00000001', conversation: 'msg00000001', hop: 1, re: null,
      target: { address: 'ws:wtarget00001', name: 'termag-23/desktop@main', title: 'Desktop work' },
      outcome: 'sent', reply: 'expected', replyTo: 'ws:wsender00001',
    });
    expect(chat.calls).toHaveLength(1);
    const [userId, projectId, body, ldUser, opts] = chat.calls[0] as [string, string, Record<string, unknown>, { id: string }, unknown];
    expect([userId, projectId, ldUser.id, opts]).toEqual(['alice', 'p-2', 'alice', {}]);
    expect(body).toMatchObject({ workstream: 'main', sendId: 'msg00000001' });
    expect(parseMessageElement(sentText())).toEqual({
      id: 'msg00000001', from: 'Termy', sender: 'ws:wsender00001', reply: 'expected', re: null, conversation: null,
      body: 'Is it ready?', replyWith: 'termag send ws:wsender00001 --re msg00000001 "<your reply>"',
    });
    expect(db.messages.get('msg00000001')).toMatchObject({
      senderUserId: 'alice', label: 'Termy', credential: 'box', senderInstanceId: 'b-1', senderProjectId: 'p-1', senderWorkstreamId: 'wsender00001',
      replyTo: 'ws:wsender00001', workstreamId: 'wtarget00001', projectId: 'p-2', conversationId: 'msg00000001', hop: 1, replyExpected: true, textBytes: 12, outcome: 'sent',
    });
    // The hash of exactly what the chat was sent, which the bubble checks.
    expect(db.messages.get('msg00000001')!.textSha256).toBe(createHash('sha256').update(sentText(), 'utf8').digest('hex'));
  });

  it('checks a pane session name the same way', async () => {
    const r = await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x', sender: { session: 'alice-termag-agent-main' } }));
    expect(r.body).toMatchObject({ replyTo: 'ws:wsender00001' });
  });

  it('sends from a laptop as "your laptop" with no reply address, or --from and --reply-to', async () => {
    await prismaCliSend.send(alice, LAPTOP, req({ target: 'ws:wtarget00001', text: 'FYI' }));
    expect(parseMessageElement(sentText(0))).toMatchObject({ from: 'your laptop', sender: null, reply: 'none', replyWith: null });
    await prismaCliSend.send(alice, LAPTOP, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'Q?', from: 'Jo\'s MacBook', replyTo: 'termag-22/termag' }));
    expect(parseMessageElement(sentText(1))).toMatchObject({ from: 'Jo\'s MacBook', sender: 'ws:wsender00001', reply: 'expected' });
  });

  it('says no reply is needed for --no-reply', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'FYI', reply: false, sender: { projectId: 'p-1', workstream: 'main' } }));
    expect(parseMessageElement(sentText())).toMatchObject({ sender: 'ws:wsender00001', reply: 'none', replyWith: null });
  });

  it('drops a sender claim that doesn\'t check out: another box\'s session, or someone else\'s', async () => {
    // A box credential names a session on another box: not believed, so no reply address and the box's label.
    await prismaCliSend.send(alice, { kind: 'box', boxId: 'b-2' }, req({ target: 'ws:wtarget00001', text: 'x', sender: { projectId: 'p-1', workstream: 'main' } }));
    expect(parseMessageElement(sentText(0))).toMatchObject({ from: 'a CLI on termag-23', sender: null, reply: 'none' });
    await prismaCliSend.send(alice, LAPTOP, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'x', sender: { projectId: 'p-bob', workstream: 'main' } }));
    expect(parseMessageElement(sentText(1))).toMatchObject({ from: 'your laptop', sender: null });
  });

  it('offers no reply address for the caller\'s own project on someone else\'s box, which termag send can\'t reach', async () => {
    await prismaCliSend.send(alice, LAPTOP, req({ target: 'ws:wtarget00001', text: 'x', sender: { projectId: 'p-mine-on-bob', workstream: 'main' } }));
    expect(parseMessageElement(sentText(0))).toMatchObject({ from: 'your laptop', sender: null, reply: 'none' });
    expect(await prismaCliSend.address(alice, LAPTOP, { projectId: 'p-mine-on-bob', workstream: 'main' })).toMatchObject({ status: 404, body: { code: 'no_session' } });
  });

  it('threads a reply with --re: its conversation, one hop on', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'Q?', sender: { projectId: 'p-1', workstream: 'main' } }));
    const r = await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wsender00001', text: 'A.', re: 'msg00000001' }));
    expect(r.body).toMatchObject({ id: 'msg00000002', conversation: 'msg00000001', hop: 2, re: 'msg00000001' });
    expect(parseMessageElement(sentText(1))).toMatchObject({ re: 'msg00000001', conversation: 'msg00000001' });
    const third = await prismaCliSend.send(alice, BOX, req({ id: 'msg00000003', target: 'ws:wtarget00001', text: 'Thanks', re: 'msg00000002' }));
    expect(third.body).toMatchObject({ conversation: 'msg00000001', hop: 3 });
  });

  it('reaches an ask thread\'s chat and the session it runs in', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ask:thread0001', text: 'x' }));
    expect(chat.calls[0].slice(1, 2)).toEqual(['p-2']);
    expect((chat.calls[0][2] as { workstream: string }).workstream).toBe('ask-thread0001');
    const self = await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'self', text: 'note to self', sender: { projectId: 'p-1', workstream: 'main' } }));
    expect(self.body).toMatchObject({ target: { address: 'ws:wsender00001' } });
  });

  it('queues behind a running turn when the owner\'s chat-steer setting says queue', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }));
    expect(chat.calls[0][4]).toEqual({});
    owner.chatSendMode = 'queue';
    await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'x' }));
    expect(chat.calls[1][4]).toEqual({ noLive: true });
  });

  it('reports what the chat did with it', async () => {
    chat.answer = { status: 202, body: { queued: true, held: true, position: 1 } };
    expect((await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }))).body).toMatchObject({ outcome: 'held' });
    chat.answer = { status: 202, body: { queued: false, live: true } };
    expect((await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'x' }))).body).toMatchObject({ outcome: 'live' });
  });

  it('answers a retry once, and sends again one the chat refused', async () => {
    const first = await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }));
    const again = await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }));
    expect(again.body).toEqual({ ...(first.body as object), replayed: true });
    expect(chat.calls).toHaveLength(1);
    chat.answer = { status: 503, body: { error: "The box's agent is offline", code: 'offline' } };
    const refused = await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'y' }));
    expect(refused).toEqual({ status: 503, body: { error: "The box's agent is offline", code: 'offline', id: 'msg00000002' } });
    expect(db.messages.get('msg00000002')).toMatchObject({ outcome: 'refused', outcomeDetail: "offline: The box's agent is offline" });
    chat.answer = { status: 202, body: { turnId: 't2' } };
    const retried = await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'y' }));
    expect(retried.body).toMatchObject({ outcome: 'sent' });
    expect(chat.calls).toHaveLength(3);
    expect((chat.calls[2][2] as { sendId: string }).sendId).toBe('msg00000002');
  });

  it('records what a retry of a refused send sent: its label, thread and sender, not the first try\'s', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'Q?', sender: { projectId: 'p-1', workstream: 'main' } }));
    chat.answer = { status: 503, body: { error: 'offline', code: 'offline' } };
    await prismaCliSend.send(alice, LAPTOP, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'A.', from: 'first' }));
    chat.answer = { status: 202, body: { turnId: 't2' } };
    await prismaCliSend.send(alice, BOX, req({ id: 'msg00000002', target: 'ws:wtarget00001', text: 'B.', re: 'msg00000001', sender: { projectId: 'p-1', workstream: 'main' } }));
    expect(db.messages.get('msg00000002')).toMatchObject({
      label: 'Termy', credential: 'box', senderWorkstreamId: 'wsender00001', replyTo: 'ws:wsender00001',
      inReplyToId: 'msg00000001', conversationId: 'msg00000001', hop: 2, outcome: 'sent',
      textSha256: createHash('sha256').update(sentText(2), 'utf8').digest('hex'),
    });
  });

  it('refuses an id used for another message', async () => {
    await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }));
    expect(await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'longer' }))).toMatchObject({ status: 409, body: { code: 'id_reused' } });
    expect(await prismaCliSend.send(alice, BOX, req({ target: 'ws:wsender00001', text: 'x' }))).toMatchObject({ status: 409, body: { code: 'id_reused' } });
  });

  describe('refuses, and sends nothing', () => {
    const cases: Array<[string, Record<string, unknown>, number, string, (typeof BOX | typeof LAPTOP)?]> = [
      ['a session that doesn\'t exist', { target: 'ws:wnope0000001' }, 404, 'not_found'],
      ['someone else\'s session it can\'t see', { target: 'ws:wstranger001' }, 404, 'not_found'],
      ['someone else\'s by name', { target: 'bobs-box/secret' }, 404, 'not_found'],
      ['a session shared with the caller', { target: 'bobs-box/bobs' }, 403, 'not_owner'],
      ['a shared session by id', { target: 'ws:wbob00000001' }, 403, 'not_owner'],
      ['the caller\'s project on someone else\'s box', { target: 'ws:wborrowed001' }, 403, 'not_owner'],
      ['a terminal pane', { target: 'termag-23/desktop@pane' }, 409, 'not_a_chat'],
      ['an archived session', { target: 'ws:wold00000001' }, 409, 'archived'],
      ['an ask thread that doesn\'t exist', { target: 'ask:thread9999' }, 404, 'not_found'],
      ['self outside a session', { target: 'self' }, 409, 'no_session', { kind: 'device', boxId: null }],
      ['a reply to a message that isn\'t there', { target: 'ws:wtarget00001', re: 'msgnope00001' }, 404, 're_not_found'],
      ['--reply-to a pane', { target: 'ws:wtarget00001', replyTo: 'ws:wpane0000001' }, 409, 'not_a_chat'],
      ['--reply-to someone else\'s', { target: 'ws:wtarget00001', replyTo: 'ws:wbob00000001' }, 403, 'not_owner'],
    ];
    for (const [what, body, status, code, cred] of cases) {
      it(what, async () => {
        const r = await prismaCliSend.send(alice, cred ?? BOX, req({ text: 'x', ...body }));
        expect(r).toMatchObject({ status, body: { code } });
        expect(chat.calls).toHaveLength(0);
        expect(db.messages.size).toBe(0);
      });
    }

    it('a parked or gone box with --no-wake, but wakes one without it', async () => {
      db.boxes[1].status = 'hibernated';
      expect(await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x', wake: false }))).toMatchObject({ status: 409, body: { code: 'box_parked' } });
      db.boxes[1].status = 'terminated';
      expect(await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x', wake: false }))).toMatchObject({ status: 409, body: { code: 'box_gone' } });
      expect(chat.calls).toHaveLength(0);
      db.boxes[1].status = 'stopped';
      await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: 'x' }));
      expect(chat.calls).toHaveLength(1);
    });

    it('a message too long for one chat message with its frame', async () => {
      const r = await prismaCliSend.send(alice, BOX, req({ target: 'ws:wtarget00001', text: '<body>'.repeat(15_000) }));
      expect(r).toMatchObject({ status: 413, body: { code: 'too_long' } });
      expect(chat.calls).toHaveLength(0);
    });
  });
});

describe('address', () => {
  it('prints the checked session\'s address', async () => {
    expect(await prismaCliSend.address(alice, BOX, { projectId: 'p-1', workstream: 'main' })).toEqual({
      status: 200, body: { address: 'ws:wsender00001', name: 'termag-22/termag@main', title: 'Termy', chat: true },
    });
  });

  it('is 404 outside a session termag can check', async () => {
    expect(await prismaCliSend.address(alice, BOX, null)).toMatchObject({ status: 404, body: { code: 'no_session' } });
    expect(await prismaCliSend.address(alice, BOX, { projectId: 'p-bob', workstream: 'main' })).toMatchObject({ status: 404 });
  });
});

describe('targets', () => {
  it('lists the caller\'s own chat sessions on their own boxes, and nothing else', async () => {
    const r = await prismaCliSend.targets(alice);
    const names = (r.body as { sessions: Array<{ name: string }> }).sessions.map(s => s.name).sort();
    expect(names).toEqual(['termag-22/termag@main', 'termag-23/desktop@ask-thread0001', 'termag-23/desktop@main']);
  });
});

describe('enabled', () => {
  it('reads session-messages-enabled for the caller', async () => {
    expect(await prismaCliSend.enabled(alice)).toBe(true);
    flags.on.clear();
    expect(await prismaCliSend.enabled(alice)).toBe(false);
  });
});
