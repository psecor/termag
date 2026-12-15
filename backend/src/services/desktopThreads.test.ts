// services/desktopThreads.ts: what a Mac's upload may hold, the sealed copy's binding, and
// the reply queue a Mac pulls.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  upsert: vi.fn(async () => ({ id: 'dt1' })),
  findMany: vi.fn(async () => [] as unknown[]),
  updateMany: vi.fn(async () => ({ count: 1 })),
  sealed: [] as Array<Record<string, string>>,
}));
vi.mock('../db', () => ({
  prisma: {
    desktopThread: { upsert: h.upsert },
    desktopThreadReply: { findMany: h.findMany, updateMany: h.updateMany },
  },
}));
vi.mock('./sealedMessages', () => ({
  sealBytes: vi.fn(async (_m: unknown, plain: Buffer, ctx: Record<string, string>) => { h.sealed.push(ctx); return Buffer.concat([Buffer.from('sealed:'), plain]); }),
  openBytes: vi.fn(),
}));

const {
  DESKTOP_THREAD_MAX_BYTES, DesktopThreadInputError, REPLY_CLAIM_STALE_MS, deviceName, finishReply, isDesktopThreadId, isDeviceKey,
  pullReplies, saveThread, threadUpload, viewEntries,
} = await import('./desktopThreads');

const SEALING = { materials: {} as never, rawCap: 1 };
const PLAIN = { materials: null, rawCap: 1 };
const upload = (over: Record<string, unknown> = {}) => ({
  title: 'Fix the login bug', status: 'working', projectName: '/Users/alice/src/web',
  threadUpdatedAt: '2026-11-18T16:00:00.000Z',
  entries: [{ type: 'user', message: { role: 'user', content: 'Fix it' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'On it' }] } }],
  ...over,
});

beforeEach(() => { vi.clearAllMocks(); h.sealed = []; });

describe('an upload', () => {
  it("keeps web's chat entries and drops what web doesn't read", () => {
    expect(viewEntries([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi', secretField: 1 }, extra: true },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'audio', data: 'AAAA' }, { type: 'tool_use', name: 'Bash', input: {} }] } },
      { type: 'system', message: { content: 'x' } }, { type: 'user' }, null, 'text',
    ])).toEqual([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Bash', input: {} }] } },
    ]);
  });

  it("drops a subagent's sidechain lines, which aren't the thread's (Bugbot)", () => {
    expect(viewEntries([
      { type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
      { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent reply' }] } },
      { type: 'user', message: { role: 'user', content: 'mine' } },
    ])).toEqual([{ type: 'user', message: { role: 'user', content: 'mine' } }]);
  });

  it("keeps a tool's own meta line, which web folds into its call, and no other meta line (Devin)", () => {
    expect(viewEntries([
      { type: 'user', isMeta: true, sourceToolUseID: 'skill-1', message: { role: 'user', content: [{ type: 'text', text: 'SKILL.md' }] } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'a caveat line' } },
    ])).toEqual([
      { type: 'user', isMeta: true, sourceToolUseID: 'skill-1', message: { role: 'user', content: [{ type: 'text', text: 'SKILL.md' }] } },
    ]);
  });

  it("puts [image] for an image, nested in a tool result too, so a screenshot never fills the copy (Devin)", () => {
    const shot = 'A'.repeat(1_200_000);
    const [entry] = viewEntries([{ type: 'user', message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', data: shot } },
      { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', data: shot } }] },
    ] } }]);
    expect(entry!.message.content).toEqual([
      { type: 'text', text: '[image]' },
      { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'see' }, { type: 'text', text: '[image]' }] },
    ]);
    expect(JSON.stringify(entry).length).toBeLessThan(1000);
  });

  it('names the local project by its folder, never its path, and refuses a bad status, time or list', () => {
    expect(threadUpload(upload()).projectName).toBe('web');
    expect(threadUpload(upload({ title: '  ' })).title).toBe('New thread');
    for (const bad of [{ status: 'done' }, { threadUpdatedAt: 'soon' }, { entries: 'all' }]) {
      expect(() => threadUpload(upload(bad))).toThrow(DesktopThreadInputError);
    }
  });

  it("checks a Mac's key, a thread id and a Mac's name", () => {
    expect(isDeviceKey('8f2c1a9e-4d1b')).toBe(true);
    expect(isDeviceKey('short')).toBe(false);
    expect(isDeviceKey('a/b/c/d/e/f/g')).toBe(false);
    expect(isDesktopThreadId('0b6f3f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b')).toBe(true);
    expect(isDesktopThreadId('a b')).toBe(false);
    expect(deviceName(" Alice's\u0007MacBook Pro ")).toBe("Alice's MacBook Pro");
    expect(() => deviceName('')).toThrow(DesktopThreadInputError);
  });
});

