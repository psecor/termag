import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBpmn } from './checker/check';
import { RECORD_BODY_MAX_BYTES, parseKey, prepareRecord, sweepRecords, writeRecord, type RecordInput } from './records';
import { memoryRecordStore } from './recordsTestkit';
import { startMessageName } from './model';
import { parseWaitMessageName, startMessageNames, startVariables, waitMessageName } from './router';
import { defaultRegistry } from './worker/loop';

const base: RecordInput = { userProjectId: 'up1', processId: 'p1', kind: 'ci-result', keys: ['sha:ab12'], body: { ok: true }, source: 'adapter:github-pr', trust: 'adapter' };

describe('prepareRecord', () => {
  it('drops U+0000 everywhere in the body, keys of objects included', () => {
    const p = prepareRecord({ ...base, body: { 'a\u0000b': ['x\u0000y', { z: 'q\u0000' }] }, summary: 'one\u0000two\nthree' });
    expect(p.ok && p.row.payload).toEqual({ ab: ['xy', { z: 'q' }] });
    expect(p.ok && p.row.summary).toBe('one two three');
  });

  it('refuses a body over 64 KiB', () => {
    expect(prepareRecord({ ...base, body: 'x'.repeat(RECORD_BODY_MAX_BYTES) })).toMatchObject({ ok: false, code: 'record_too_large' });
    expect(prepareRecord({ ...base, body: 'x'.repeat(RECORD_BODY_MAX_BYTES - 10) }).ok).toBe(true);
  });

  it("refuses termag's own kinds and key types, and malformed keys", () => {
    for (const kind of ['manual', 'link', 'process.suspended', 'CI', 'ci result', '']) expect(prepareRecord({ ...base, kind }).ok).toBe(false);
    for (const key of ['termagRecordId:x', 'instance:pi1', 'sha', 'sha:', ' sha:ab', 'SHA:ab', 'sha: ab', 'sha:a\nb', 42]) {
      expect(prepareRecord({ ...base, keys: [key as string] }).ok, String(key)).toBe(false);
    }
    expect(prepareRecord({ ...base, keys: Array.from({ length: 33 }, (_, i) => `k:${i}`) }).ok).toBe(false);
    expect(prepareRecord({ ...base, source: 'box:b1' }).ok).toBe(false);
    expect(prepareRecord({ ...base, trust: 'agent' as never }).ok).toBe(false);
  });

  it('keeps keys with slashes and spaces inside, once each', () => {
    const p = prepareRecord({ ...base, keys: ['pr:example-org/termag#12', 'pr:example-org/termag#12', 'title:a b'] });
    expect(p.ok && p.row.keys).toEqual(['pr:example-org/termag#12', 'title:a b']);
    expect(parseKey('pr:example-org/termag#12')).toEqual({ type: 'pr', value: 'example-org/termag#12' });
  });

  it('dedupes on kind, keys (in any order) and body, unless a key is given', () => {
    const a = prepareRecord({ ...base, keys: ['sha:1', 'pr:2'] });
    const b = prepareRecord({ ...base, keys: ['pr:2', 'sha:1'] });
    const c = prepareRecord({ ...base, keys: ['sha:1', 'pr:2'], body: { ok: false } });
    expect(a.ok && b.ok && a.row.dedupeKey === b.row.dedupeKey).toBe(true);
    expect(a.ok && c.ok && a.row.dedupeKey !== c.row.dedupeKey).toBe(true);
    expect(prepareRecord({ ...base, dedupeKey: 'check-run:99' })).toMatchObject({ ok: true, row: { dedupeKey: 'check-run:99' } });
  });

  it("dedupes a body whatever the order of its objects' fields, but not of its lists", () => {
    const key = (body: unknown) => { const p = prepareRecord({ ...base, body }); return p.ok ? p.row.dedupeKey : p.error; };
    expect(key({ state: 'success', run: { id: 21, attempt: 1 } })).toBe(key({ run: { attempt: 1, id: 21 }, state: 'success' }));
    expect(key({ steps: ['a', 'b'] })).not.toBe(key({ steps: ['b', 'a'] }));
    expect(key({ run: 21 })).not.toBe(key({ run: 22 }));
  });
});

