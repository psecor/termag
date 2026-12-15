import { describe, expect, it } from 'vitest';
import { toEngineVariables, type LockedExternalTask } from './engine';
import { LOOKBACK_MAX, lookback, lookbackTopic, parseSince } from './lookback';
import { prepareRecord, type RecordInput } from './records';
import { memoryRecordStore } from './recordsTestkit';
import { TaskFailure } from './worker/failure';

const rec = (r: Partial<RecordInput>): RecordInput => ({ userProjectId: 'up1', processId: 'p1', kind: 'alert', keys: [], body: {}, source: 'adapter:test', trust: 'adapter', ...r });

async function seeded() {
  const mem = memoryRecordStore();
  for (const r of [
    rec({ kind: 'alert', keys: ['ghsa:G1'], entities: ['repo:a/b'], body: 1 }),
    rec({ kind: 'deploy', keys: ['ghsa:G1', 'sha:s1'], body: 2 }),
    rec({ kind: 'alert', keys: ['ghsa:G2'], entities: ['repo:a/b'], body: 3 }),
    rec({ processId: 'p2', kind: 'alert', keys: ['ghsa:G1'], body: 4 }), // input through another process of the project
    rec({ userProjectId: 'up2', processId: 'p9', kind: 'alert', keys: ['ghsa:G1'], body: 5 }), // another project's
  ]) {
    const p = prepareRecord(r);
    if (p.ok) await mem.store.insert(p.row);
  }
  return mem;
}

const task = (vars: Record<string, unknown>) => ({
  task: { id: 't1', processInstanceId: 'pi1', processDefinitionKey: 'ap_p1' } as LockedExternalTask,
  variables: {}, answer: null, log: () => {},
  vars: toEngineVariables(vars as never),
});

describe('lookback', () => {
  it("finds the project's records by key or entity, newest first, whichever process they came through, and nothing without either", async () => {
    const mem = await seeded();
    const since = new Date(0);
    expect((await lookback(mem.store, 'up1', { keys: ['ghsa:G1'], since })).map((r) => r.payload)).toEqual([4, 2, 1]);
    expect((await lookback(mem.store, 'up2', { keys: ['ghsa:G1'], since })).map((r) => r.payload)).toEqual([5]);
    expect((await lookback(mem.store, 'up1', { entities: ['repo:a/b'], kinds: ['alert'], since })).map((r) => r.payload)).toEqual([3, 1]);
    expect(await lookback(mem.store, 'up1', { keys: [], since })).toEqual([]);
    expect(await lookback(mem.store, 'up1', { keys: ['not a key'], since })).toEqual([]);
  });

  it('parses since as days and hours, up to 180 days', () => {
    expect(parseSince('P30D')).toBe(30 * 86_400_000);
    expect(parseSince('PT6H')).toBe(6 * 3_600_000);
    expect(parseSince('P1DT2H')).toBe(26 * 3_600_000);
    for (const bad of ['P181D', 'P0D', 'P', '30d', 'P1W', 'PT30M']) expect(parseSince(bad), bad).toBeNull();
  });
});

describe('op.lookback', () => {
  it("sets DMN-ready variables from the instance's key variables, its own record left out", async () => {
    const mem = await seeded();
    const own = mem.records[0].id;
    const t = task({ ghsa: 'G1', termagRecordId: own });
    let vars = t.vars;
    const h = lookbackTopic(() => ({ store: mem.store, engine: { getProcessInstanceVariables: async () => vars }, projectOf: async () => 'up1' }));
    const r = await h.run({ ...t, properties: { keys: 'ghsa', since: 'P30D', out: 'seen' } });
    expect(r).toEqual({ variables: { seenCount: 2, seenKinds: 'alert,deploy', seenNewest: mem.records[3].receivedAt.toISOString() } });
    vars = task({ ghsa: 'G9' }).vars;
    const none = await h.run({ ...task({}), properties: { keys: 'ghsa' } });
    expect(none).toEqual({ variables: { lookbackCount: 0, lookbackKinds: '', lookbackNewest: null } });
  });

  it("counts every match, however many of the newest are the instance's own", async () => {
    const mem = memoryRecordStore();
    const add = async (n: number, keys: string[]) => {
      const p = prepareRecord({ userProjectId: 'up1', kind: 'alert', keys, body: { n }, source: 'adapter:t', trust: 'adapter' });
      if (!p.ok) throw new Error(p.error);
      return (await mem.store.insert(p.row)).record;
    };
    await add(0, ['ghsa:G7']);
    const ownIds = [];
    for (let i = 1; i <= LOOKBACK_MAX; i++) ownIds.push((await add(i, ['ghsa:G7'])).id);
    const t = task({ ghsa: 'G7', termagRecordId: ownIds[0], termagLastRecordId: ownIds[1] });
    const h = lookbackTopic(() => ({ store: mem.store, engine: { getProcessInstanceVariables: async () => t.vars }, projectOf: async () => 'up1' }));
    const r = await h.run({ ...t, properties: { keys: 'ghsa' } }) as { variables: Record<string, unknown> };
    // The oldest record and all of the others but the two the engine set on the instance.
    expect(r.variables.lookbackCount).toBe(LOOKBACK_MAX + 1 - 2);
  });

  it('fails a misconfigured step at once (no retry fixes it)', async () => {
    const mem = await seeded();
    const h = lookbackTopic(() => ({ store: mem.store, engine: { getProcessInstanceVariables: async () => ({}) }, projectOf: async () => 'up1' }));
    for (const properties of [{}, { keys: 'ghsa', since: 'P999D' }, { keys: 'ghsa', kinds: 'Bad Kind' }, { keys: 'ghsa', out: 'termagX' }]) {
      const err = await h.run({ ...task({}), properties: properties as Record<string, string> }).catch((e) => e);
      expect(err, JSON.stringify(properties)).toBeInstanceOf(TaskFailure);
      expect((err as TaskFailure).retryable).toBe(false);
    }
  });
});
