/**
 * The engine client against a real Operaton (#2635's image): deploys
 * operaton/testdata's security_patch.bpmn and intake_rules.dmn, starts process
 * instances and reads them back, then walks one through a message, an
 * external task (lock, extend, fail into an incident, retry, complete), a user
 * task and history.
 *
 * Needs TERMAG_TEST_OPERATON_URL (testkit.ts; `make operaton-up` prints it);
 * skipped without it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENGINE_WORKER_ID, type OperatonClient } from './client';
import { operatonTestConfigured, operatonTestEngine } from './testkit';
import type { ActivityInstance, ProcessDefinition } from './types';
import { fromEngineVariables, toEngineVariables } from './variables';

const testdata = join(__dirname, '../../../../../operaton/testdata');

/** The activity ids that hold a token right now. */
const at = (a: ActivityInstance | null): string[] =>
  (a?.childActivityInstances ?? []).flatMap((c) => [c.activityId, ...at(c)]).sort();

describe.skipIf(!operatonTestConfigured)('Operaton engine client (TERMAG_TEST_OPERATON_URL)', () => {
  let engine: OperatonClient;
  let tenantId: string;
  let cleanup: () => Promise<void>;
  // A key of our own, shaped like a process's (`ap_<id>`), so suspending it
  // touches no other suite's definitions.
  const key = `ap_q1_${Date.now().toString(36)}`;
  const bpmn = readFileSync(join(testdata, 'security_patch.bpmn'), 'utf8').replace('id="security_patch"', `id="${key}"`);
  const dmn = readFileSync(join(testdata, 'intake_rules.dmn'), 'utf8');
  let definition: ProcessDefinition;

  beforeAll(async () => {
    ({ engine, tenantId, cleanup } = operatonTestEngine('client'));
  });
  afterAll(async () => { await cleanup?.(); });

  it('answers with its version', async () => {
    expect(await engine.version()).toMatch(/^\d+\.\d+/);
  });

  it('deploys the BPMN and DMN into a tenant, and only what changed the second time', async () => {
    const resources = [{ name: 'security_patch.bpmn', content: bpmn }, { name: 'intake_rules.dmn', content: dmn }];
    const first = await engine.deploy({ name: 'q1-client', tenantId, resources });
    expect(first.tenantId).toBe(tenantId);
    const defs = Object.values(first.deployedProcessDefinitions ?? {});
    expect(defs.map((d) => [d.key, d.version, d.tenantId, d.historyTimeToLive])).toEqual([[key, 1, tenantId, 180]]);
    expect(Object.values(first.deployedDecisionDefinitions ?? {}).map((d) => d.key)).toEqual(['intake_rules']);
    definition = defs[0];

    const again = await engine.deploy({ name: 'q1-client', tenantId, resources });
    expect(again.deployedProcessDefinitions ?? {}).toEqual({});

    expect(await engine.getProcessDefinition({ key, tenantId })).toMatchObject({ id: definition.id, suspended: false });
    expect(await engine.getProcessDefinitionXml({ id: definition.id })).toContain(`id="${key}"`);
    expect((await engine.listProcessDefinitions({ key, tenantIdIn: [tenantId], latestVersion: true })).map((d) => d.id)).toEqual([definition.id]);
    expect(await engine.getProcessDefinition({ key: 'ap_missing', tenantId })).toBeNull();
  });

  it('starts an instance and reads it back: the instance, its variables and where its token is', async () => {
    const started = await engine.startProcessInstance({ key, tenantId }, {
      businessKey: 'GHSA-read',
      variables: toEngineVariables({ existingTaskId: null, patched: null, severity: 'high', kev: false, exposed: false, alert: { ghsa: 'GHSA-read', repo: 'termag' } }),
    });
    expect(started).toMatchObject({ businessKey: 'GHSA-read', ended: false, suspended: false, tenantId, definitionId: definition.id });

    expect(await engine.getProcessInstance(started.id)).toMatchObject({ id: started.id, businessKey: 'GHSA-read', ended: false });
    const vars = await engine.getProcessInstanceVariables(started.id);
    expect(fromEngineVariables(vars ?? {})).toMatchObject({ severity: 'high', patched: null, kev: false, alert: { ghsa: 'GHSA-read', repo: 'termag' } });
    // The DMN's singleResult is a Java-serialized map: opaque, left out of the plain values.
    expect(vars?.intake?.type).toBe('Object');
    expect(fromEngineVariables(vars ?? {})).not.toHaveProperty('intake');
    // Rule R2 (no patched version): the instance waits for the message.
    expect(at(await engine.getActivityInstances(started.id))).toEqual(['wait_patched']);
    expect((await engine.listProcessInstances({ businessKey: 'GHSA-read', tenantIdIn: [tenantId] })).map((p) => p.id)).toEqual([started.id]);
    expect(await engine.getProcessInstance('missing')).toBeNull();
  });

  it('runs one instance through a message, an external task, an incident, a user task and history', async () => {
    const pi = await engine.startProcessInstance({ key, tenantId }, {
      businessKey: 'GHSA-walk',
      variables: toEngineVariables({ existingTaskId: null, patched: null, severity: 'high', kev: false, exposed: false }),
    });

    // Message: refused for a key nothing waits on, delivered for the right one.
    const subs = await engine.listMessageSubscriptions({ processInstanceId: pi.id });
    expect(subs.map((s) => [s.eventName, s.activityId])).toEqual([['patched_version', 'wait_patched']]);
    const miss = await engine.correlateMessage({ messageName: 'patched_version', tenantId, businessKey: 'GHSA-nobody' });
    expect(miss.kind).toBe('no-match');
    const hit = await engine.correlateMessage({
      messageName: 'patched_version', tenantId, businessKey: 'GHSA-walk',
      processVariables: toEngineVariables({ patched: '1.2.3', severity: 'critical' }),
    });
    expect(hit.kind === 'correlated' && hit.results.map((r) => r.execution?.processInstanceId)).toEqual([pi.id]);
    expect(at(await engine.getActivityInstances(pi.id))).toEqual(['upgrader']);

    // External task: locked for termag-orchestrator, with the element's properties.
    const fetch = () => engine.fetchAndLock({
      maxTasks: 5, asyncResponseTimeout: 1000,
      topics: [{ topicName: 'agent.upgrader', lockDuration: 60_000, tenantIdIn: [tenantId], includeExtensionProperties: true, variables: ['severity', 'patched'] }],
    });
    const [task, ...more] = (await fetch()).filter((t) => t.processInstanceId === pi.id);
    expect(more).toEqual([]);
    expect(task).toMatchObject({ topicName: 'agent.upgrader', workerId: ENGINE_WORKER_ID, activityId: 'upgrader', businessKey: 'GHSA-walk', tenantId, retries: null });
    expect(task.extensionProperties).toEqual({ role: 'upgrader@4', outcomes: 'pr_opened,needs_decision,cannot_fix' });
    expect(Object.keys(task.variables).sort()).toEqual(['patched', 'severity']);
    expect((await fetch()).filter((t) => t.processInstanceId === pi.id)).toEqual([]);
    await engine.extendExternalTaskLock(task.id, 120_000);
    expect((await engine.getExternalTask(task.id))?.workerId).toBe(ENGINE_WORKER_ID);

    // Retries run out: an incident, cleared by setting retries again.
    await engine.handleExternalTaskFailure(task.id, { errorMessage: 'turn ended with no outcome', retries: 0, retryTimeout: 0 });
    const [incident] = await engine.listIncidents({ processInstanceId: pi.id });
    expect(incident).toMatchObject({ incidentType: 'failedExternalTask', activityId: 'upgrader', configuration: task.id, incidentMessage: 'turn ended with no outcome', tenantId });
    expect((await engine.listIncidents({ processDefinitionKeyIn: [key], tenantIdIn: [tenantId] })).map((i) => i.id)).toContain(incident.id);
    expect(await engine.getIncident(incident.id)).toMatchObject({ id: incident.id });
    await engine.setExternalTaskRetries(task.id, 1);
    expect(await engine.listIncidents({ processInstanceId: pi.id })).toEqual([]);

    const [again] = (await fetch()).filter((t) => t.processInstanceId === pi.id);
    expect(again.id).toBe(task.id);
    expect(again.retries).toBe(1);
    await engine.completeExternalTask(again.id, { variables: toEngineVariables({ outcome: 'needs_decision' }) });

    // User task: the question, its form, and an answer that loops back to the agent.
    const [question] = await engine.listTasks({ processInstanceId: pi.id });
    expect(question).toMatchObject({ taskDefinitionKey: 'ask_decision', tenantId });
    expect((await engine.listTasks({ candidateGroup: 'owners', tenantIdIn: [tenantId] })).map((t) => t.id)).toContain(question.id);
    expect(fromEngineVariables((await engine.getTaskFormVariables(question.id)) ?? {})).toMatchObject({ answer: 'yes' });
    // A task-local variable is listed by name and tenant (Needs-you's feed watches `termagRouting`), and not in another tenant.
    await engine.setTaskLocalVariable(question.id, 'termagRouting', toEngineVariables({ assignee: 'u1' }).assignee!);
    const local = await engine.listVariableInstances({ variableName: 'termagRouting', tenantIdIn: [tenantId] });
    expect(local.map((v) => v.taskId)).toEqual([question.id]);
    expect(await engine.listVariableInstances({ variableName: 'termagRouting', tenantIdIn: ['other-tenant'] })).toEqual([]);
    await engine.submitTaskForm(question.id, toEngineVariables({ answer: 'no' }));
    expect(await engine.getTask(question.id)).toBeNull();
    expect(at(await engine.getActivityInstances(pi.id))).toEqual(['upgrader']);

    // History: every step so far, in order, and the variable as last set.
    const steps = await engine.listHistoricActivityInstances({ processInstanceId: pi.id });
    const ids = steps.map((s) => s.activityId);
    expect(ids.slice(0, 3)).toEqual(['start', 'join_intake_rules', 'intake_rules']);
    for (const id of ['wait_patched', 'upgrader', 'gw_upgrader', 'ask_decision']) expect(ids).toContain(id);
    expect(steps.filter((s) => s.activityId === 'upgrader').map((s) => s.endTime === null)).toEqual([false, true]);
    const since = await engine.listHistoricActivityInstances({ processInstanceId: pi.id, startedAfter: new Date(Date.parse(steps.at(-1)!.startTime) - 1), order: 'desc' });
    expect(since[0]?.id).toBe(steps.at(-1)!.id);
    const answer = (await engine.listHistoricVariableInstances({ processInstanceId: pi.id })).find((v) => v.name === 'answer');
    expect(answer?.value).toBe('no');
    // Each value it was given, oldest first: the start's under the instance's id, the agent's under its step.
    const updates = await engine.listHistoricVariableUpdates({ processInstanceId: pi.id, tenantIdIn: [tenantId] });
    expect(updates.filter((u) => u.variableName === 'severity').map((u) => [u.value, u.activityInstanceId === pi.id])).toEqual([['high', true], ['critical', false]]);
    const outcome = updates.find((u) => u.variableName === 'outcome');
    expect(outcome?.value).toBe('needs_decision');
    expect(steps.find((s) => s.id === outcome?.activityInstanceId)?.activityId).toBe('upgrader');
    expect(updates.filter((u) => u.variableName === 'answer').map((u) => u.value).at(-1)).toBe('no');
    // Several instances' one variable in a request (the router's start check).
    expect((await engine.listHistoricVariableInstances({ processInstanceIdIn: [pi.id, 'nope'], variableName: 'answer' })).map((v) => [v.processInstanceId, v.name, v.value])).toEqual([[pi.id, 'answer', 'no']]);
    expect((await engine.listHistoricDecisionInstances({ processInstanceId: pi.id })).map((d) => d.decisionDefinitionKey)).toEqual(['intake_rules', 'intake_rules']);
    expect(await engine.getHistoricProcessInstance(pi.id)).toMatchObject({ state: 'ACTIVE', businessKey: 'GHSA-walk' });

    await engine.deleteProcessInstance(pi.id);
    expect(await engine.getProcessInstance(pi.id)).toBeNull();
    expect((await engine.getHistoricProcessInstance(pi.id))?.state).toBe('EXTERNALLY_TERMINATED');
  });

  it('finishes an instance, which then lives only in history', async () => {
    const pi = await engine.startProcessInstance({ key, tenantId }, {
      businessKey: 'GHSA-attach', variables: toEngineVariables({ existingTaskId: 'T-1', patched: '1.0.1', severity: 'low', kev: false, exposed: false }),
    });
    const [task] = (await engine.fetchAndLock({ maxTasks: 5, topics: [{ topicName: 'step.attach-alert', lockDuration: 10_000, tenantIdIn: [tenantId] }] }))
      .filter((t) => t.processInstanceId === pi.id);
    await engine.completeExternalTask(task.id);
    expect(await engine.getProcessInstance(pi.id)).toBeNull();
    expect(await engine.getHistoricProcessInstance(pi.id)).toMatchObject({ state: 'COMPLETED', startActivityId: 'start' });
    const done = await engine.listHistoricProcessInstances({ processDefinitionKey: key, tenantIdIn: [tenantId], businessKey: 'GHSA-attach' });
    expect(done.map((h) => h.id)).toEqual([pi.id]);
    expect((await engine.listHistoricActivityInstances({ processInstanceId: pi.id, order: 'desc' }))[0]?.activityId).toBe('end_attached');
  });

  it('tells a completed external task from a removed one, and keeps a failure\'s details through new retries', async () => {
    const vars = toEngineVariables({ existingTaskId: 'T-1', patched: '1.0.1', severity: 'low', kev: false, exposed: false });
    const lockOf = async (piId: string) => (await engine.fetchAndLock({ maxTasks: 10, topics: [{ topicName: 'step.attach-alert', lockDuration: 10_000, tenantIdIn: [tenantId] }] }))
      .find((t) => t.processInstanceId === piId)!;
    const done = await engine.startProcessInstance({ key, tenantId }, { businessKey: 'log-done', variables: vars });
    const doneTask = await lockOf(done.id);
    await engine.completeExternalTask(doneTask.id);
    expect(await engine.getExternalTask(doneTask.id)).toBeNull();
    expect(await engine.externalTaskCompleted(doneTask.id)).toBe(true);

    const removed = await engine.startProcessInstance({ key, tenantId }, { businessKey: 'log-removed', variables: vars });
    const removedTask = await lockOf(removed.id);
    await engine.handleExternalTaskFailure(removedTask.id, { errorMessage: 'termag:needs_person: which?', errorDetails: '{"attemptId":"att_1"}', retries: 0, retryTimeout: 0 });
    await engine.setExternalTaskRetries(removedTask.id, 2);
    expect(await engine.getExternalTaskErrorDetails(removedTask.id)).toBe('{"attemptId":"att_1"}');
    await engine.deleteProcessInstance(removed.id);
    expect(await engine.getExternalTask(removedTask.id)).toBeNull();
    expect(await engine.externalTaskCompleted(removedTask.id)).toBe(false);
  });

  it('tells a message several instances wait for from one nobody waits for', async () => {
    const vars = toEngineVariables({ existingTaskId: null, patched: null, severity: 'high', kev: false, exposed: false });
    const a = await engine.startProcessInstance({ key, tenantId }, { businessKey: 'GHSA-two-a', variables: vars });
    const b = await engine.startProcessInstance({ key, tenantId }, { businessKey: 'GHSA-two-b', variables: vars });
    // No business key: both waits match.
    const one = await engine.correlateMessage({ messageName: 'patched_version', tenantId });
    expect(one.kind).toBe('ambiguous');
    const all = await engine.correlateMessage({ messageName: 'patched_version', tenantId, all: true, processVariables: toEngineVariables({ patched: '1.0.1', severity: 'critical' }) });
    // An earlier test's instance (GHSA-read) waits on it too, so check these two are among them.
    expect(all.kind === 'correlated' && all.results.map((r) => r.execution?.processInstanceId)).toEqual(expect.arrayContaining([a.id, b.id]));
    for (const pi of [a, b]) await engine.deleteProcessInstance(pi.id);
    // With `all` and nothing waiting, the engine answers an empty list rather than refusing.
    expect((await engine.correlateMessage({ messageName: 'patched_version', tenantId, businessKey: 'GHSA-nobody', all: true })).kind).toBe('no-match');
  });

  it('suspends and resumes a process, which stops its fetches', async () => {
    const pi = await engine.startProcessInstance({ key, tenantId }, {
      businessKey: 'GHSA-suspend', variables: toEngineVariables({ existingTaskId: 'T-2', patched: '1.0.1', severity: 'low', kev: false, exposed: false }),
    });
    const lock = () => engine.fetchAndLock({ maxTasks: 5, topics: [{ topicName: 'step.attach-alert', lockDuration: 10_000, tenantIdIn: [tenantId] }] })
      .then((ts) => ts.filter((t) => t.processInstanceId === pi.id));
    await engine.setProcessDefinitionSuspended(key, tenantId, true);
    expect((await engine.getProcessDefinition({ id: definition.id }))?.suspended).toBe(true);
    expect((await engine.getProcessInstance(pi.id))?.suspended).toBe(true);
    expect(await lock()).toEqual([]);
    await engine.setProcessDefinitionSuspended(key, tenantId, false);
    expect((await engine.getProcessDefinition({ id: definition.id }))?.suspended).toBe(false);
    expect((await lock()).length).toBe(1);
  });

  it('reports the engine refusals as typed errors', async () => {
    const pi = await engine.startProcessInstance({ key, tenantId }, {
      businessKey: 'GHSA-err', variables: toEngineVariables({ existingTaskId: 'T-3', patched: '1.0.1', severity: 'low', kev: false, exposed: false }),
    });
    await expect(engine.completeExternalTask('missing')).rejects.toMatchObject({ name: 'OperatonError', status: 404, op: 'externalTask.complete' });
    // Locked by nobody yet: completing is refused.
    const [open] = await engine.listExternalTasks({ processInstanceId: pi.id });
    await expect(engine.completeExternalTask(open.id)).rejects.toMatchObject({ status: 400, type: 'RestException' });
  });
});

describe('Operaton testkit', () => {
  it('skips the engine suite without TERMAG_TEST_OPERATON_URL', () => {
    expect(operatonTestConfigured).toBe(Boolean(process.env.TERMAG_TEST_OPERATON_URL));
  });

  // .github/workflows/operaton-client.yml sets it, so a lost URL fails the job instead of skipping it.
  it.runIf(process.env.TERMAG_TEST_OPERATON_REQUIRED === '1')('has an engine where one is required', () => {
    expect(operatonTestConfigured).toBe(true);
  });
});
