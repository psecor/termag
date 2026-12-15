import { randomBytes } from 'crypto';
import { gunzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RawAesKeyringNode, RawAesWrappingSuiteIdentifier } from '@aws-crypto/client-node';

// In-memory chat_transcripts and chat_transcript_chunks, with just the
// queries the store makes. $transaction runs an array or a callback; a
// callback's throw leaves the tables as they were.
const db = vi.hoisted(() => {
  type T = { projectId: string; workstreamId: string; sessionId: string; rawBytes: bigint; rawCapped: boolean; current: boolean; latestGoal?: unknown };
  type C = { projectId: string; workstreamId: string; sessionId: string; byteStart: bigint; byteEnd: bigint; sealed: boolean; raw: Buffer | null; entries: Buffer; entryCount: number };
  const state = { transcripts: [] as T[], chunks: [] as C[] };
  const sameChat = (a: { projectId: string; workstreamId: string }, w: { projectId?: string; workstreamId?: string }) =>
    (w.projectId === undefined || a.projectId === w.projectId) && (w.workstreamId === undefined || a.workstreamId === w.workstreamId);
  const pick = <R extends object>(row: R, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).map(k => [k, (row as Record<string, unknown>)[k]])) : row;
  const matchT = (t: T, w: Record<string, unknown>) => sameChat(t, w)
    && (w.sessionId === undefined || t.sessionId === w.sessionId)
    && (w.current === undefined || t.current === w.current)
    && (w.rawBytes === undefined || t.rawBytes === w.rawBytes)
    && (w.NOT === undefined || t.sessionId !== (w.NOT as { sessionId: string }).sessionId);
  const sessionMatches = (c: C, w: Record<string, unknown>) => w.sessionId === undefined
    || (typeof w.sessionId === 'object' ? (w.sessionId as { not?: string }).not !== c.sessionId : c.sessionId === w.sessionId);
  const matchC = (c: C, w: Record<string, unknown>) => sameChat(c, w) && sessionMatches(c, w)
    && (w.byteStart === undefined || c.byteStart >= (w.byteStart as { gte: bigint }).gte);
  const key = (w: { projectId_workstreamId_sessionId: { projectId: string; workstreamId: string; sessionId: string } }) => w.projectId_workstreamId_sessionId;
  const prisma = {
    chatTranscript: {
      findFirst: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const t = state.transcripts.find(r => matchT(r, where));
        return t ? pick(t, select) : null;
      },
      findUnique: async ({ where, select }: { where: Parameters<typeof key>[0]; select?: Record<string, boolean> }) => {
        const t = state.transcripts.find(r => matchT(r, key(where)));
        return t ? pick(t, select) : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<T> }) => {
        const hit = state.transcripts.filter(r => matchT(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      upsert: async ({ where, create, update }: { where: Parameters<typeof key>[0]; create: Partial<T>; update: Partial<T> }) => {
        const t = state.transcripts.find(r => matchT(r, key(where)));
        if (t) Object.assign(t, update);
        else state.transcripts.push({ rawBytes: 0n, rawCapped: false, current: true, ...create } as T);
      },
    },
    chatTranscriptChunk: {
      create: async ({ data }: { data: C }) => {
        if (state.chunks.some(c => matchC(c, data) && c.byteStart === data.byteStart)) throw new Error('unique violation');
        state.chunks.push({ ...data });
      },
      findMany: async ({ where, orderBy, select }: { where: Record<string, unknown>; orderBy: { byteStart: 'asc' | 'desc' }; select?: Record<string, boolean> }) => {
        const rows = state.chunks.filter(c => matchC(c, where)).sort((a, b) => Number(a.byteStart - b.byteStart));
        if (orderBy.byteStart === 'desc') rows.reverse();
        return rows.map(r => pick(r, select));
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        state.chunks = state.chunks.filter(c => !matchC(c, where));
      },
      count: async ({ where }: { where: Record<string, unknown> & { raw?: { not: null } } }) =>
        state.chunks.filter(c => matchC(c, where) && (where.raw === undefined || c.raw != null)).length,
      findFirst: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const c = state.chunks.find(r => matchC(r, where));
        return c ? pick(c, select) : null;
      },
      findUnique: async ({ where, select }: { where: { projectId_workstreamId_sessionId_byteStart: { projectId: string; workstreamId: string; sessionId: string; byteStart: bigint } }; select?: Record<string, boolean> }) => {
        const k = where.projectId_workstreamId_sessionId_byteStart;
        const c = state.chunks.find(r => sameChat(r, k) && r.sessionId === k.sessionId && r.byteStart === k.byteStart);
        return c ? pick(c, select) : null;
      },
    },
    async $transaction(arg: unknown) {
      if (Array.isArray(arg)) return Promise.all(arg);
      const saved = structuredClone(state);
      try { return await (arg as (tx: unknown) => Promise<unknown>)(prisma); } catch (err) {
        state.transcripts = saved.transcripts; state.chunks = saved.chunks;
        throw err;
      }
    },
  };
  return { prisma, state };
});
vi.mock('../db', () => ({ prisma: db.prisma }));

