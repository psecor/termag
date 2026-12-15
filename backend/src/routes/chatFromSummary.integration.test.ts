/**
 * A new shared chat from a summary against a real
 * Postgres: the owner's summary from the box, and the new chat made beside the source with the people invited into it
 * and the summary as its first message, the source left as it was.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as chatMembers.integration.test.ts). Skipped without it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_from_summary_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_from_summary_${process.pid}$1`); });

const flag = vi.hoisted(() => ({ offFor: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, user: { id: string }) => key === 'chat-multiplayer-enabled' && !flag.offFor.has(user.id)),
}));
vi.mock('../services/chatMemberSlack', () => ({ dmChatInvite: vi.fn(async () => {}) }));

// The box: connected with the summary capability unless a test says otherwise, and its answer to chat-summary.
const box = vi.hoisted(() => ({
  connected: true, caps: ['chat-summary-v1'] as string[],
  calls: [] as Array<{ type: string; payload: Record<string, unknown>; timeoutMs?: number }>,
  answer: (async () => ({ title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12 })) as () => Promise<unknown>,
}));
vi.mock('../services/agentRegistry', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/agentRegistry')>()),
  isProjectAgentConnected: vi.fn(() => box.connected),
  projectAgentCapabilities: vi.fn(() => box.caps),
  sendForProject: vi.fn(async (_host: unknown, type: string, payload: Record<string, unknown>, timeoutMs?: number) => {
    box.calls.push({ type, payload, timeoutMs });
    return box.answer();
  }),
}));

// The new chat's first message, as the owner's own send.
const sends = vi.hoisted(() => ({ calls: [] as Array<{ userId: string; projectId: string; body: Record<string, unknown>; opts?: Record<string, unknown> }>, status: 202, notStarted: false }));
vi.mock('./chat', () => ({
  chatSendFor: vi.fn(async (userId: string, projectId: string, body: Record<string, unknown>, _ld?: unknown, opts?: Record<string, unknown>) => {
    sends.calls.push({ userId, projectId, body, opts });
    if (sends.status < 300) return { status: sends.status, body: sends.notStarted ? { notStarted: true } : { queued: false } };
    return { status: sends.status, body: { error: 'no', code: 'box-busy' } };
  }),
}));

describe.skipIf(!adminUrl)('a new chat from a summary against Postgres', () => {
  let routes: typeof import('./chatFromSummary');
  let prisma: typeof import('../db').prisma;
  let projectId = '';
  let srcId = '';
  const ldOwner = { id: 'jo', googleEmail: 'jo@example.com' } as never;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../db'));
    routes = await import('./chatFromSummary');
    for (const id of ['jo', 'sammy', 'hal', 'carol']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: `${id[0].toUpperCase()}${id.slice(1)} Lee` } });
    }
    const project = await prisma.project.create({ data: { name: 'shop', userId: 'jo', repoUrl: 'https://github.com/acme/shop' } });
    projectId = project.id;
    const ws = await prisma.workstream.create({ data: { projectId, name: 'checkout', branch: 'checkout', sessionTitle: 'Checkout moonshot', sessionTitleSource: 'person' } });
    srcId = ws.id;
    await prisma.workflow.create({ data: { projectId, workstreamId: ws.id, type: 'agent', provider: 'claude-chat', model: 'claude-opus-5-5', effort: 'high' } });
    await prisma.projectShare.create({ data: { projectId, userId: 'hal' } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    flag.offFor.clear();
    box.connected = true;
    box.caps = ['chat-summary-v1'];
    box.calls = [];
    box.answer = async () => ({ title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: true });
    sends.calls = [];
    sends.status = 202;
    sends.notStarted = false;
    await prisma.chatMember.deleteMany({});
    await prisma.workstream.deleteMany({ where: { projectId, id: { not: srcId } } });
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: null } });
  });

  const start = (extra: Record<string, unknown> = {}) => routes.chatFromSummaryFor('jo', projectId,
    { workstream: 'checkout', title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', emails: ['sammy@example.com'], ...extra }, ldOwner);

  it("summary: the owner's, written on the box from the chat's key and the steer, never a send", async () => {
    const r = await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout', focus: '  the auth bug ' });
    expect(r).toEqual({ status: 200, body: { title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: true } });
    expect(box.calls).toEqual([{ type: 'chat-summary', payload: { chatKey: `${projectId}--${srcId}`, focus: 'the auth bug', project: 'shop', workstream: 'checkout' }, timeoutMs: 125_000 }]);
    expect(sends.calls).toEqual([]);
  });

  it('negative: summary is 404 for anyone but the owner and with the flag off, and says what a box can\'t do', async () => {
    expect((await routes.chatSummaryFor('sammy', projectId, { workstream: 'checkout' })).status).toBe(404);
    expect((await routes.chatSummaryFor('hal', projectId, { workstream: 'checkout' })).status).toBe(404);
    flag.offFor.add('jo');
    expect((await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout' })).status).toBe(404);
    flag.offFor.clear();
    box.caps = [];
    expect((await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout' })).body).toMatchObject({ code: 'runner-update' });
    box.connected = false;
    expect((await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout' })).body).toMatchObject({ code: 'box-offline' });
    box.connected = true;
    box.caps = ['chat-summary-v1'];
    box.answer = async () => { throw new Error('nothing-to-summarize: this chat has no messages yet'); };
    expect(await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout' })).toMatchObject({ status: 409, body: { code: 'nothing-to-summarize' } });
    box.answer = async () => ({ summary: '' });
    expect(await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout' })).toMatchObject({ status: 502, body: { code: 'summary-failed' } });
    expect((await routes.chatSummaryFor('jo', projectId, { workstream: 'checkout', focus: 'x'.repeat(1001) })).status).toBe(400);
    expect(box.calls).toHaveLength(2);
  });

  it('from-summary: a new chat in the same checkout, on the same agent, model and effort, seeded by the owner and with the people in it', async () => {
    const r = await start();
    expect(r.status).toBe(200);
    // Named from its own title, never the source's (the Security Agent, #2799): the source is private from the people.
    expect(r.body).toMatchObject({ workstream: 'reorder-401-on-checkout', title: 'Reorder 401 on checkout', refused: [] });
    const made = await prisma.workstream.findUniqueOrThrow({
      where: { projectId_name: { projectId, name: 'reorder-401-on-checkout' } },
      include: { workflows: true },
    });
    expect(made).toMatchObject({ handoffFromWorkstreamId: srcId, branch: 'checkout', sessionTitle: 'Reorder 401 on checkout', sessionTitleSource: 'person' });
    expect(made.workflows[0]).toMatchObject({ type: 'agent', provider: 'claude-chat', model: 'claude-opus-5-5', effort: 'high' });
    expect(sends.calls).toHaveLength(1);
    expect(sends.calls[0]).toMatchObject({ userId: 'jo', projectId, body: { workstream: 'reorder-401-on-checkout', holdUntilReady: true, effort: 'high' } });
    const text = sends.calls[0].body.text as string;
    expect(text.split('\n')[0]).toBe('<termag-summary/>');
    // The one send that keeps its summary tag (routes/chat.ts sendChatMessage defuses it in every other).
    expect(sends.calls[0].opts).toEqual({ summarySeed: true });
    // Signed for this chat, so its delivery once held keeps the tag too (Bugbot, #2841).
    expect(sends.calls[0].body.sendId).toBe((await import('../services/chatFromSummary')).summarySeedSendId(made.id));
    expect(text).toMatch(/which Jo read and edited/);
    expect(text.endsWith('## Goal\nFix the 401')).toBe(true);
    // Sammy is invited to the new chat only; the source has nobody new in it.
    expect(await prisma.chatMember.findMany({ where: { workstreamId: made.id }, select: { userId: true, status: true } })).toEqual([{ userId: 'sammy', status: 'invited' }]);
    expect(await prisma.chatMember.count({ where: { workstreamId: srcId } })).toBe(0);
    // A second one of the same title is numbered past the first.
    expect((await start()).body).toMatchObject({ workstream: 'reorder-401-on-checkout-2' });
  });

  it('negative: nothing is made, and no turn sent, for nobody to invite, without the Full access confirm, or when the box takes nothing of the first message', async () => {
    const count = () => prisma.workstream.count({ where: { projectId } });
    const before = await count();
    sends.calls = [];
    expect(await start({ emails: ['nobody@example.com'] })).toMatchObject({ status: 409, body: { code: 'nobody-invited', refused: [{ email: 'nobody@example.com', code: 'unknown-user' }] } });
    expect(await start({ emails: ['jo@example.com'] })).toMatchObject({ status: 409, body: { code: 'nobody-invited', refused: [{ email: 'jo@example.com', code: 'self' }] } });
    // A project share already reaches every chat: refused before anything is made.
    expect(await start({ emails: ['hal@example.com'] })).toMatchObject({ status: 409, body: { code: 'nobody-invited', refused: [{ email: 'hal@example.com', code: 'shared' }] } });
    expect(sends.calls).toEqual([]);
    expect((await start({ summary: '  ' })).status).toBe(400);
    expect((await start({ emails: [] })).status).toBe(400);
    expect((await routes.chatFromSummaryFor('sammy', projectId, { workstream: 'checkout', summary: 'x', emails: ['hal@example.com'] }, ldOwner)).status).toBe(404);
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: new Date() } });
    expect(await start()).toMatchObject({ status: 409, body: { code: 'full-access-ack' } });
    expect(sends.calls).toEqual([]);
    // A refused first message, and one whose turn never started, leave nothing.
    sends.status = 409;
    expect(await start({ fullAccessAck: true })).toMatchObject({ status: 409, body: { code: 'box-busy' } });
    sends.status = 202;
    sends.notStarted = true;
    expect(await start({ fullAccessAck: true })).toMatchObject({ status: 502, body: { code: 'not-started' } });
    sends.notStarted = false;
    expect(await count()).toBe(before);
    expect(await prisma.chatMember.count({})).toBe(0);
    // A first message that may have reached the box keeps its chat, named, and invites nobody.
    sends.status = 504;
    const kept = await start({ fullAccessAck: true });
    expect(kept).toMatchObject({ status: 502, body: { code: 'not-started', workstream: expect.stringMatching(/^reorder-401-on-checkout(-\d+)?$/) } });
    expect(await count()).toBe(before + 1);
    expect(await prisma.chatMember.count({})).toBe(0);
    // With the confirm and a box that takes it, Sammy's invite carries the confirm; a share named beside him is refused.
    sends.status = 202;
    const ok = await start({ fullAccessAck: true, emails: ['sammy@example.com', 'hal@example.com'] });
    expect(ok).toMatchObject({ status: 200, body: { refused: [{ email: 'hal@example.com', code: 'shared' }] } });
    expect((await prisma.chatMember.findFirstOrThrow({ where: { userId: 'sammy' } })).fullAccessAckAt).not.toBeNull();
  });

  it('from-summary: someone chat-multiplayer-enabled is off for is refused not-enabled before anything is made, as an invite refuses them', async () => {
    const count = () => prisma.workstream.count({ where: { projectId } });
    const before = await count();
    flag.offFor.add('sammy');
    expect(await start()).toMatchObject({ status: 409, body: { code: 'nobody-invited', refused: [{ email: 'sammy@example.com', code: 'not-enabled' }] } });
    expect((await start()).body).toMatchObject({ error: expect.stringContaining("Shared chats aren't on yet") });
    expect(sends.calls).toEqual([]);
    expect(await count()).toBe(before);
    // Named beside someone it is on for, the chat starts with them, and Sammy is refused as the invite would.
    const ok = await start({ emails: ['sammy@example.com', 'carol@example.com'] });
    expect(ok).toMatchObject({ status: 200, body: { refused: [{ email: 'sammy@example.com', code: 'not-enabled' }] } });
    expect((await prisma.chatMember.findMany({ select: { userId: true } })).map(m => m.userId)).toEqual(['carol']);
  });

  it('from-summary: an email that names two accounts apart only by casing names nobody, as the invite reads it; the exact one is invited', async () => {
    await prisma.user.create({ data: { id: 'pat1', googleId: 'g-pat1', googleEmail: 'Pat@example.com', unixUsername: 'pat1', displayName: 'Pat One' } });
    await prisma.user.create({ data: { id: 'pat2', googleId: 'g-pat2', googleEmail: 'PAT@example.com', unixUsername: 'pat2', displayName: 'Pat Two' } });
    try {
      sends.calls = [];
      expect(await start({ emails: ['pat@example.com'] })).toMatchObject({ status: 409, body: { code: 'nobody-invited', refused: [{ email: 'pat@example.com', code: 'unknown-user' }] } });
      expect(sends.calls).toEqual([]);
      const r = await start({ emails: ['PAT@example.com'] });
      expect(r.status).toBe(200);
      expect(await prisma.chatMember.findMany({ select: { userId: true } })).toEqual([{ userId: 'pat2' }]);
    } finally {
      await prisma.chatMember.deleteMany({});
      await prisma.user.deleteMany({ where: { id: { in: ['pat1', 'pat2'] } } });
    }
  });

  it("from-summary: a second chat of the same title is numbered, and a title with no letters or digits names it chat-<n>, never after the source", async () => {
    const again = { workstream: 'checkout', summary: '## Goal\nx', emails: ['sammy@example.com'], fullAccessAck: true };
    const first = await routes.chatFromSummaryFor('jo', projectId, { ...again, title: 'Same title' }, ldOwner);
    const second = await routes.chatFromSummaryFor('jo', projectId, { ...again, title: 'Same title' }, ldOwner);
    expect([first.body, second.body]).toMatchObject([{ workstream: 'same-title' }, { workstream: 'same-title-2' }]);
    const bare = await routes.chatFromSummaryFor('jo', projectId, { ...again, title: '🙂 ✨' }, ldOwner);
    expect(bare.body).toMatchObject({ workstream: 'chat-1', title: '🙂 ✨' });
    for (const r of [first, second, bare]) expect((r.body as { workstream: string }).workstream).not.toContain('checkout');
  });

  it("from-summary: no title leaves the chat untitled and named chat-<n>, never after the source's title (Bugbot and the Security Agent, #2799)", async () => {
    await prisma.workstream.update({ where: { id: srcId }, data: { sessionTitle: 'Private plans', sessionTitleSource: 'person' } });
    for (const title of [undefined, '   ']) {
      const r = await routes.chatFromSummaryFor('jo', projectId, { workstream: 'checkout', title, summary: '## Goal\nx', emails: ['sammy@example.com'], fullAccessAck: true }, ldOwner);
      expect(r.status).toBe(200);
      const name = (r.body as { workstream: string }).workstream;
      expect(name).toMatch(/^chat-\d+$/);
      expect(r.body).toMatchObject({ title: name });
      const made = await prisma.workstream.findUniqueOrThrow({ where: { projectId_name: { projectId, name } } });
      expect(made).toMatchObject({ sessionTitle: null, sessionTitleSource: null, handoffFromWorkstreamId: srcId });
    }
  });

  it('from-summary: an invite that throws after the chat started answers with the chat, so a retry never makes a second (Bugbot, #2799)', async () => {
    const findMany = prisma.projectShare.findMany.bind(prisma.projectShare);
    let calls = 0;
    // The route's own check reads the shares first; the invite's read, the second, throws.
    const spy = vi.spyOn(prisma.projectShare, 'findMany').mockImplementation(((args: Parameters<typeof findMany>[0]) => {
      calls++;
      if (calls === 2) return Promise.reject(new Error('connection reset'));
      return findMany(args);
    }) as unknown as typeof prisma.projectShare.findMany);
    try {
      const r = await routes.chatFromSummaryFor('jo', projectId, { workstream: 'checkout', title: 'Throws', summary: '## Goal\nx', emails: ['sammy@example.com'], fullAccessAck: true }, ldOwner);
      expect(r).toMatchObject({ status: 502, body: { code: 'not-invited', workstream: 'throws' } });
      expect((r.body as { error: string }).error).toMatch(/The new chat throws started without them/);
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.workstream.count({ where: { projectId, name: 'throws' } })).toBe(1);
  });

  it('from-summary: a name another start took between the read and the create is passed for the next (Bugbot, #2799)', async () => {
    const create = prisma.workstream.create.bind(prisma.workstream);
    const spy = vi.spyOn(prisma.workstream, 'create').mockImplementationOnce((async (args: Parameters<typeof create>[0]) => {
      // The other start lands first, on the very name this one picked.
      await create({ data: { projectId, name: (args.data as { name: string }).name, branch: 'other' } });
      return create(args);
    }) as unknown as typeof prisma.workstream.create);
    try {
      const r = await routes.chatFromSummaryFor('jo', projectId, { workstream: 'checkout', title: 'Race me', summary: '## Goal\nx', emails: ['sammy@example.com'], fullAccessAck: true }, ldOwner);
      expect(r).toMatchObject({ status: 200, body: { workstream: 'race-me-2', title: 'Race me' } });
    } finally {
      spy.mockRestore();
    }
  });
});
