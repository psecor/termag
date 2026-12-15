import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { notificationsRouter, type NotificationSettings } from './notifications';
import { MemoryNotificationStore } from '../services/commentNotifications/notificationStore';

let store: MemoryNotificationStore;
let enabled: Set<string>;
let settings: Map<string, NotificationSettings>;
let published: string[];
let server: Server;
let base: string;
const at = (m: number) => new Date(Date.parse('2026-12-11T12:00:00Z') + m * 60_000);

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', notificationsRouter({
    store: new Proxy({} as MemoryNotificationStore, { get: (_t, p) => { const v = (store as never)[p]; return typeof v === 'function' ? (v as Function).bind(store) : v; } }),
    userId: req => req.get('x-user') ?? null,
    enabled: async u => enabled.has(u),
    view: async (_u, rows) => rows.map(r => ({ id: r.id, unread: !r.readAt, thread: r.threadId })) as never,
    settings: async u => settings.get(u) ?? { inbox: true },
    saveSettings: async (u, s) => { const next = { ...(settings.get(u) ?? { inbox: true }), ...s }; settings.set(u, next); return next; },
    readableSpace: async (u, space) => (space === 'plans' && u !== 'outsider' ? 'sp' : null),
    pageThreads: async (spaceId, path) => (spaceId === 'sp' && path === 'plan.html' ? ['t1'] : []),
    publish: u => { published.push(u); },
    now: () => at(100).getTime(),
  }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/notifications`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(async () => {
  store = new MemoryNotificationStore();
  enabled = new Set(['jo', 'outsider']);
  settings = new Map();
  published = [];
  for (const [i, thread] of ['t1', 't2'].entries()) {
    await store.upsertComment({ userId: 'jo', spaceId: 'sp', threadId: thread, commentId: `c${i}`, reason: 'reply', actor: { userId: 'maya' }, at: at(i) });
  }
});

function call(method: string, path: string, user: string | null, body?: unknown) {
  return fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('the inbox routes', () => {
  it('are a 401 signed out and a 404 with the flag off', async () => {
    expect((await call('GET', '/', null)).status).toBe(401);
    const off = await call('GET', '/', 'maya');
    expect(off.status).toBe(404);
    expect((await off.json()).code).toBe('notifications_disabled');
  });

  it('lists the unread count and the items, newest first', async () => {
    const r = await call('GET', '/', 'jo');
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.unread).toBe(2);
    expect(b.inbox).toBe(true);
    expect(b.items.map((i: { thread: string }) => i.thread)).toEqual(['t2', 't1']);
  });

  it('marks one item read, only the caller\'s own, and tells their tabs', async () => {
    const [row] = await store.list('jo', 50);
    expect(await (await call('POST', `/${row.id}/read`, 'outsider')).json()).toEqual({ unread: 0 });
    expect(published).toEqual([]);
    expect(await (await call('POST', `/${row.id}/read`, 'jo')).json()).toEqual({ unread: 1 });
    expect(published).toEqual(['jo']);
  });

  it("marks one page's items read, or all of them", async () => {
    expect(await (await call('POST', '/read', 'jo', { space: 'plans', path: 'plan.html' })).json()).toEqual({ marked: 1, unread: 1 });
    expect(await (await call('POST', '/read', 'jo', { space: 'secret', path: 'plan.html' })).json()).toEqual({ marked: 0, unread: 1 });
    expect((await call('POST', '/read', 'jo', { space: 'plans' })).status).toBe(400);
    expect(await (await call('POST', '/read', 'jo', {})).json()).toEqual({ marked: 1, unread: 0 });
  });

  it('turns the inbox switch off: the bell counts nothing, the items stay', async () => {
    expect((await call('PATCH', '/settings', 'jo', { inbox: 'no' })).status).toBe(400);
    expect((await call('PATCH', '/settings', 'jo', {})).status).toBe(400);
    expect(await (await call('PATCH', '/settings', 'jo', { inbox: false })).json()).toEqual({ settings: { inbox: false } });
    const b = await (await call('GET', '/', 'jo')).json();
    expect(b).toMatchObject({ unread: 0, inbox: false });
    expect(b.items).toHaveLength(2);
  });
});
