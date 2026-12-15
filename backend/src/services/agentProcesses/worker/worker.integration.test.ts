/**
 * The external-task worker against a real Operaton (`make operaton-up`):
 * deterministic steps complete; a failure retries, then raises a `failure`
 * incident; two loops never run one step twice; an agent.* step is never
 * locked; and a needs-person incident leaves a boundary timer firing, and once
 * answered the step is fetched again with the answer.
 *
 * Needs TERMAG_TEST_OPERATON_URL (engine/testkit.ts); skipped without it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OperatonClient } from '../engine';
import { operatonTestConfigured, operatonTestEngine } from '../engine/testkit';
import { fromEngineVariables } from '../engine/variables';
import { listProcessIncidents } from '../incidents';
import { answerNeedsPerson, NeedsPerson, NEEDS_PERSON_ANSWER_VAR, TaskFailure, type NeedsPersonAnswer } from './failure';
import { createWorker, defaultRegistry, type Worker } from './loop';
import { TopicRegistry, type TopicHandler } from '../topics';

const suffix = Date.now().toString(36);

/** A BPMN process of external tasks in a row; `timer` puts an interrupting boundary timer on the first. */
function bpmn(key: string, steps: { id: string; topic: string; props?: Record<string, string> }[], timer?: string): string {
  const ids = ['start', ...steps.map((s) => s.id), 'end_done'];
  const tasks = steps.map((s) => {
    const props = Object.entries(s.props ?? {}).map(([n, v]) => `<operaton:property name="${n}" value="${v.replace(/"/g, '&quot;')}"/>`).join('');
    return `<bpmn:serviceTask id="${s.id}" operaton:type="external" operaton:topic="${s.topic}">${props ? `<bpmn:extensionElements><operaton:properties>${props}</operaton:properties></bpmn:extensionElements>` : ''}</bpmn:serviceTask>`;
  }).join('\n');
  const flows = ids.slice(1).map((to, i) => `<bpmn:sequenceFlow id="f${i}" sourceRef="${ids[i]}" targetRef="${to}"/>`).join('\n');
  const boundary = timer ? `
    <bpmn:boundaryEvent id="deadline" attachedToRef="${steps[0].id}" cancelActivity="true">
      <bpmn:timerEventDefinition><bpmn:timeDuration>${timer}</bpmn:timeDuration></bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:endEvent id="end_timeout"/>
    <bpmn:sequenceFlow id="f_deadline" sourceRef="deadline" targetRef="end_timeout"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn" id="d_${key}" targetNamespace="https://termag.dev/test">
  <bpmn:process id="${key}" isExecutable="true" operaton:historyTimeToLive="1">
    <bpmn:startEvent id="start"/>
    ${tasks}
    <bpmn:endEvent id="end_done"/>
    ${flows}${boundary}
  </bpmn:process>
</bpmn:definitions>`;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe.skipIf(!operatonTestConfigured)('external-task worker (TERMAG_TEST_OPERATON_URL)', { timeout: 40_000 }, () => {
  let engine: OperatonClient;
  let tenantId: string;
  let cleanup: () => Promise<void>;
  const workers: Worker[] = [];
  const quiet = () => {};

  async function deploy(key: string, xml: string): Promise<void> {
    await engine.deploy({ name: key, tenantId, resources: [{ name: `${key}.bpmn`, content: xml }] });
  }
  async function start(key: string, n = 1): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await engine.startProcessInstance({ key, tenantId }, { businessKey: `${key}-${i}` })).id);
    return ids;
  }
  function run(registry: TopicRegistry, opts: { retryBackoffMs?: () => number } = {}): Worker {
    const w = createWorker({ engine, registry, tenants: async () => [tenantId], asyncResponseTimeoutMs: 1_000, log: quiet, ...opts });
    workers.push(w);
    w.start();
    return w;
  }
  const ended = (id: string) => engine.getHistoricProcessInstance(id).then((h) => (h?.state === 'COMPLETED' ? h : null));
  const path = async (id: string) =>
    (await engine.listHistoricActivityInstances({ processInstanceId: id })).filter((a) => !a.canceled).map((a) => a.activityId);

  beforeAll(() => { ({ engine, tenantId, cleanup } = operatonTestEngine('worker')); });
  afterAll(async () => {
    await Promise.all(workers.map((w) => w.stop()));
    await cleanup?.();
  });

  it('runs op.set-vars, op.log, op.noop and check.always to the end', async () => {
    const key = `ap_q6_ops_${suffix}`;
    await deploy(key, bpmn(key, [
      { id: 'set', topic: 'op.set-vars', props: { vars: '{"status":"ready","n":2,"tags":["a"]}' } },
      { id: 'log', topic: 'op.log', props: { message: 'hello' } },
      { id: 'noop', topic: 'op.noop' },
      { id: 'check', topic: 'check.always' },
    ]));
    const [id] = await start(key);
    const lines: string[] = [];
    const w = createWorker({ engine, registry: defaultRegistry(), tenants: async () => [tenantId], asyncResponseTimeoutMs: 1_000, log: (l) => lines.push(l) });
    workers.push(w);
    w.start();
    await until('the instance to end', () => ended(id));
    await w.stop();
    expect(await path(id)).toEqual(['start', 'set', 'log', 'noop', 'check', 'end_done']);
    const vars = Object.fromEntries((await engine.listHistoricVariableInstances({ processInstanceId: id })).map((v) => [v.name, v]));
    expect(fromEngineVariables(Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, { value: v.value, type: v.type }]))))
      .toEqual({ status: 'ready', n: 2, tags: ['a'], outcome: 'passed' });
    expect(lines.some((l) => l.includes(`${key} ${id} log: hello`))).toBe(true);
  });

  it('retries a failing step, then raises a failure incident the endpoint lists with its kind', async () => {
    const key = `ap_q6_fail_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'flaky', topic: 'op.test-fail' }]));
    const [id] = await start(key);
    let tries = 0;
    const failing: TopicHandler = { topic: 'op.test-fail', retries: 2, async run() { tries++; throw new Error(`boom ${tries}`); } };
    const w = run(new TopicRegistry([failing]), { retryBackoffMs: () => 0 });
    const [incident] = await until('an incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId });
      return list.length ? list : null;
    });
    await w.stop();
    expect(tries).toBe(3);
    expect(incident).toMatchObject({
      kind: 'failure', message: 'boom 3', processInstanceId: id, activityId: 'flaky',
      failure: { message: 'boom 3', retryable: true }, needsPerson: null,
    });
    expect(incident.externalTaskId).toBeTruthy();
  });

  it('raises an incident at once for a failure no retry can fix', async () => {
    const key = `ap_q6_fatal_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'bad', topic: 'op.set-vars', props: { vars: 'not json' } }]));
    const [id] = await start(key);
    const w = run(defaultRegistry());
    const incidents = await until('an incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId });
      return list.length ? list : null;
    });
    await w.stop();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ kind: 'failure', processInstanceId: id, failure: { retryable: false, message: 'op.set-vars: `vars` is not JSON' } });
  });

  it('never runs one step twice when two loops fetch at once', async () => {
    const key = `ap_q6_race_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'one', topic: 'op.test-count' }, { id: 'two', topic: 'op.test-count' }]));
    const ids = await start(key, 12);
    const seen: string[] = [];
    const counting = (): TopicHandler => ({
      topic: 'op.test-count',
      async run({ task }) { seen.push(task.id); await new Promise((r) => setTimeout(r, 20)); return {}; },
    });
    const a = run(new TopicRegistry([counting()]));
    const b = run(new TopicRegistry([counting()]));
    for (const id of ids) await until(`instance ${id} to end`, () => ended(id));
    await Promise.all([a.stop(), b.stop()]);
    expect(seen).toHaveLength(24);
    expect(new Set(seen).size).toBe(24);
  });

  it('never locks an agent.* step', async () => {
    const key = `ap_q6_agent_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'echo', topic: 'agent.echo' }]));
    const [id] = await start(key);
    const w = createWorker({ engine, registry: defaultRegistry(), tenants: async () => [tenantId], asyncResponseTimeoutMs: 500, log: quiet });
    expect(await w.tick(new AbortController().signal)).toBe(0);
    const [task] = await engine.listExternalTasks({ processInstanceId: id });
    expect(task).toMatchObject({ topicName: 'agent.echo', workerId: null, lockExpirationTime: null });
  });

  it('keeps a boundary timer firing while a needs-person incident is open', async () => {
    const key = `ap_q6_ask_timer_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'ask', topic: 'op.test-ask' }], 'PT3S'));
    const [id] = await start(key);
    const asking: TopicHandler = {
      topic: 'op.test-ask',
      async run() { throw new NeedsPerson({ question: 'Ship it?', evidence: 'CI is green on ab12', recommendation: 'Yes, ship it' }); },
    };
    const w = run(new TopicRegistry([asking]));
    const [incident] = await until('the needs-person incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId });
      return list.length ? list : null;
    });
    await w.stop();
    expect(incident).toMatchObject({
      kind: 'needs_person', message: 'Ship it?', activityId: 'ask', processInstanceId: id, failure: null,
      needsPerson: { question: 'Ship it?', evidence: 'CI is green on ab12', recommendation: 'Yes, ship it' },
    });
    // The deadline fires through the open incident: the step is cancelled, the instance ends at end_timeout.
    await until('the deadline to end the instance', () => ended(id), 30_000);
    expect(await path(id)).toEqual(['start', 'deadline', 'end_timeout']);
    expect(await listProcessIncidents(engine, { engineKey: key, tenantId })).toEqual([]);
    // The step's task is gone with it: its details read as none, not as an engine failure.
    expect(await engine.getExternalTaskErrorDetails(incident.externalTaskId!)).toBeNull();
  });

  it('fetches the step again with the answer once a person answers', async () => {
    const key = `ap_q6_ask_answer_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'ask', topic: 'op.test-ask' }], 'PT1H'));
    const [id] = await start(key);
    const answers: (NeedsPersonAnswer | null)[] = [];
    const asking: TopicHandler = {
      topic: 'op.test-ask',
      async run({ answer, variables }) {
        answers.push(answer);
        expect(variables).not.toHaveProperty(NEEDS_PERSON_ANSWER_VAR);
        if (!answer) throw new NeedsPerson({ question: 'Which branch?', evidence: 'two candidates', recommendation: 'main' });
        if (answer.answer !== 'main') throw new TaskFailure('unexpected answer', false);
        return { variables: { branch: answer.answer } };
      },
    };
    const w = run(new TopicRegistry([asking]));
    const incident = await until('the needs-person incident', async () => (await engine.listIncidents({ processInstanceId: id }))[0]);
    // The incident is on the step's own execution, and answering it sets a variable there, not on the instance.
    const answered = await answerNeedsPerson(engine, incident, 'main', { answeredBy: 'user_1' });
    expect(answered).toMatchObject({ answer: 'main', question: 'Which branch?', incidentId: incident.id, answeredBy: 'user_1' });
    expect(fromEngineVariables((await engine.getProcessInstanceVariables(id)) ?? {})).not.toHaveProperty(NEEDS_PERSON_ANSWER_VAR);
    await until('the instance to end', () => ended(id));
    await w.stop();
    expect(answers).toHaveLength(2);
    expect(answers[0]).toBeNull();
    expect(answers[1]).toMatchObject({ answer: 'main', question: 'Which branch?', incidentId: incident.id, answeredBy: 'user_1' });
    expect(await path(id)).toEqual(['start', 'ask', 'end_done']);
    // The answer was the step's alone: gone with it, never a process variable.
    const vars = (await engine.listHistoricVariableInstances({ processInstanceId: id })).map((v) => [v.name, v.activityInstanceId === id]);
    expect(vars).toContainEqual(['branch', true]);
    expect(vars.find(([n]) => n === NEEDS_PERSON_ANSWER_VAR)?.[1]).toBe(false);
  });

  it('does not hand one step\'s answer to the next step that asks', async () => {
    const key = `ap_q6_ask_twice_${suffix}`;
    await deploy(key, bpmn(key, [{ id: 'first', topic: 'op.test-ask' }, { id: 'second', topic: 'op.test-ask' }], 'PT1H'));
    const [id] = await start(key);
    const seen: { activity: string; answer: NeedsPersonAnswer | null }[] = [];
    const asking: TopicHandler = {
      topic: 'op.test-ask',
      async run({ task, answer }) {
        seen.push({ activity: task.activityId, answer });
        if (!answer) throw new NeedsPerson({ question: `Ok to continue at ${task.activityId}?`, evidence: '', recommendation: '' });
        return {};
      },
    };
    const w = run(new TopicRegistry([asking]));
    const first = await until('the first incident', async () => (await engine.listIncidents({ processInstanceId: id }))[0]);
    await answerNeedsPerson(engine, first, 'yes');
    // The second step asks for itself: it doesn't read the first answer.
    const second = await until('the second incident', async () => (await engine.listIncidents({ processInstanceId: id })).find((i) => i.activityId === 'second'));
    await answerNeedsPerson(engine, second, 'yes');
    await until('the instance to end', () => ended(id));
    await w.stop();
    expect(seen.map((s) => [s.activity, s.answer?.incidentId ?? null])).toEqual([
      ['first', null], ['first', first.id], ['second', null], ['second', second.id],
    ]);
  });

  it('refuses to answer an incident that is not a needs-person', async () => {
    const key = `ap_q6_fail_${suffix}`;
    const [incident] = await engine.listIncidents({ processDefinitionKeyIn: [key], tenantIdIn: [tenantId] });
    await expect(answerNeedsPerson(engine, incident, 'x')).rejects.toThrow(/kind failure, not needs_person/);
  });
});
