import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { settleSessionMix } from './provenance';
import { prismaProvenanceStore, type ProvenanceDb } from './provenancePrisma';

type Row = { channelId: string; threadTs: string; mixedAt: Date | null; mixedReasons: unknown; memoryVersions: unknown };

/** slack_agent_threads as far as the store touches it, with Prisma's DbNull for a JSON column's SQL NULL. */
function fakeDb() {
  const rows = new Map<string, Row>();
  const k = (w: { channelId: string; threadTs: string }) => `${w.channelId}:${w.threadTs}`;
  const json = (v: unknown) => (v === Prisma.DbNull ? null : v);
  const db: ProvenanceDb = {
    slackAgentThread: {
      async findUnique(args) {
        const r = rows.get(k((args as { where: { channelId_threadTs: Row } }).where.channelId_threadTs));
        return r ? { mixedAt: r.mixedAt, mixedReasons: r.mixedReasons, memoryVersions: r.memoryVersions } : null;
      },
      async upsert(args) {
        const a = args as { where: { channelId_threadTs: Row }; create: Partial<Row>; update: Partial<Row> };
        const key = k(a.where.channelId_threadTs);
        const had = rows.get(key);
        const base: Row = had ?? { channelId: a.where.channelId_threadTs.channelId, threadTs: a.where.channelId_threadTs.threadTs, mixedAt: null, mixedReasons: null, memoryVersions: null };
        const patch = had ? a.update : a.create;
        rows.set(key, { ...base, ...Object.fromEntries(Object.entries(patch).map(([f, v]) => [f, json(v)])) } as Row);
        return {};
      },
      async updateMany(args) {
        const a = args as { where: Row & { memoryVersions?: { equals: unknown } }; data: Partial<Row> };
        const r = rows.get(k(a.where));
        if (!r) return { count: 0 };
        if (a.where.memoryVersions && r.memoryVersions !== null) return { count: 0 };
        rows.set(k(a.where), { ...r, ...Object.fromEntries(Object.entries(a.data).map(([f, v]) => [f, json(v)])) } as Row);
        return { count: 1 };
      },
    },
  };
  return { db, rows };
}

describe('prismaProvenanceStore', () => {
  it('keeps the first mixedAt, merges the reasons, writes the snapshot once, and reset clears all three (Clear)', async () => {
    const { db, rows } = fakeDb();
    const store = prismaProvenanceStore(db);
    const key = 'C1:1700000000.0001';
    expect(await store.get(key)).toBeNull();
    const t1 = new Date('2026-11-06T10:00:00Z');
    await store.markMixed(key, [{ kind: 'messages', authors: ['u-e'] }], t1);
    await store.markMixed(key, [{ kind: 'messages', authors: ['u-f'] }, { kind: 'router-note' }], new Date('2026-11-06T11:00:00Z'));
    expect(await store.get(key)).toMatchObject({ mixedAt: t1, mixedReasons: [{ kind: 'messages', authors: ['u-e', 'u-f'] }, { kind: 'router-note' }] });
    await store.setMemoryVersions(key, [{ path: '.termag/memory/a.md', versionId: 'v1', etag: 'e1' }]);
    await store.setMemoryVersions(key, [{ path: '.termag/memory/a.md', versionId: 'v2' }]);
    expect((await store.get(key))?.memoryVersions).toEqual([{ path: '.termag/memory/a.md', versionId: 'v1', etag: 'e1' }]);
    await store.reset(key);
    expect(rows.get(key)).toMatchObject({ mixedAt: null, mixedReasons: null, memoryVersions: null });
    expect((await settleSessionMix(store, key, [])).mixed).toBe(false);
  });

  it('a first snapshot on a thread with no row yet is written', async () => {
    const { db } = fakeDb();
    const store = prismaProvenanceStore(db);
    await store.setMemoryVersions('C2:1.0', [{ path: '.termag/prompt.md', versionId: null }]);
    expect((await store.get('C2:1.0'))?.memoryVersions).toEqual([{ path: '.termag/prompt.md', versionId: null }]);
  });

  it('fails closed on reasons it can\'t read: still mixed', async () => {
    const { db, rows } = fakeDb();
    rows.set('C3:1.0', { channelId: 'C3', threadTs: '1.0', mixedAt: null, mixedReasons: { junk: true }, memoryVersions: null });
    const store = prismaProvenanceStore(db);
    expect((await settleSessionMix(store, 'C3:1.0', [])).mixed).toBe(true);
  });
});

describe('markMixed\'s seq (review 4497261498)', () => {
  it('moves on every write, a merge to the same reasons included, so a compare-and-set sees it', async () => {
    const { db, rows } = fakeDb();
    const store = prismaProvenanceStore(db);
    await store.markMixed('C4:1.0', [{ kind: 'messages', authors: ['u-e'] }], new Date());
    const first = JSON.stringify(rows.get('C4:1.0')!.mixedReasons);
    await store.markMixed('C4:1.0', [{ kind: 'messages', authors: ['u-e'] }], new Date());
    expect(JSON.stringify(rows.get('C4:1.0')!.mixedReasons)).not.toBe(first);
    expect((await store.get('C4:1.0'))?.mixedReasons).toEqual([{ kind: 'messages', authors: ['u-e'] }]);
  });

  it('still reads an earlier plain-array value', async () => {
    const { db, rows } = fakeDb();
    rows.set('C5:1.0', { channelId: 'C5', threadTs: '1.0', mixedAt: new Date(), mixedReasons: [{ kind: 'router-note' }], memoryVersions: null });
    expect((await prismaProvenanceStore(db).get('C5:1.0'))?.mixedReasons).toEqual([{ kind: 'router-note' }]);
  });
});