describe('writeRecord', () => {
  it('stores, then routes a new record once; a repeat answers its first deliveries', async () => {
    const mem = memoryRecordStore();
    let routed = 0;
    const router = { route: async (r: { id: string }) => { routed++; const d = { recordId: r.id, messageName: 'ci-result', correlation: {}, result: 'no-match' as const, processInstanceId: null }; await mem.store.addDelivery(d); return [d]; } };
    const first = await writeRecord({ store: mem.store, router }, base);
    const again = await writeRecord({ store: mem.store, router }, base);
    expect(first).toMatchObject({ ok: true, created: true, deliveries: [{ result: 'no-match' }] });
    expect(again).toMatchObject({ ok: true, created: false, deliveries: [{ result: 'no-match' }] });
    expect(routed).toBe(1);
  });

  it('keeps the record, held, when routing fails', async () => {
    const mem = memoryRecordStore();
    const r = await writeRecord({ store: mem.store, router: { route: async () => { throw new Error('engine down'); } }, log: () => {} }, base);
    expect(r).toMatchObject({ ok: true, created: true, deliveries: [{ result: 'no-match', correlation: { error: 'engine down' } }] });
    expect(mem.records).toHaveLength(1);
  });

  it('refuses an invalid record before storing anything', async () => {
    const mem = memoryRecordStore();
    expect(await writeRecord({ store: mem.store, router: { route: async () => [] } }, { ...base, kind: 'manual' })).toMatchObject({ ok: false });
    expect(mem.records).toHaveLength(0);
  });
});

describe('the retention sweep', () => {
  it('deletes records older than 180 days in batches, and their deliveries', async () => {
    let t = new Date('2026-01-01T00:00:00Z');
    const mem = memoryRecordStore(() => t);
    for (let i = 0; i < 5; i++) await mem.store.insert({ ...(prepareRecord({ ...base, body: { i } }) as { row: never }).row });
    await mem.store.addDelivery({ recordId: mem.records[0].id, messageName: 'ci-result', correlation: {}, result: 'no-match', processInstanceId: null });
    t = new Date('2026-06-29T00:00:00Z'); // 179 days on
    await mem.store.insert({ ...(prepareRecord({ ...base, body: { i: 'new' } }) as { row: never }).row });
    expect(await sweepRecords(mem.store, new Date('2026-06-29T00:00:00Z'), { batch: 2 })).toBe(0);
    expect(await sweepRecords(mem.store, new Date('2026-07-01T00:00:00Z'), { batch: 2 })).toBe(5);
    expect(mem.records.map((r) => (r.payload as { i: unknown }).i)).toEqual(['new']);
    expect(mem.deliveries).toEqual([]);
  });
});

describe('message names', () => {
  it('a wait is <kind>/<type>:<value>; anything else is no wait', () => {
    expect(waitMessageName('ci-result', 'sha:ab12')).toBe('ci-result/sha:ab12');
    expect(parseWaitMessageName('ci-result/sha:ab12')).toEqual({ kind: 'ci-result', key: 'sha:ab12' });
    expect(parseWaitMessageName('merge/pr:example-org/termag#3')).toEqual({ kind: 'merge', key: 'pr:example-org/termag#3' });
    for (const n of ['ci-result', 'ci-result/', '/sha:1', 'ci-result/sha', 'CI/sha:1', 'ci-result/termag x:1']) expect(parseWaitMessageName(n), n).toBeNull();
  });

  it("a start sets the record's id and each key type's first value", () => {
    expect(startVariables({ id: 'r1', keys: ['sha:ab12', 'repo:a/b', 'sha:other'] })).toEqual({ sha: 'ab12', repo: 'a/b', termagRecordId: 'r1' });
  });

  it("reads a definition's message start names, and the test definition passes the checker", async () => {
    const xml = readFileSync(join(__dirname, 'testdata/ci-wait.bpmn'), 'utf8');
    expect([...await startMessageNames(xml)]).toEqual([startMessageName('ci-wait', 'build-request')]);
    const r = await checkBpmn(xml, { knownTopics: new Set(defaultRegistry().topics()), processName: 'ci-wait' });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });
});