import { cachingMaterials } from './sealedMessages';
import {
  appendChunk, encryptionContextFor, getTranscriptStoreConfig, pageChunks, readStoredView, resetSession, storedRawChunks, storedRawCompleteOf, storedRawOf, transcriptHead,
  type TranscriptStoreConfig,
} from './chatTranscriptStore';

const keyring = () => new RawAesKeyringNode({
  keyName: 'test', keyNamespace: 'termag-test', unencryptedMasterKey: randomBytes(32),
  wrappingSuite: RawAesWrappingSuiteIdentifier.AES256_GCM_IV12_TAG16_NO_PADDING,
});
const chat = { projectId: 'proj1', workstreamId: 'ws1' };
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const lines = (...texts: string[]) => Buffer.from(texts.map(t => `${JSON.stringify({ type: 'user', uuid: t, message: { role: 'user', content: t } })}\n`).join(''));

let cfg: TranscriptStoreConfig;
beforeEach(() => {
  db.state.transcripts = [];
  db.state.chunks = [];
  cfg = { materials: keyring(), rawCap: 1024 * 1024 };
});

describe('getTranscriptStoreConfig', () => {
  it('is off without a key unless plaintext is allowed, and never with a key that is not an ARN', () => {
    expect(getTranscriptStoreConfig({})).toBeNull();
    expect(getTranscriptStoreConfig({ CHAT_TRANSCRIPT_ALLOW_PLAINTEXT: '1' })).toEqual({ materials: null, rawCap: 64 * 1024 * 1024 });
    expect(getTranscriptStoreConfig({ CHAT_TRANSCRIPT_KMS_KEY_ID: 'alias/termag-chat-transcripts', CHAT_TRANSCRIPT_ALLOW_PLAINTEXT: '1' })).toBeNull();
    const arn = 'arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab';
    const on = getTranscriptStoreConfig({ CHAT_TRANSCRIPT_KMS_KEY_ID: arn, CHAT_TRANSCRIPT_RAW_CAP: '100' });
    expect(on?.materials).toBeTruthy();
    expect(on?.rawCap).toBe(100);
  });
});

describe('encryptionContextFor', () => {
  it('names the purpose, the chat, the session and the offset', () => {
    expect(encryptionContextFor({ ...chat, sessionId: S1, byteStart: 42 })).toEqual({
      purpose: 'termag-chat-transcript', projectId: 'proj1', workstreamId: 'ws1', sessionId: S1, byteStart: '42',
    });
    expect(() => encryptionContextFor({ ...chat, sessionId: '../x', byteStart: 0 })).toThrow(/session id/);
    expect(() => encryptionContextFor({ ...chat, sessionId: S1, byteStart: -1 })).toThrow(/offset/);
  });
});

