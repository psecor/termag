/**
 * Needs-you (userTasks.ts) against a real Operaton (TERMAG_TEST_OPERATON_URL;
 * `make operaton-up`), with the store in memory: questions listed by the
 * project's candidate groups, an answer racing the deadline completes the
 * question once (the loser becomes a late answer), refusals, delegate and
 * forward, and a late answer that is only a record, checked against the
 * groups its question opened with.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operatonTestConfigured, operatonTestEngine } from './engine/testkit';
import { toEngineVariables } from './engine';
import { lateAnswerSink } from './lateAnswers';
import { normalizeBpmn, type ProcessCaller } from './model';
import { needsYou, type NeedsYouItem } from './userTasks';
import { MemoryNeedsYouStore, QUESTION_BPMN } from './userTasksTestkit';

const person = (userId: string): ProcessCaller => ({ userId, via: 'browser' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!operatonTestConfigured)('Needs-you against Operaton', () => {
  const { engine, tenantId, cleanup } = operatonTestConfigured ? operatonTestEngine('q13') : ({} as ReturnType<typeof operatonTestEngine>);
  const store = new MemoryNeedsYouStore();
  const svc = needsYou({
    store, engine: () => engine, enabled: async () => true, log: () => {},
    lateAnswers: lateAnswerSink({ store }),
  });
  let seq = 0;

  beforeAll(() => {
    for (const id of ['ann', 'ed', 'ed2', 'vic', 'zed']) store.addPerson(id, id.toUpperCase());
    store.addProject(tenantId, 'ann', { ann: 'owner', ed: 'editor', ed2: 'editor', vic: 'viewer' });
  });
  afterAll(async () => { await cleanup?.(); });

  /** Deploys the question process as a project's process would be: normalized, its groups the project's. */
  async function deployQuestion(groups = 'editor'): Promise<{ key: string; definitionId: string }> {
    const id = `q13${++seq}${Math.random().toString(36).slice(2, 6)}`;
    const key = `ap_${id}`;
    const bpmn = QUESTION_BPMN.replace('operaton:candidateGroups="editor"', `operaton:candidateGroups="${groups}"`);
    const { xml } = await normalizeBpmn(bpmn, key, { projectId: tenantId });
    const d = await engine.deploy({ name: key, tenantId, resources: [{ name: `${key}.bpmn`, content: xml }] });
    const definitionId = Object.values(d.deployedProcessDefinitions ?? {})[0]!.id;
    store.addProcess({ id, tenantId, slug: `release-${seq}`, engineKey: key });
    store.versions.set(definitionId, 1);
    return { key, definitionId };
  }

  async function startQuestion(key: string, deadline: string): Promise<string> {
    return (await engine.startProcessInstance({ key, tenantId }, { businessKey: `rc-${++seq}`, variables: toEngineVariables({ deadline }) })).id;
  }

  async function taskOf(instanceId: string) {
    const [t] = await engine.listTasks({ processInstanceId: instanceId });
    return t;
  }

  async function endsOf(instanceId: string): Promise<string[]> {
    return (await engine.listHistoricActivityInstances({ processInstanceId: instanceId })).filter((a) => a.activityType === 'noneEndEvent').map((a) => a.activityId);
  }

  async function waitFor<T>(what: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      const v = await what();
      if (v) return v;
      if (Date.now() > until) throw new Error('timed out waiting');
      await sleep(250);
    }
  }

  it('lists a question for the editors with the page fields, and refuses a non-member, a viewer and an undeclared choice', async () => {
    const { key } = await deployQuestion();
    const pi = await startQuestion(key, 'PT10M');
    const t = await waitFor(() => taskOf(pi));
    const items = ((await svc.list(person('ed'))).body as { items: NeedsYouItem[] }).items.filter((i) => i.instance?.id === pi);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `task:${t.id}`, kind: 'question', title: 'Ship this release?', evidence: 'The release candidate passed its checks. Shipping makes it live for everyone.',
      choices: [{ id: 'ship', label: 'Ship it' }, { id: 'hold', label: 'Hold it' }], tier: '3', defaultAnswer: 'hold', canAnswer: true,
      instance: { id: pi, businessKey: expect.stringMatching(/^rc-/), version: 1 }, project: { id: tenantId, role: 'editor' },
    });
    expect(items[0]!.due).toBeTruthy();
    expect(((await svc.list(person('vic'))).body as { items: unknown[] }).items).toEqual([]);

    expect(await svc.answer(person('zed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
    expect(await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'maybe' })).toMatchObject({ status: 400, body: { code: 'undeclared_choice' } });
    expect(await svc.answer({ userId: 'ed', via: 'box', instanceId: 'i1' }, 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
    expect(await taskOf(pi)).toBeTruthy(); // still open

    // A member removed after the question opened is refused.
    store.projects.get(tenantId)!.members.delete('ed2');
    expect(await svc.answer(person('ed2'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
    store.projects.get(tenantId)!.members.set('ed2', 'editor');

    expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 200, body: { answered: true } });
    expect(await waitFor(async () => ((await endsOf(pi)).length ? endsOf(pi) : null))).toEqual(['end_shipped']);
  }, 60_000);

  it('delegates and forwards in the engine', async () => {
    const { key } = await deployQuestion();
    const pi = await startQuestion(key, 'PT10M');
    const t = await waitFor(() => taskOf(pi));
    expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 200 });
    expect((await engine.getTask(t.id))?.assignee).toBe('ed2');
    // A delegated task still lists (the engine leaves assigned tasks out of a group query unless asked).
    const mine = ((await svc.list(person('ed'))).body as { items: NeedsYouItem[] }).items.find((i) => i.id === `task:${t.id}`);
    expect(mine).toMatchObject({ assignee: { id: 'ed2' }, canAnswer: false });
    expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'delegated' } });
    expect(await svc.forward(person('ed2'), 'task', t.id, { to: 'ann', note: 'Your call' })).toMatchObject({ status: 200 });
    const anns = ((await svc.list(person('ann'))).body as { items: NeedsYouItem[] }).items;
    expect(anns[0]).toMatchObject({ id: `task:${t.id}`, forwardedToYou: true, forwards: [{ by: { id: 'ed2' }, note: 'Your call' }] });
    expect(await svc.answer(person('ed2'), 'task', t.id, { choice: 'hold' })).toMatchObject({ status: 200 });
    expect(await waitFor(async () => ((await endsOf(pi)).length ? endsOf(pi) : null))).toEqual(['end_held']);
  }, 60_000);

  it('an answer racing the deadline completes the question once; the loser is a late answer', async () => {
    const { key } = await deployQuestion();
    const n = 8;
    const instances: string[] = [];
    for (let i = 0; i < n; i++) instances.push(await startQuestion(key, 'PT2S'));
    const tasks = await Promise.all(instances.map((pi) => waitFor(() => taskOf(pi))));
    // Answer each around its deadline (the job executor fires a timer a few seconds after it falls due), 800 ms apart, so some win and some lose.
    await sleep(1_500);
    const answers = await Promise.all(tasks.map(async (t, i) => {
      await sleep(i * 800);
      return svc.answer(person(i % 2 ? 'ed' : 'ed2'), 'task', t!.id, { choice: 'ship' });
    }));
    for (const pi of instances) await waitFor(async () => (await engine.getHistoricProcessInstance(pi))?.endTime);
    let won = 0, lost = 0;
    for (const [i, pi] of instances.entries()) {
      const ends = await endsOf(pi);
      expect(ends).toHaveLength(1); // completed once
      expect([200, 202]).toContain(answers[i]!.status);
      if (answers[i]!.status === 200) { won++; expect(ends).toEqual(['end_shipped']); }
      else { lost++; expect(ends).toEqual(['end_defaulted']); expect(answers[i]!.body).toMatchObject({ late: true }); }
    }
    expect(won + lost).toBe(n);
    console.log(`race: ${won} answered first, ${lost} lost to the deadline`);
    expect(store.records.filter((r) => r.kind === 'late-answer' && instances.some((pi) => r.keys.includes(`instance:${pi}`)))).toHaveLength(lost);
  }, 90_000);

  it('a late answer is only a record on its instance, from someone the question was for when it opened', async () => {
    const { key } = await deployQuestion('owner');
    const pi = await startQuestion(key, 'PT1S');
    const t = await waitFor(() => taskOf(pi));
    expect(await waitFor(async () => ((await endsOf(pi)).length ? endsOf(pi) : null))).toEqual(['end_defaulted']);
    // The owners-only question ended; its groups are in the engine's identity-link history.
    expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403 });
    expect(await svc.answer(person('zed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
    const r = await svc.answer(person('ann'), 'task', t.id, { choice: 'ship', note: 'I was out; ship it now.' });
    expect(r).toMatchObject({ status: 202, body: { answered: false, late: true, ended: 'deleted' } });
    expect(r.body).not.toHaveProperty('followUp');
    const recordId = (r.body as { recordId: string }).recordId;
    expect(store.records.find((x) => x.id === recordId)).toMatchObject({
      kind: 'late-answer', keys: [`instance:${pi}`, 'step:ask_ship', `task:${t.id}`],
      payload: { question: 'Ship this release?', choice: 'ship', note: 'I was out; ship it now.', answeredBy: 'ann', ended: 'deleted' },
    });
    // Nothing went to the engine: the instance stays ended, and nothing else started in the tenant for it.
    expect((await engine.getHistoricProcessInstance(pi))?.endTime).toBeTruthy();
    expect(await engine.listProcessInstances({ processDefinitionKey: key, tenantIdIn: [tenantId] })).toEqual([]);
    expect(await svc.answer(person('ann'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 409, body: { code: 'late_answer_recorded' } });
  }, 60_000);
});
