/**
 * Agent steps against a real Operaton (`make operaton-up`), with the worker
 * loop fetching agent.* topics and the run path faked in memory
 * (attemptsTestkit.ts): a "run" is a row the test ends, and its agent calls
 * the tools with the attempt id and lease its brief carries.
 *
 *   - two steps sharing a session key run in one session; with no key, each gets its own;
 *   - an ask, then an answer, then a resume in the same session;
 *   - the cap on asks: a fourth is a `failure` incident;
 *   - a leader handover during a long step: the new leader renews the lock and adopts the step, no second run;
 *   - an undeclared outcome is refused; a run that ends with no result is retried;
 *   - an instance that ends (completed, or cancelled under a live turn) has its sessions archived;
 *   - no checkout for the creator: a `failure` incident naming it, and a retry after the fix runs the step.
 *
 * Needs TERMAG_TEST_OPERATON_URL (engine/testkit.ts); skipped without it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OperatonClient } from './engine';
import { operatonTestConfigured, operatonTestEngine } from './engine/testkit';
import { listProcessIncidents } from './incidents';
import { agentSteps, RunPathError, type AgentSteps, type StepEngine, type ToolCaller } from './attempts';
import { noCheckoutMessage } from './backing';
import { fakeRunPath, memoryAttemptStore, toolArgs, type FakeRunPath, type MemoryAttempts } from './attemptsTestkit';
import { answerNeedsPerson } from './worker/failure';
import { createWorker, defaultRegistry, type Worker } from './worker/loop';
import { agentTopicsOf } from './worker';

const suffix = Date.now().toString(36);
const BOX: ToolCaller = { userId: 'user_owner', boxId: 'box_1' };

/** start → each agent step in a row → end_done. */
function bpmn(key: string, steps: { id: string; role: string; key?: string; outcomes?: string; doc?: string }[]): string {
  const ids = ['start', ...steps.map((s) => s.id), 'end_done'];
  const tasks = steps.map((s) => {
    const props = [['termag.outcomes', s.outcomes ?? 'ok'], ...(s.key ? [['termag.sessionKey', s.key]] : [])]
      .map(([n, v]) => `<operaton:property name="${n}" value="${v}"/>`).join('');
    return `<bpmn:serviceTask id="${s.id}" operaton:type="external" operaton:topic="agent.${s.role}">${s.doc ? `<bpmn:documentation>${s.doc}</bpmn:documentation>` : ''}<bpmn:extensionElements><operaton:properties>${props}</operaton:properties></bpmn:extensionElements></bpmn:serviceTask>`;
  }).join('\n');
  const flows = ids.slice(1).map((to, i) => `<bpmn:sequenceFlow id="f${i}" sourceRef="${ids[i]}" targetRef="${to}"/>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn" id="d_${key}" targetNamespace="https://termag.dev/test">
  <bpmn:process id="${key}" isExecutable="true" operaton:historyTimeToLive="1">
    <bpmn:startEvent id="start"/>
    ${tasks}
    <bpmn:endEvent id="end_done"/>
    ${flows}
  </bpmn:process>
</bpmn:definitions>`;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe.skipIf(!operatonTestConfigured)('agent steps (TERMAG_TEST_OPERATON_URL)', { timeout: 60_000 }, () => {
  let engine: OperatonClient;
  let tenantId: string;
  let cleanup: () => Promise<void>;
  const workers: Worker[] = [];
  const quiet = process.env.AP_TEST_LOG ? (l: string) => console.log(l) : () => {};

  /** A process, its memory store and run path, a steps service, and a worker (a "leader") fetching for it. */
  function world(key: string) {
    const mem: MemoryAttempts = memoryAttemptStore();
    const fake: FakeRunPath = fakeRunPath();
    mem.processes.set(`p_${key}`, { id: `p_${key}`, slug: key, spaceId: 'space_1', engineKey: key, tenantId, createdById: BOX.userId, identity: 'owner', suspendedAt: null });
    const service = (): AgentSteps => agentSteps({
      engine: engine as unknown as StepEngine, store: mem.store, runs: fake.runs,
      roleText: async (_p, role) => `You are the ${role}. Do the step.`,
      documentation: async () => null, processName: async () => `files:${key}`, enabled: async () => true,
      log: quiet, retryBackoffMs: () => 0,
    });
    const steps = service();
    fake.onEnd = (runId) => steps.settleRun(runId);
    const leader = (s: AgentSteps = steps) => {
      const w = createWorker({
        engine, registry: defaultRegistry(), tenants: async () => [tenantId], asyncResponseTimeoutMs: 500, log: quiet,
        retryBackoffMs: () => 0, agent: { topics: agentTopicsOf(engine), lockDurationMs: 10_000, start: (t) => s.startStep(t) },
      });
      workers.push(w);
      w.start();
      return w;
    };
    /** The live run of a step, once its attempt started one. */
    const runOf = (activityId: string, nth = 1) => until(`a run for ${activityId}`, async () => {
      const attempts = [...mem.attempts.values()].filter((a) => a.activityId === activityId && a.automationRunId).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
      const a = attempts[nth - 1];
      const run = a?.automationRunId ? fake.all.get(a.automationRunId) : null;
      return run && run.state === 'running' ? { a, run, args: toolArgs(run.brief) } : null;
    });
    return { mem, fake, steps, service, leader, runOf };
  }

  async function deployAndStart(key: string, xml: string): Promise<string> {
    await engine.deploy({ name: key, tenantId, resources: [{ name: `${key}.bpmn`, content: xml }] });
    return (await engine.startProcessInstance({ key, tenantId }, { businessKey: `${key}-1` })).id;
  }
  const completed = (id: string) => until(`instance ${id} to complete`, async () => (await engine.getHistoricProcessInstance(id))?.state === 'COMPLETED');

  beforeAll(() => { ({ engine, tenantId, cleanup } = operatonTestEngine('agent_steps')); });
  // Each test's leaders stop with it: a leader with another test's store would fail that test's steps as unknown.
  afterEach(async () => { await Promise.all(workers.splice(0).map((w) => w.stop({ abort: true }))); });
  afterAll(async () => { await cleanup(); });

  it('runs two steps that share a session key as turns of one session, and a step with no key in a new one', async () => {
    const key = `ap_shared_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'build', role: 'echo', key: 'dev' }, { id: 'test', role: 'echo', key: 'dev' }, { id: 'review', role: 'echo' }]));
    w.leader();

    const one = await w.runOf('build');
    const ws1 = one.run.workstreamId;
    expect(one.run.brief).toContain('This step starts a session of its own.');
    expect(await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' })).toMatchObject({ status: 200 });
    w.fake.end(one.run.id);

    const two = await w.runOf('test');
    expect(two.run.continued).toBe(ws1);
    expect(two.run.workstreamId).toBe(ws1);
    // The link moved: the finished run no longer holds the workstream (AutomationRun.workstreamId is unique).
    expect(one.run.workstreamId).toBeNull();
    expect(two.run.brief).toContain('a session an earlier step of this instance used');
    expect(await w.steps.result(BOX, two.args.attemptId, two.args.lease, { outcome: 'ok' })).toMatchObject({ status: 200 });
    w.fake.end(two.run.id);

    const three = await w.runOf('review');
    expect(three.run.continued).toBeNull();
    expect(three.run.workstreamId).not.toBe(ws1);
    expect(await w.steps.result(BOX, three.args.attemptId, three.args.lease, { outcome: 'ok' })).toMatchObject({ status: 200 });
    w.fake.end(three.run.id);

    await completed(pi);
    const sessions = [...w.mem.sessions.values()];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionKey: 'dev', processInstanceId: pi, workstreamId: ws1, replacements: 0 });
    const attempts = [...w.mem.attempts.values()];
    expect(attempts.filter((a) => a.sessionId === sessions[0].id).map((a) => a.activityId).sort()).toEqual(['build', 'test']);
    expect(attempts.every((a) => a.state === 'completed' && a.outcome === 'ok')).toBe(true);
    // The run ledger link, once each run's workstream has a ledger attempt.
    expect(attempts.every((a) => a.agentAttemptId?.startsWith('ledger_'))).toBe(true);
  });

  it('replaces a keyed session whose box is gone, with a summary of the old one, and records it on the instance', async () => {
    const key = `ap_replace_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'build', role: 'echo', key: 'dev' }, { id: 'test', role: 'echo', key: 'dev' }]));
    w.leader();
    const one = await w.runOf('build');
    const ws1 = one.run.workstreamId!;
    one.run.summary = 'built it on the old box';
    await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' });
    w.fake.end(one.run.id);
    w.fake.workstreams.get(ws1)!.gone = 'box_gone';

    const two = await w.runOf('test');
    expect(two.run.continued).toBeNull();
    expect(two.run.workstreamId).not.toBe(ws1);
    expect(two.run.brief).toContain('the session this one replaces');
    expect(two.run.brief).toContain('built it on the old box');
    await w.steps.result(BOX, two.args.attemptId, two.args.lease, { outcome: 'ok' });
    w.fake.end(two.run.id);
    await completed(pi);

    const s = [...w.mem.sessions.values()][0];
    expect(s).toMatchObject({ replacements: 1, replacedReason: 'box_gone', replacedWorkstreamId: ws1, workstreamId: two.run.workstreamId });
    const vars = (await engine.listHistoricVariableInstances({ processInstanceId: pi })).filter((v) => v.name === 'termagSessions');
    expect(JSON.stringify(vars[0]?.value)).toContain('box_gone');
  });

  it('asks a person, and once answered resumes the step in the same session with the answer in its brief', async () => {
    const key = `ap_ask_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'triage', role: 'echo', outcomes: 'fix,skip' }]));
    w.leader();
    const one = await w.runOf('triage');
    const ws1 = one.run.workstreamId;
    const asked = await w.steps.ask(BOX, one.args.attemptId, one.args.lease, { question: 'Patch or skip?', evidence: 'CVE-1 in lodash', recommendation: 'patch', choices: ['fix', 'skip'] });
    expect(asked).toMatchObject({ status: 200, body: { asks: { used: 1, max: 3 } } });
    w.fake.end(one.run.id);

    const [incident] = await until('the needs_person incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId }, { processInstanceId: pi });
      return list.length ? list : null;
    });
    expect(incident).toMatchObject({ kind: 'needs_person', needsPerson: { question: 'Patch or skip?', evidence: 'CVE-1 in lodash' } });
    expect(incident.needsPerson?.choices).toEqual(['fix', 'skip']);
    const raw = await until('the raw incident', async () => (await engine.listIncidents({ processInstanceId: pi }))[0]);
    await answerNeedsPerson(engine, raw, 'fix', { answeredBy: 'user_owner' });

    const two = await w.runOf('triage', 2);
    expect(two.run.continued).toBe(ws1);
    expect(two.run.workstreamId).toBe(ws1);
    expect(two.run.brief).toContain('the answer to your question');
    expect(two.run.brief).toContain('"answer":"fix"');
    expect(two.run.brief).toContain('1 used so far');
    expect(await w.steps.result(BOX, two.args.attemptId, two.args.lease, { outcome: 'fix', why: 'The answer said to fix it.' })).toMatchObject({ status: 200 });
    w.fake.end(two.run.id);
    await completed(pi);
    const outcome = (await engine.listHistoricVariableInstances({ processInstanceId: pi })).filter((v) => v.name === 'outcome');
    expect(outcome[0]?.value).toBe('fix');
  });

  it('caps a step at three asks: the fourth leaves a failure incident', async () => {
    const key = `ap_cap_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'triage', role: 'echo' }]));
    w.leader();
    for (let n = 1; n <= 3; n++) {
      const r = await w.runOf('triage', n);
      expect(await w.steps.ask(BOX, r.args.attemptId, r.args.lease, { question: `question ${n}?` })).toMatchObject({ status: 200 });
      w.fake.end(r.run.id);
      const raw = await until(`incident ${n}`, async () => (await engine.listIncidents({ processInstanceId: pi }))[0]);
      await answerNeedsPerson(engine, raw, `answer ${n}`);
    }
    const fourth = await w.runOf('triage', 4);
    expect(await w.steps.ask(BOX, fourth.args.attemptId, fourth.args.lease, { question: 'question 4?' })).toMatchObject({ status: 409, body: { code: 'ask_cap' } });
    w.fake.end(fourth.run.id);
    const [incident] = await until('the failure incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId }, { processInstanceId: pi });
      return list.length ? list : null;
    });
    expect(incident.kind).toBe('failure');
    expect(incident.message).toContain('more than 3 times');
  });

  it('survives a leader handover during a long step: the new leader renews the lock and adopts the step, with no second run', async () => {
    const key = `ap_handover_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'long', role: 'echo' }]));
    const first = w.leader();
    const one = await w.runOf('long');
    const task = (await engine.listExternalTasks({ processInstanceId: pi }))[0];
    const lockedUntil = new Date(task.lockExpirationTime!).getTime();

    // Leader 1 stops (its fetch in flight finishes), leader 2 starts: its heartbeat renews the old one's attempt at once.
    await first.stop();
    const next = w.service();
    await new Promise((r) => setTimeout(r, 1100));
    const beat = await next.heartbeat();
    expect(beat.extended).toBe(1);
    const renewed = (await engine.listExternalTasks({ processInstanceId: pi }))[0];
    expect(new Date(renewed.lockExpirationTime!).getTime()).toBeGreaterThan(lockedUntil);

    // Even if the lock had lapsed meanwhile and leader 2's fetch locked the step again, it adopts the live attempt.
    await engine.unlockExternalTask(task.id);
    w.leader(next);
    await until('the step locked again', async () => (await engine.listExternalTasks({ processInstanceId: pi, locked: true })).length > 0);
    await new Promise((r) => setTimeout(r, 500));
    expect(w.fake.all.size).toBe(1);
    expect([...w.mem.attempts.values()]).toHaveLength(1);

    expect(await next.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' })).toMatchObject({ status: 200 });
    w.fake.end(one.run.id);
    await completed(pi);
  });

  it('refuses an undeclared outcome, and retries a step whose run ended with no result', async () => {
    const key = `ap_noresult_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'triage', role: 'echo', outcomes: 'fix,skip' }]));
    w.leader();
    const one = await w.runOf('triage');
    expect(await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' })).toMatchObject({ status: 422, body: { code: 'undeclared_outcome' } });
    w.fake.end(one.run.id, 'done', 'forgot to call result');
    const two = await w.runOf('triage', 2);
    const task = (await engine.listExternalTasks({ processInstanceId: pi }))[0];
    expect(task.retries).toBe(4);
    expect([...w.mem.attempts.values()].find((a) => a.id === one.a.id)?.state).toBe('failed');
    expect(await w.steps.result(BOX, two.args.attemptId, two.args.lease, { outcome: 'skip', why: 'Nothing to do on a retry.' })).toMatchObject({ status: 200 });
    w.fake.end(two.run.id);
    await completed(pi);
  });

  it('archives the sessions of an instance once it completes, and of one cancelled under a live turn', async () => {
    const key = `ap_archive_${suffix}`;
    const w = world(key);
    const xml = bpmn(key, [{ id: 'build', role: 'echo', key: 'dev' }, { id: 'review', role: 'echo' }]);
    const done = await deployAndStart(key, xml);
    w.leader();
    const one = await w.runOf('build');
    await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' });
    w.fake.end(one.run.id);
    const two = await w.runOf('review');
    // Still running: nothing is archived.
    expect(await w.steps.archiveEnded()).toEqual({ instances: 0, workstreams: 0 });
    await w.steps.result(BOX, two.args.attemptId, two.args.lease, { outcome: 'ok' });
    w.fake.end(two.run.id);
    await completed(done);
    expect(await w.steps.archiveEnded()).toEqual({ instances: 1, workstreams: 2 });
    expect(w.fake.workstreams.get(two.run.workstreamId!)!.archived).toBe('its process instance completed');

    // Cancelled while its first step's turn is live: the turn is stopped and its session archived.
    const cancelled = (await engine.startProcessInstance({ key, tenantId }, { businessKey: `${key}-2` })).id;
    const three = await until('the second instance\'s run', async () => [...w.fake.all.values()].find((r) => r.state === 'running' && r.brief.includes(cancelled)));
    await engine.deleteProcessInstance(cancelled);
    expect(await w.steps.archiveEnded()).toEqual({ instances: 1, workstreams: 1 });
    expect(three).toMatchObject({ state: 'failed', interrupted: 'its process instance externally terminated' });
    expect(w.fake.workstreams.get(three.workstreamId!)!.archived).toBeDefined();
  });

  it('raises a failure incident naming the missing checkout, and a retry after the fix runs the step', async () => {
    const key = `ap_nocheckout_${suffix}`;
    const w = world(key);
    const real = w.fake.runs.ensureAutomation.bind(w.fake.runs);
    let checkout = false;
    w.fake.runs.ensureAutomation = async (p) => {
      if (!checkout) throw new RunPathError(noCheckoutMessage('zane', 'shop'), false, true);
      return real(p);
    };
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'triage', role: 'echo' }]));
    w.leader();
    const [incident] = await until('the failure incident', async () => {
      const list = await listProcessIncidents(engine, { engineKey: key, tenantId }, { processInstanceId: pi });
      return list.length ? list : null;
    });
    expect(incident).toMatchObject({ kind: 'failure', message: 'zane has no checkout of shop on a live box' });
    expect(w.fake.all.size).toBe(0);
    // Fixed (the project opened on a box), then retried, as Needs-you's retry does: the step runs.
    checkout = true;
    const task = (await engine.listExternalTasks({ processInstanceId: pi }))[0];
    await engine.setExternalTaskRetries(task.id, 1);
    const one = await w.runOf('triage');
    expect(await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' })).toMatchObject({ status: 200 });
    w.fake.end(one.run.id);
    await completed(pi);
  });

  it('answers 409 lock_lost to a result for a step that is gone under its run', async () => {
    const key = `ap_gone_${suffix}`;
    const w = world(key);
    const pi = await deployAndStart(key, bpmn(key, [{ id: 'triage', role: 'echo' }]));
    w.leader();
    const one = await w.runOf('triage');
    await engine.deleteProcessInstance(pi);
    expect(await w.steps.result(BOX, one.args.attemptId, one.args.lease, { outcome: 'ok' })).toMatchObject({ status: 409, body: { code: 'lock_lost' } });
    expect([...w.mem.attempts.values()][0].state).toBe('lost');
  });
});
