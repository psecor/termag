// termag web's Mac-only desktop threads (routes/desktopThreads.ts) over the real store
// (services/desktopThreads.ts) and a fake database: the owner's only, behind its flag, and a
// reply is queued only from a same-origin JSON POST, for the Mac to pull.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const db = vi.hoisted(() => ({
  threads: [] as Array<Record<string, unknown> & { id: string; userId: string }>,
  replies: [] as Array<Record<string, unknown>>,
  flagOn: true,
}));
const matches = (row: Record<string, unknown>, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => row[k] === v);
vi.mock('../db', () => ({
  prisma: {
    desktopThread: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => db.threads.filter(t => matches(t, where)),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => db.threads.find(t => matches(t, where)) ?? null,
    },
    desktopThreadReply: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const r = { id: `r${db.replies.length + 1}`, createdAt: new Date('2026-11-18T16:00:00Z'), ...data }; db.replies.push(r); return r; },
      deleteMany: async ({ where }: { where: { id: string; claimedAt: null; thread: { id: string; userId: string } } }) => {
        const owned = db.threads.some(t => t.id === where.thread.id && t.userId === where.thread.userId);
        const i = db.replies.findIndex(r => r.id === where.id && r.desktopThreadId === where.thread.id && r.claimedAt == null);
        if (!owned || i < 0) return { count: 0 };
        db.replies.splice(i, 1);
        return { count: 1 };
      },
    },
  },
}));
vi.mock('../middleware/auth', () => ({
  requireAuth: (req: express.Request, res: express.Response, next: () => void) => {
    const id = req.get('x-test-user');
    if (!id) { res.status(401).end(); return; }
    (req as { user?: unknown }).user = { id, unixUsername: id };
    next();
  },
}));
vi.mock('../services/desktopThreadsFlag', () => ({ desktopMacThreadsEnabled: async () => db.flagOn }));
vi.mock('../services/chatTranscriptStore', () => ({ getTranscriptStoreConfig: () => ({ materials: null, rawCap: 1 }) }));
vi.mock('../auth/wsOrigin', () => ({ allowedWsOrigins: () => new Set(['https://termag.example']) }));

const { desktopThreadsRouter } = await import('./desktopThreads');

const ENTRIES = [{ type: 'user', message: { role: 'user', content: 'Fix it' } }];
const thread = (id: string, userId: string) => ({
  id, userId, deviceId: `dev-${userId}`, threadId: `t-${id}`, title: `Thread ${id}`, status: 'idle', projectName: 'web',
  threadUpdatedAt: new Date('2026-11-18T15:00:00Z'), sealed: false, entries: Buffer.from(JSON.stringify(ENTRIES)), truncated: false,
  device: { id: `dev-${userId}`, name: `${userId}'s MacBook`, lastSeenAt: new Date() }, _count: { replies: 0 }, replies: [],
});

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/desktop-threads', desktopThreadsRouter());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { db.threads = [thread('a1', 'alice'), thread('b1', 'bob')]; db.replies = []; db.flagOn = true; });

const as = (user: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}/api/desktop-threads${path}`, { ...init, headers: { 'x-test-user': user, 'sec-fetch-site': 'same-origin', ...(init.headers ?? {}) } });
const reply = (user: string, id: string, body: unknown, headers: Record<string, string> = {}) =>
  as(user, `/${id}/replies`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe("termag web's Mac-only threads", () => {
  it("lists only the person's own, each with its Mac and whether it's awake", async () => {
    const res = await as('alice', '');
    expect(res.status).toBe(200);
    const { threads } = await res.json() as { threads: Array<{ id: string; device: { name: string; awake: boolean } }> };
    expect(threads.map(t => t.id)).toEqual(['a1']);
    expect(threads[0]!.device).toMatchObject({ id: 'dev-alice', name: "alice's MacBook", awake: true });
  });

  it("reads the owner's thread, opened, and nobody else's", async () => {
    const mine = await as('alice', '/a1');
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ thread: { id: 'a1', title: 'Thread a1' }, entries: ENTRIES, truncated: false, replies: [] });
    expect((await as('alice', '/b1')).status).toBe(404);
    expect((await as('eve', '/a1')).status).toBe(404);
  });

  it('queues the owner\'s reply for the Mac to pull, and no one else\'s', async () => {
    const res = await reply('alice', 'a1', { text: 'Now run the tests' });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ reply: { id: 'r1', text: 'Now run the tests', state: 'waiting' } });
    expect(db.replies).toEqual([expect.objectContaining({ desktopThreadId: 'a1', senderId: 'alice', text: 'Now run the tests' })]);
    expect((await reply('bob', 'a1', { text: 'hi' })).status).toBe(404);
    expect((await reply('alice', 'a1', { text: '  ' })).status).toBe(400);
    expect(db.replies).toHaveLength(1);
  });

  it('queues nothing from another site, or from a form', async () => {
    expect((await reply('alice', 'a1', { text: 'hi' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await reply('alice', 'a1', { text: 'hi' }, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    const form = await as('alice', '/a1/replies', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'text=hi' });
    expect(form.status).toBe(400);
    expect(db.replies).toEqual([]);
  });

  it('takes back a reply the Mac has not pulled, the owner\'s own only', async () => {
    await reply('alice', 'a1', { text: 'one' });
    expect((await as('bob', '/a1/replies/r1', { method: 'DELETE' })).status).toBe(409);
    expect((await as('alice', '/a1/replies/r1', { method: 'DELETE' })).status).toBe(200);
    expect(db.replies).toEqual([]);
    await reply('alice', 'a1', { text: 'two' });
    db.replies[0]!.claimedAt = new Date();
    expect((await as('alice', `/a1/replies/${db.replies[0]!.id as string}`, { method: 'DELETE' })).status).toBe(409);
  });

  it('is 404 with the flag off, and 401 signed out', async () => {
    db.flagOn = false;
    for (const res of [await as('alice', ''), await as('alice', '/a1'), await reply('alice', 'a1', { text: 'hi' })]) expect(res.status).toBe(404);
    expect(db.replies).toEqual([]);
    expect((await fetch(`${base}/api/desktop-threads`)).status).toBe(401);
  });
});