describe('a saved copy', () => {
  it('is sealed bound to its Mac and thread, and replaced whole', async () => {
    const saved = await saveThread(SEALING, { userId: 'alice', deviceId: 'dev1' }, 'thread-1', threadUpload(upload()));
    expect(saved.entryCount).toBe(2);
    expect(h.sealed).toEqual([{ purpose: 'termag-desktop-thread', deviceId: 'dev1', threadId: 'thread-1' }]);
    const call = h.upsert.mock.calls[0]![0] as { where: unknown; create: Record<string, unknown>; update: Record<string, unknown> };
    expect(call.where).toEqual({ deviceId_threadId: { deviceId: 'dev1', threadId: 'thread-1' } });
    expect(call.create).toMatchObject({ userId: 'alice', deviceId: 'dev1', threadId: 'thread-1', sealed: true, status: 'working', projectName: 'web' });
    expect(String(call.update.entries)).toMatch(/^sealed:/);
  });

  it('is stored unsealed only where the store is', async () => {
    await saveThread(PLAIN, { userId: 'alice', deviceId: 'dev1' }, 'thread-1', threadUpload(upload()));
    expect(h.sealed).toEqual([]);
    expect((h.upsert.mock.calls[0]![0] as { create: { sealed: boolean } }).create.sealed).toBe(false);
  });

  it('is refused past 1 MiB, with nothing stored', async () => {
    // Each block is kept whole up to 64 KiB (elideEntry), so it takes many to pass 1 MiB.
    const big = Array.from({ length: 20 }, () => ({ type: 'user', message: { role: 'user', content: 'x'.repeat(DESKTOP_THREAD_MAX_BYTES / 16) } }));
    await expect(saveThread(SEALING, { userId: 'alice', deviceId: 'dev1' }, 't', threadUpload(upload({ entries: big })))).rejects.toMatchObject({ status: 413, code: 'too_large' });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.sealed).toEqual([]);
  });
});

describe('the replies a Mac pulls', () => {
  it("are the Mac's own waiting ones, oldest first, a stale take included, each taken once", async () => {
    const now = new Date('2026-11-18T16:00:00.000Z');
    h.findMany.mockResolvedValue([
      { id: 'r1', text: 'one', createdAt: new Date(1), claimedAt: null, thread: { threadId: 't1' } },
      { id: 'r2', text: 'two', createdAt: new Date(2), claimedAt: new Date(now.getTime() - REPLY_CLAIM_STALE_MS - 1), thread: { threadId: 't1' } },
    ]);
    h.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect((await pullReplies('dev1', now)).map(r => r.id)).toEqual(['r1']);
    const where = (h.findMany.mock.calls[0]![0] as { where: Record<string, unknown> }).where;
    expect(where).toMatchObject({ deliveredAt: null, error: null, thread: { deviceId: 'dev1' } });
    expect(where.OR).toEqual([{ claimedAt: null }, { claimedAt: { lt: new Date(now.getTime() - REPLY_CLAIM_STALE_MS) } }]);
    // Taken only if still as read: a second pull that got there first keeps it.
    expect(h.updateMany.mock.calls[1]![0]).toMatchObject({ where: { id: 'r2', claimedAt: where.OR && new Date(now.getTime() - REPLY_CLAIM_STALE_MS - 1) } });
  });

  it("end delivered, or with the Mac's reason, only for this Mac's waiting reply", async () => {
    const now = new Date('2026-11-18T16:00:00.000Z');
    expect(await finishReply('dev1', 'r1', {}, now)).toBe(true);
    expect(h.updateMany.mock.calls[0]![0]).toEqual({ where: { id: 'r1', thread: { deviceId: 'dev1' }, deliveredAt: null, error: null }, data: { deliveredAt: now } });
    await finishReply('dev1', 'r2', { error: 'The thread is gone' }, now);
    expect((h.updateMany.mock.calls[1]![0] as { data: unknown }).data).toEqual({ error: 'The thread is gone' });
    h.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await finishReply('dev1', 'r9', {}, now)).toBe(false);
  });
});