describe('appendChunk and readStoredView', () => {
  it('stores turns in order, sealed, and reads the view back', async () => {
    const a = lines('one', 'two');
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a)).toEqual({ ok: true, rawBytes: a.length });
    const b = lines('three');
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, b)).toEqual({ ok: true, rawBytes: a.length + b.length });
    expect(await transcriptHead(chat.projectId, chat.workstreamId)).toEqual({ sessionId: S1, rawBytes: a.length + b.length, rawCapped: false });
    // Nothing readable at rest.
    for (const c of db.state.chunks) {
      expect(c.sealed).toBe(true);
      expect(c.entries.includes(Buffer.from('three'))).toBe(false);
    }
    const view = await readStoredView(cfg, chat.projectId, chat.workstreamId);
    expect(view?.sessionId).toBe(S1);
    expect(view?.entries.map(e => e.message.content)).toEqual(['one', 'two', 'three']);
    expect(view?.incomplete).toBeUndefined();
  });

  it('reports incomplete when a displayed prompt was cut to fit the stored view', async () => {
    // The send limit allows 100,000 characters; elideEntry keeps 64 KiB of any text block.
    const a = Buffer.from(`${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'x'.repeat(70 * 1024) } })}\n`);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    const view = await readStoredView(cfg, chat.projectId, chat.workstreamId);
    expect(String(view?.entries[0].message.content)).toMatch(/… \[\d+ bytes elided\]$/);
    expect(view?.incomplete).toBe(true);
  });

  it('keeps the raw bytes, gzipped and sealed', async () => {
    const plain = { materials: null, rawCap: cfg.rawCap };
    const a = lines('one');
    await appendChunk(plain, { ...chat, sessionId: S1, byteStart: 0 }, a);
    expect(gunzipSync(db.state.chunks[0].raw!).equals(a)).toBe(true);
    expect(db.state.chunks[0].sealed).toBe(false);
  });

  it('refuses an offset that is not where the session ends, with the one it has', async () => {
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 5 }, lines('x'))).toEqual({ ok: false, expected: 0 });
    const a = lines('one');
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a)).toEqual({ ok: false, expected: a.length });
    expect(db.state.chunks).toHaveLength(1);
  });

  it('makes a new session the live one and leaves the old one stored', async () => {
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, lines('old'));
    await appendChunk(cfg, { ...chat, sessionId: S2, byteStart: 0 }, lines('new'));
    expect(db.state.transcripts.map(t => [t.sessionId, t.current])).toEqual([[S1, false], [S2, true]]);
    const view = await readStoredView(cfg, chat.projectId, chat.workstreamId);
    expect(view?.entries.map(e => e.message.content)).toEqual(['new']);
    // The clear left the older session stored, which this view does not read: the chat is missing it.
    expect(view?.incomplete).toBe(true);
  });

  it('covers a line the box skipped with a placeholder, no raw, and a capped session, and stores on after it', async () => {
    const a = lines('before');
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    const huge = 50 * 1024 * 1024;
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, Buffer.alloc(0), huge)).toEqual({ ok: true, rawBytes: a.length + huge });
    const skip = db.state.chunks[1];
    expect([skip.byteStart, skip.byteEnd, skip.raw, skip.entryCount]).toEqual([BigInt(a.length), BigInt(a.length + huge), null, 1]);
    expect(db.state.transcripts[0].rawCapped).toBe(true);
    const b = lines('after');
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length + huge }, b)).toEqual({ ok: true, rawBytes: a.length + huge + b.length });
    expect(db.state.chunks[2].raw).toBeNull();
    const view = await readStoredView(cfg, chat.projectId, chat.workstreamId);
    expect(view?.entries.map(e => e.message.content)).toEqual([
      'before', [{ type: 'text', text: '[A message of 50 MB was too large to keep]' }], 'after',
    ]);
  });

  it('stops storing raw bytes past the cap, and keeps the view', async () => {
    cfg.rawCap = 10;
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, lines('a long enough line'));
    expect(db.state.chunks[0].raw).toBeNull();
    expect(db.state.transcripts[0].rawCapped).toBe(true);
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId))?.entries).toHaveLength(1);
  });

  it('reads only the newest chunks a page needs', async () => {
    let at = 0;
    for (const t of ['a', 'b', 'c', 'd']) {
      const data = lines(`${t}1`, `${t}2`);
      await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: at }, data);
      at += data.length;
    }
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId, 3))?.entries.map(e => e.message.content)).toEqual(['c2', 'd1', 'd2']);
  });

  it('never opens a chunk moved onto another offset', async () => {
    const a = lines('one');
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, lines('two'));
    const [first, second] = db.state.chunks;
    second.entries = first.entries;
    await expect(readStoredView(cfg, chat.projectId, chat.workstreamId)).rejects.toThrow(/not encrypted for this chat and offset/);
  });

  it('keeps the newest goal apart from the paged entries, so a goal older than the window still comes back', async () => {
    const goalLine = `${JSON.stringify({ type: 'chat-goal', goal: { objective: 'Run the tests', status: 'active' } })}\n`;
    const first = Buffer.from(goalLine);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, first);
    // 700 entries after it: the stored view's newest 600 start long after the goal line.
    let at = first.length;
    for (let i = 0; i < 7; i++) {
      const data = Buffer.from(Array.from({ length: 100 }, (_, j) => `${JSON.stringify({ type: 'user', uuid: `${i}-${j}`, message: { role: 'user', content: `${i}-${j}` } })}\n`).join(''));
      await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: at }, data);
      at += data.length;
    }
    const view = await readStoredView(cfg, chat.projectId, chat.workstreamId);
    expect(view?.entries).toHaveLength(600);
    expect(view?.entries.some(e => e.type === 'chat-goal')).toBe(false);
    expect(view?.goal).toEqual({ objective: 'Run the tests', status: 'active' });
  });

  it('reads an explicit clear as a null goal, and a later set as the goal again', async () => {
    const line = (goal: unknown) => Buffer.from(`${JSON.stringify({ type: 'chat-goal', goal })}\n`);
    const a = line({ objective: 'Run the tests', status: 'active' });
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    const b = line(null);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, b);
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId))?.goal).toBeNull();
    const c = line({ objective: 'Write the notes', status: 'active' });
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length + b.length }, c);
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId))?.goal).toEqual({ objective: 'Write the notes', status: 'active' });
  });

  it('reads no goal at all when no stored line carried one', async () => {
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, lines('one'));
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId))?.goal).toBeUndefined();
  });

  it('seals the stored goal, so its text is not readable from the row', async () => {
    const goalLine = `${JSON.stringify({ type: 'chat-goal', goal: { objective: 'Ship the secret plan', status: 'active', reason: 'because' } })}\n`;
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, Buffer.from(goalLine));
    const row = db.state.transcripts[0];
    expect(row.latestGoal).toBeInstanceOf(Uint8Array);
    const atRest = Buffer.from(row.latestGoal as Uint8Array);
    expect(atRest.includes(Buffer.from('Ship the secret plan'))).toBe(false, 'the objective is not readable without the key');
    expect((await readStoredView(cfg, chat.projectId, chat.workstreamId))?.goal).toEqual({ objective: 'Ship the secret plan', status: 'active', reason: 'because' });
  });

  it('stores an unsealed goal only where transcripts are unsealed, and a sealing deployment refuses to read it', async () => {
    const plain = { materials: null, rawCap: cfg.rawCap };
    const goalLine = `${JSON.stringify({ type: 'chat-goal', goal: { objective: 'Run the tests', status: 'active' } })}\n`;
    await appendChunk(plain, { ...chat, sessionId: S1, byteStart: 0 }, Buffer.from(goalLine));
    expect((await readStoredView(plain, chat.projectId, chat.workstreamId))?.goal).toEqual({ objective: 'Run the tests', status: 'active' });
    // As for a chunk, unsealed bytes in a deployment that seals do not open: the caller falls back to the box.
    await expect(readStoredView(cfg, chat.projectId, chat.workstreamId)).rejects.toThrow();
  });

  it('refuses unsealed chunks in a deployment that seals', async () => {
    await appendChunk({ materials: null, rawCap: cfg.rawCap }, { ...chat, sessionId: S1, byteStart: 0 }, lines('one'));
    await expect(readStoredView(cfg, chat.projectId, chat.workstreamId)).rejects.toThrow(/unsealed/);
  });

  it('seals and opens through the data-key cache', async () => {
    const cached = { materials: cachingMaterials(keyring(), { maxAgeMs: 60_000, maxMessages: 10, capacity: 10, partition: 't' }), rawCap: cfg.rawCap };
    const a = lines('one');
    await appendChunk(cached, { ...chat, sessionId: S1, byteStart: 0 }, a);
    await appendChunk(cached, { ...chat, sessionId: S1, byteStart: a.length }, lines('two'));
    expect((await readStoredView(cached, chat.projectId, chat.workstreamId))?.entries.map(e => e.message.content)).toEqual(['one', 'two']);
  });

  it('an empty read only makes the session live', async () => {
    expect(await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, Buffer.alloc(0))).toEqual({ ok: true, rawBytes: 0 });
    expect(db.state.chunks).toHaveLength(0);
    expect(await readStoredView(cfg, chat.projectId, chat.workstreamId)).toBeNull();
  });

  it('resetSession stores the session again from 0', async () => {
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, lines('one'));
    await resetSession(chat.projectId, chat.workstreamId, S1);
    expect(db.state.chunks).toHaveLength(0);
    expect((await transcriptHead(chat.projectId, chat.workstreamId))?.rawBytes).toBe(0);
  });
});

