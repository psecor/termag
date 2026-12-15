/**
 * Held messages (chatHeld.ts): a message sent while the chat comes up on its
 * new box goes in after the restore, oldest first, once; a refusal keeps it
 * with its error and the next one goes on; a claim another process holds is
 * left alone, and a stale one is taken over.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  type Row = { id: string; projectId: string; workstreamId: string; senderId: string; text: string; model: string | null; backend: string | null; effort: string | null; claimedAt: Date | null; error: string | null; createdAt: Date; images?: unknown; imageTypes?: string[]; boxStartedAt?: Date | null; sendId?: string | null; queue?: boolean };
  const state = { rows: [] as Row[], n: 0 };
  const match = (r: Row, w: Record<string, unknown>) => (w.id === undefined || r.id === w.id)
    && (w.workstreamId === undefined || r.workstreamId === w.workstreamId)
    && (w.senderId === undefined || r.senderId === w.senderId)
    && (w.sendId === undefined || (r.sendId ?? null) === w.sendId)
    && (w.createdAt === undefined || r.createdAt < (w.createdAt as { lt: Date }).lt)
    && (w.error === undefined || (w.error !== null && typeof w.error === 'object' ? r.error !== null : r.error === w.error))
    && (w.OR === undefined || (w.OR as Array<{ claimedAt: null | { lt: Date } }>).some(o => (o.claimedAt === null ? r.claimedAt === null : r.claimedAt != null && r.claimedAt < o.claimedAt.lt)));
  const prisma = {
    chatHeldMessage: {
      count: async ({ where }: { where: Record<string, unknown> }) => state.rows.filter(r => match(r, where)).length,
      create: async ({ data }: { data: Partial<Row> }) => {
        const row = { id: `m${++state.n}`, model: null, backend: null, effort: null, claimedAt: null, error: null, createdAt: new Date(Date.UTC(2026, 9, 27, 12, 0, state.n)), ...data } as Row;
        state.rows.push(row);
        return { id: row.id };
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => state.rows.filter(r => match(r, where)).sort((a, b) => +a.createdAt - +b.createdAt)[0] ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => state.rows.filter(r => match(r, where)).sort((a, b) => +a.createdAt - +b.createdAt),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = state.rows.filter(r => match(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.rows.length;
        state.rows = state.rows.filter(r => !match(r, where));
        return { count: before - state.rows.length };
      },
    },
  };
  return { prisma, state };
});
vi.mock('../db', () => ({ prisma: db.prisma }));

import { deliverHeld, HELD_CLAIM_STALE_MS, HELD_IMAGES_MAX, HELD_MAX, heldFor, heldImage, holdMessage, onHeldRefused, takeRefused, type DeliverOutcome, type HeldMessage, type HeldRefused } from './chatHeld';

const k = { projectId: 'p1', workstreamId: 'ws1', senderId: 'owner' };

beforeEach(() => { db.state.rows = []; db.state.n = 0; });

describe('held messages', () => {
  it('go in after the restore, oldest first, each once', async () => {
    await holdMessage(k, { text: 'first' });
    await holdMessage(k, { text: 'second' });
    let restored = false;
    const got: string[] = [];
    const send = async (m: HeldMessage): Promise<DeliverOutcome> => {
      if (!restored) return { kind: 'not-ready' };
      got.push(m.text);
      return { kind: 'sent' };
    };
    expect(await deliverHeld('ws1', send)).toBe(0);
    expect((await heldFor('ws1')).map(m => m.text)).toEqual(['first', 'second']);
    expect(db.state.rows.every(r => r.claimedAt === null)).toBe(true);
    restored = true;
    expect(await deliverHeld('ws1', send)).toBe(2);
    expect(got).toEqual(['first', 'second']);
    expect(await heldFor('ws1')).toEqual([]);
    expect(await deliverHeld('ws1', send)).toBe(0);
    expect(got).toEqual(['first', 'second']);
  });

  it('a message the chat refuses for good stays with its error, and the next goes on', async () => {
    await holdMessage(k, { text: 'bad model' });
    await holdMessage(k, { text: 'fine' });
    const send = async (m: HeldMessage): Promise<DeliverOutcome> => (m.text === 'bad model' ? { kind: 'refused', error: 'unknown model' } : { kind: 'sent' });
    expect(await deliverHeld('ws1', send)).toBe(1);
    expect(await heldFor('ws1')).toMatchObject([{ id: 'm1', text: 'bad model', error: 'unknown model' }]);
  });

  it('tells who sent a message the chat refuses for good, and its send id, so a comment batch is taken back', async () => {
    await holdMessage(k, { text: 'batch', sendId: '0b6f3c1e-4b7a-4d2e-9f00-3a1b2c3d4e5f' });
    await holdMessage(k, { text: 'fine' });
    const heard: HeldRefused[] = [];
    const stop = onHeldRefused(m => { heard.push(m); });
    try {
      await deliverHeld('ws1', async m => (m.text === 'batch' ? { kind: 'refused', error: 'no images here' } : { kind: 'sent' }));
    } finally { stop(); }
    expect(heard).toEqual([{ id: 'm1', projectId: 'p1', workstreamId: 'ws1', senderId: 'owner', sendId: '0b6f3c1e-4b7a-4d2e-9f00-3a1b2c3d4e5f' }]);
  });

  it('keeps a Queue send as Queue, for its delivery to send it so (Devin, #2808)', async () => {
    await holdMessage(k, { text: 'the comments', queue: true });
    await holdMessage(k, { text: 'fix the build' });
    const got: Array<boolean | undefined> = [];
    await deliverHeld('ws1', async m => { got.push(m.queue); return { kind: 'sent' }; });
    expect(got).toEqual([true, undefined]);
  });

  it('a live claim (another process) is left alone; a stale one is taken over', async () => {
    await holdMessage(k, { text: 'one' });
    db.state.rows[0].claimedAt = new Date();
    const send = vi.fn(async (): Promise<DeliverOutcome> => ({ kind: 'sent' }));
    expect(await deliverHeld('ws1', send)).toBe(0);
    expect(send).not.toHaveBeenCalled();
    db.state.rows[0].claimedAt = new Date(Date.now() - HELD_CLAIM_STALE_MS - 1000);
    expect(await deliverHeld('ws1', send)).toBe(1);
  });

  // a new session's first message carries a send id, and a retry whose answer was lost sends it again.
  it('the same send held twice is one row, answered as the first; another id or none is another message', async () => {
    expect(await holdMessage(k, { text: 'fix the build', sendId: 'send-0001' })).toEqual({ id: 'm1', position: 1 });
    expect(await holdMessage(k, { text: 'fix the build', sendId: 'send-0001' })).toEqual({ id: 'm1', position: 1, duplicate: true });
    expect(await holdMessage(k, { text: 'and the tests', sendId: 'send-0002' })).toEqual({ id: 'm2', position: 2 });
    expect(await holdMessage(k, { text: 'no id' })).toEqual({ id: 'm3', position: 3 });
    expect(await holdMessage({ ...k, workstreamId: 'ws2' }, { text: 'fix the build', sendId: 'send-0001' })).toEqual({ id: 'm4', position: 1 });
    expect((await heldFor('ws1')).map(m => m.text)).toEqual(['fix the build', 'and the tests', 'no id']);
  });

  it('a held send goes to delivery with its id, once', async () => {
    await holdMessage(k, { text: 'fix the build', sendId: 'send-0001' });
    const got: HeldMessage[] = [];
    expect(await deliverHeld('ws1', async m => { got.push(m); return { kind: 'sent' }; })).toBe(1);
    expect(await deliverHeld('ws1', async m => { got.push(m); return { kind: 'sent' }; })).toBe(0);
    expect(got.map(m => [m.text, m.sendId])).toEqual([['fix the build', 'send-0001']]);
  });

  it('a chat holds at most HELD_MAX', async () => {
    for (let i = 0; i < HELD_MAX; i++) expect(await holdMessage(k, { text: `m${i}` })).not.toBeNull();
    expect(await holdMessage(k, { text: 'one too many' })).toBeNull();
  });
});

// A message sent with images while the box is down keeps them here, on the
// orchestrator, so a closed tab or a reload loses nothing (#971).
describe('held images', () => {
  const png = { mediaType: 'image/png', data: 'aGVsbG8=' };

  it('are kept with the message and go out with it; the view lists their types only', async () => {
    await holdMessage(k, { text: 'look', images: [png] });
    expect(await heldFor('ws1')).toEqual([{ id: 'm1', text: 'look', error: null, senderId: 'owner', imageTypes: ['image/png'] }]);
    expect(await heldImage('m1', 'ws1', 0)).toEqual({ mediaType: 'image/png', data: Buffer.from('hello') });
    expect(await heldImage('m1', 'ws1', 1)).toBeNull();
    expect(await heldImage('m1', 'other-ws', 0)).toBeNull();
    const got: HeldMessage[] = [];
    await deliverHeld('ws1', async m => { got.push(m); return { kind: 'sent' }; });
    expect(got[0].images).toEqual([png]);
  });

  // Devin on #1976: a new session's first message with a PDF, held while its box provisions, keeps the PDF's name.
  it("keep a PDF's name, and hand it to delivery", async () => {
    const pdf = { mediaType: 'application/pdf', data: 'JVBERi0=', name: 'before.pdf' };
    await holdMessage(k, { text: 'compare them', images: [pdf, png] });
    const got: HeldMessage[] = [];
    await deliverHeld('ws1', async m => { got.push(m); return { kind: 'sent' }; });
    expect(got[0].images).toEqual([pdf, png]);
  });

  it('a chat holds at most HELD_IMAGES_MAX images waiting', async () => {
    const many = Array.from({ length: HELD_IMAGES_MAX }, () => png);
    expect(await holdMessage(k, { text: 'a', images: many })).not.toBeNull();
    expect(await holdMessage(k, { text: 'b', images: [png] })).toBeNull();
    expect(await holdMessage(k, { text: 'text still goes' })).not.toBeNull();
  });

  it('one the chat refused goes back to its sender once, text and images, and is gone', async () => {
    await holdMessage(k, { text: 'look', images: [png] });
    await deliverHeld('ws1', async () => ({ kind: 'refused', error: 'no images here' }));
    expect(await takeRefused('m1', 'ws1', 'someone-else')).toBeNull();
    expect(await takeRefused('m1', 'ws1', 'owner')).toEqual({ text: 'look', images: [png], error: 'no images here' });
    expect(await takeRefused('m1', 'ws1', 'owner')).toBeNull();
    expect(await heldFor('ws1')).toEqual([]);
  });

  it('one still waiting is not taken back', async () => {
    await holdMessage(k, { text: 'look' });
    expect(await takeRefused('m1', 'ws1', 'owner')).toBeNull();
    expect(await heldFor('ws1')).toHaveLength(1);
  });
});

