// routes/cliDesktopThreadsPrisma.ts: each call is the person's own Mac, found by their id and the
// Mac's key; nothing is stored without the transcript store, or for a Mac that never registered.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliUser } from '../services/cliStore';

const h = vi.hoisted(() => ({ store: { materials: null, rawCap: 1 } as unknown, device: { id: 'dev1' } as unknown, calls: [] as unknown[][] }));
vi.mock('../db', () => ({ prisma: { user: { findUnique: async () => ({ id: 'alice' }) } } }));
vi.mock('../services/chatTranscriptStore', () => ({ getTranscriptStoreConfig: () => h.store }));
vi.mock('../services/desktopThreadsFlag', () => ({ desktopMacThreadsEnabled: async () => true }));
vi.mock('../services/desktopThreads', async (orig) => {
  const real = await orig<typeof import('../services/desktopThreads')>();
  return {
    ...real,
    registerDevice: async (...args: unknown[]) => { h.calls.push(['registerDevice', ...args]); return { id: 'dev1', key: args[1], name: args[2] }; },
    seeDevice: async (...args: unknown[]) => { h.calls.push(['seeDevice', ...args]); return h.device; },
    forgetDevice: async (...args: unknown[]) => { h.calls.push(['forgetDevice', ...args]); return true; },
    saveThread: async (...args: unknown[]) => { h.calls.push(['saveThread', args[1], args[2]]); return { id: 'dt1', bytes: 10, entryCount: 1 }; },
    forgetThread: async (...args: unknown[]) => { h.calls.push(['forgetThread', ...args]); return true; },
    pullReplies: async (...args: unknown[]) => { h.calls.push(['pullReplies', ...args]); return [{ id: 'r1', threadId: 't1', text: 'hi', createdAt: new Date('2026-11-18T16:00:00Z') }]; },
    finishReply: async (...args: unknown[]) => { h.calls.push(['finishReply', ...args.slice(0, 3)]); return args[1] === 'r1'; },
  };
});

const { createPrismaCliDesktopThreads } = await import('./cliDesktopThreadsPrisma');
const threads = createPrismaCliDesktopThreads();
const alice: CliUser = { id: 'alice', googleEmail: 'alice@x', unixUsername: 'alice', displayName: 'alice' };
const MAC = 'alices-macbook-1';
const body = { title: 'Fix it', status: 'idle', threadUpdatedAt: '2026-11-18T16:00:00.000Z', entries: [] };

beforeEach(() => { h.store = { materials: null, rawCap: 1 }; h.device = { id: 'dev1' }; h.calls = []; });

describe('a Mac of the person\'s own', () => {
  it('registers by its key and name, and is looked up by the person and key on every call', async () => {
    expect(await threads.register(alice, MAC, { name: 'Alice MBP' })).toEqual({ status: 200, body: { device: { key: MAC, name: 'Alice MBP' } } });
    expect((await threads.saveThread(alice, MAC, 't1', body)).status).toBe(200);
    expect((await threads.pull(alice, MAC)).body).toEqual({ replies: [{ id: 'r1', threadId: 't1', text: 'hi', createdAt: '2026-11-18T16:00:00.000Z' }] });
    expect(h.calls).toEqual([
      ['registerDevice', 'alice', MAC, 'Alice MBP'],
      ['seeDevice', 'alice', MAC], ['saveThread', { userId: 'alice', deviceId: 'dev1' }, 't1'],
      ['seeDevice', 'alice', MAC], ['pullReplies', 'dev1'],
    ]);
  });

  it('stores nothing for a Mac that never registered, or turned the sync off', async () => {
    h.device = null;
    for (const out of [await threads.saveThread(alice, MAC, 't1', body), await threads.pull(alice, MAC), await threads.forgetThread(alice, MAC, 't1'), await threads.finish(alice, MAC, 'r1', {})]) {
      expect(out).toMatchObject({ status: 404, body: { code: 'no_device' } });
    }
    expect(h.calls.filter(c => c[0] !== 'seeDevice')).toEqual([]);
  });

  it('stores nothing where termag keeps no transcripts', async () => {
    h.store = null;
    expect(await threads.saveThread(alice, MAC, 't1', body)).toMatchObject({ status: 503, body: { code: 'store_off' } });
    expect(h.calls).toEqual([]);
  });

  it("refuses a bad key, thread id, name or body, and a reply that isn't waiting for this Mac", async () => {
    expect((await threads.register(alice, 'bad key', { name: 'x' })).status).toBe(400);
    expect((await threads.register(alice, MAC, {})).status).toBe(400);
    expect((await threads.saveThread(alice, MAC, 'a b', body)).status).toBe(400);
    expect((await threads.saveThread(alice, MAC, 't1', { ...body, status: 'done' })).status).toBe(400);
    expect((await threads.forget(alice, '../x')).status).toBe(400);
    expect(await threads.finish(alice, MAC, 'r9', {})).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(await threads.finish(alice, MAC, 'r1', { error: 'gone' })).toEqual({ status: 200, body: { ok: true } });
    expect(h.calls.filter(c => c[0] === 'finishReply')).toEqual([['finishReply', 'dev1', 'r9', { error: null }], ['finishReply', 'dev1', 'r1', { error: 'gone' }]]);
  });

  it('deletes the Mac and its copies when the sync is turned off', async () => {
    expect(await threads.forget(alice, MAC)).toEqual({ status: 200, body: { deleted: true } });
    expect(h.calls).toEqual([['forgetDevice', 'alice', MAC]]);
  });
});