describe('pageChunks', () => {
  it('takes newest chunks until the page is full, oldest first', () => {
    const c = (n: number, entryCount: number) => ({ byteStart: BigInt(n), entryCount });
    expect(pageChunks([c(30, 2), c(20, 2), c(10, 2), c(0, 2)], 3)).toEqual([c(20, 2), c(30, 2)]);
    expect(pageChunks([c(10, 0), c(0, 5)], 3)).toEqual([c(0, 5), c(10, 0)]);
    expect(pageChunks([], 3)).toEqual([]);
  });
});

describe('storedRawOf and storedRawChunks', () => {
  const all = async (it: AsyncIterable<Buffer>) => { const out: Buffer[] = []; for await (const b of it) out.push(b); return Buffer.concat(out); };

  it('gives back the session byte for byte, opened and unzipped, chunk by chunk', async () => {
    const a = lines('one', 'two'), b = lines('three');
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, b);
    const raw = await storedRawOf(chat.projectId, chat.workstreamId);
    expect(raw).toEqual({ sessionId: S1, rawBytes: a.length + b.length, complete: true, ranges: [{ byteStart: 0, byteEnd: a.length }, { byteStart: a.length, byteEnd: a.length + b.length }] });
    expect((await all(storedRawChunks(cfg, chat.projectId, chat.workstreamId, raw!))).equals(Buffer.concat([a, b]))).toBe(true);
  });

  it('is not complete past the raw cap or after a skipped line, and a chunk sealed for another chat does not open', async () => {
    const small = { ...cfg, rawCap: 40 };
    const a = lines('one'), b = lines('a much longer second turn');
    await appendChunk(small, { ...chat, sessionId: S1, byteStart: 0 }, a);
    await appendChunk(small, { ...chat, sessionId: S1, byteStart: a.length }, b);
    expect((await storedRawOf(chat.projectId, chat.workstreamId))?.complete).toBe(false);

    db.state.transcripts = []; db.state.chunks = [];
    await appendChunk(cfg, { ...chat, sessionId: S2, byteStart: 0 }, a);
    await appendChunk(cfg, { ...chat, sessionId: S2, byteStart: a.length }, Buffer.alloc(0), 1000);
    expect((await storedRawOf(chat.projectId, chat.workstreamId))?.complete).toBe(false);

    db.state.transcripts = []; db.state.chunks = [];
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    const raw = await storedRawOf(chat.projectId, chat.workstreamId);
    db.state.chunks[0].workstreamId = 'ws2';
    db.state.transcripts[0].workstreamId = 'ws2';
    await expect(all(storedRawChunks(cfg, chat.projectId, 'ws2', raw!))).rejects.toThrow();
  });

  it('is null when nothing is stored', async () => {
    expect(await storedRawOf(chat.projectId, chat.workstreamId)).toBeNull();
  });

  it('storedRawCompleteOf says whether the chunks tile the session', async () => {
    expect(await storedRawCompleteOf(chat.projectId, chat.workstreamId)).toBe(false);
    const a = lines('one', 'two'), b = lines('three');
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: a.length }, b);
    expect(await storedRawCompleteOf(chat.projectId, chat.workstreamId)).toBe(true);
    // A chunk missing leaves a gap the counts show.
    const [first] = db.state.chunks;
    db.state.chunks = [first];
    expect(await storedRawCompleteOf(chat.projectId, chat.workstreamId)).toBe(false);
    // A chunk without its raw bytes is not a whole copy either.
    db.state.chunks = []; db.state.transcripts = [];
    await appendChunk(cfg, { ...chat, sessionId: S1, byteStart: 0 }, a);
    db.state.chunks[0].raw = null;
    expect(await storedRawCompleteOf(chat.projectId, chat.workstreamId)).toBe(false);
  });

  // The equivalence its docstring claims, over sets the store cannot produce
  // itself: a gap, an overlap (a true duplicate cannot exist — byteStart is in
  // the key), a chunk past rawBytes, a chunk without raw, and a capped session.
  it('agrees with storedRawOf on every shape of chunk set', async () => {
    const chunk = (start: number, end: number, raw: Buffer | null = Buffer.from('x')) => ({
      projectId: chat.projectId, workstreamId: chat.workstreamId, sessionId: S1,
      byteStart: BigInt(start), byteEnd: BigInt(end), sealed: false, raw, entries: Buffer.from('[]'), entryCount: 0,
    });
    const seed = (rawBytes: number, chunks: ReturnType<typeof chunk>[], rawCapped = false) => {
      db.state.transcripts = [{ ...chat, sessionId: S1, rawBytes: BigInt(rawBytes), rawCapped, current: true }];
      db.state.chunks = chunks;
    };
    const cases: Array<[number, ReturnType<typeof chunk>[], boolean, boolean?]> = [
      [20, [chunk(0, 8), chunk(8, 20)], true],
      [20, [chunk(0, 8), chunk(12, 20)], false], // a gap
      [20, [chunk(0, 12), chunk(8, 20)], false], // overlapping
      // A gap and an overlap of the same size cancel in a sum of lengths but
      // leave bytes 12-15 out: lengths 8+8+4 = 20, span 0..20, yet incomplete.
      [20, [chunk(0, 8), chunk(4, 12), chunk(16, 20)], false],
      [10, [chunk(0, 10), chunk(10, 15)], false], // ends past rawBytes
      [16, [chunk(0, 8), chunk(8, 16, null)], false], // a chunk without raw
      [16, [chunk(0, 16)], false, true], // capped
    ];
    for (const [rawBytes, chunks, complete, rawCapped] of cases) {
      seed(rawBytes, chunks, rawCapped);
      expect((await storedRawOf(chat.projectId, chat.workstreamId))!.complete).toBe(complete);
      expect(await storedRawCompleteOf(chat.projectId, chat.workstreamId), JSON.stringify(chunks.map(c => [Number(c.byteStart), Number(c.byteEnd), c.raw != null]))).toBe(complete);
    }
  });
});
