/**
 * processes.ts against a real Operaton (TERMAG_TEST_OPERATON_URL; `make
 * operaton-up`), with the store and space in memory: a hand-written version
 * deploys only once approved, an instance starts on it and stays on it when
 * version 2 deploys, and suspend/resume reach the definition and its instances.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { operatonTestConfigured, operatonTestEngine } from './engine/testkit';
import { agentProcesses } from './processes';
import { MemoryProcessStore, MemorySpaces } from './processesTestkit';
import { defaultRegistry } from './worker/loop';

const TRIAGE = readFileSync(join(__dirname, 'testdata/triage.bpmn'), 'utf8');

describe.skipIf(!operatonTestConfigured)('agent processes against Operaton', () => {
  const { engine, tenantId, cleanup } = operatonTestConfigured ? operatonTestEngine('q5') : ({} as ReturnType<typeof operatonTestEngine>);
  afterAll(async () => { await cleanup?.(); });

  it('proposes, approves, deploys, starts, suspends and resumes', async () => {
    const store = new MemoryProcessStore();
    const spaces = new MemorySpaces();
    spaces.addSpace('sp_1', 'shop-files', { u_owner: 'owner' });
    store.projects.set('sp_1', { id: tenantId, userId: 'u_owner' });
    store.addMembers(tenantId, { u_owner: 'owner' });
    const svc = agentProcesses({ store, spaces, engine: () => engine, enabled: async () => true, registry: defaultRegistry(), log: () => {} });
    const owner = { userId: 'u_owner', via: 'browser' as const };

    const id = ((await svc.create(owner, { space: 'shop-files', slug: 'triage' })).body as { process: { id: string } }).process.id;
    const key = `ap_${id}`;
    spaces.put('sp_1', '.termag/processes/triage/roles/triager.md', '# Triager');
    spaces.put('sp_1', 'drafts/triage.bpmn', TRIAGE);
    expect((await svc.propose(owner, id, { path: 'drafts/triage.bpmn' })).status).toBe(201);
    expect(await engine.listProcessDefinitions({ key, tenantIdIn: [tenantId] })).toEqual([]); // nothing before approval

    expect((await svc.approve(owner, id, '1', { confirm: true })).body).toMatchObject({ deployed: true });
    const [def1] = await engine.listProcessDefinitions({ key, tenantIdIn: [tenantId] });
    expect(def1).toMatchObject({ key, version: 1, tenantId });
    expect(await engine.getProcessDefinitionXml({ id: def1.id })).toContain('bpmndi:BPMNShape');

    const s1 = (await svc.start(owner, id, { businessKey: 'r1' })).body as { instance: { id: string; version: number } };
    expect(s1.instance.version).toBe(1);
    // op.log has no worker here, so the instance waits at its first step.
    expect((await engine.getActivityInstances(s1.instance.id))?.childActivityInstances.map((a) => a.activityId)).toEqual(['log']);

    spaces.put('sp_1', 'drafts/triage.bpmn', TRIAGE.replace('report received', 'report in'));
    await svc.propose(owner, id, { path: 'drafts/triage.bpmn' });
    await svc.approve(owner, id, '2', { confirm: true });
    const s2 = (await svc.start(owner, id, {})).body as { instance: { id: string; version: number } };
    const listed = (await svc.instances(owner, id)).body as { instances: Array<{ id: string; version: number }> };
    expect(new Map(listed.instances.map((i) => [i.id, i.version]))).toEqual(new Map([[s1.instance.id, 1], [s2.instance.id, 2]]));

    expect((await svc.suspend(owner, id, { reason: 'test' })).status).toBe(200);
    expect((await engine.listProcessDefinitions({ key, tenantIdIn: [tenantId] })).every((d) => d.suspended)).toBe(true);
    expect((await engine.getProcessInstance(s1.instance.id))?.suspended).toBe(true);
    expect((await engine.fetchAndLock({ maxTasks: 5, topics: [{ topicName: 'op.log', lockDuration: 1000, tenantIdIn: [tenantId] }] }))).toEqual([]);

    expect((await svc.resume(owner, id)).status).toBe(200);
    expect((await engine.getProcessInstance(s1.instance.id))?.suspended).toBe(false);
    expect((await engine.listProcessDefinitions({ key, tenantIdIn: [tenantId] })).some((d) => d.suspended)).toBe(false);
  }, 60_000);
});
