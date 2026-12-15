// The process and instance pages' reads over HTTP (routes/agentProcesses.ts mountPages,
// services/agentProcesses/pages.ts): who reaches them is the process's project membership.
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { agentProcessesRouter } from './agentProcesses';
import { ACTIVITY_PAGES, agentProcessPages, LIST_MAX, UPDATES_MAX, VALUE_MAX_CHARS, VARIABLES_MAX } from '../services/agentProcesses/pages';
import { agentProcesses } from '../services/agentProcesses/processes';
import { fakeEngine, fakeHistory, MemoryPageStore, MemoryProcessStore, MemorySpaces } from '../services/agentProcesses/processesTestkit';
import { defaultRegistry } from '../services/agentProcesses/worker/loop';
import type { VersionRow } from '../services/agentProcesses/processes';
import { sha256 } from '../services/agentProcesses/model';

const REVIEW = readFileSync(join(__dirname, '../services/agentProcesses/testdata/review.bpmn'), 'utf8');
const T0 = '2026-12-09T10:00:00.000+0000';
const T1 = '2026-12-09T10:00:01.000+0000';

let server: Server | null = null;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });

function version(n: number, state: string, definitionId: string | null): VersionRow {
  return {
    id: `v${n}`, processId: 'proc_1', version: n, source: 'hand-written', requestedById: 'owner_1', summary: `v${n}`,
    bpmnSha: sha256(REVIEW), bpmnSpaceVersionId: 'sv', checker: { ok: true, violations: [], notes: [] }, state,
    approvedById: 'owner_1', approvedAt: new Date(T0), engineDeploymentId: definitionId ? 'dep' : null,
    engineDefinitionId: definitionId, engineVersion: definitionId ? n : null, createdAt: new Date(T0),
  };
}

async function serve(opts: { setup?: (pages: MemoryPageStore) => void; enabled?: boolean; user?: string; bulk?: boolean; deleted?: number; tampered?: boolean; reads?: string[]; onVariables?: (q: { firstResult?: number }) => void; awaiting?: boolean; stale?: boolean } = {}) {
  const store = new MemoryProcessStore();
  const spaces = new MemorySpaces();
  const read = spaces.read.bind(spaces);
  spaces.read = async (spaceId: string, path: string) => { opts.reads?.push(path); return read(spaceId, path); };
  const pages = new MemoryPageStore();
  const eng = fakeEngine();
  const hist = fakeHistory();
  // The files space mirrors the project, except `space_only`, who has a space role and no project row: the pages go by the project.
  spaces.addSpace('space_1', 'shop-files', { owner_1: 'owner', editor_1: 'editor', viewer_1: 'viewer', space_only: 'editor', editor_ro: 'viewer' });
  for (const [u, r] of [['owner_1', 'owner'], ['editor_1', 'editor'], ['viewer_1', 'viewer'], ['editor_ro', 'editor'], ['no_space', 'editor']] as const) pages.roles.set(`up_1/${u}`, r);
  pages.spaceIds.set('shop-files', 'space_1');
  store.projects.set('space_1', { id: 'up_1', userId: 'owner_1' });
  store.processes.set('proc_1', {
    id: 'proc_1', userProjectId: 'up_1', spaceId: 'space_1', slug: 'review', engineKey: 'ap_proc_1', tenantId: 'up_1',
    deployedVersionId: 'v2', suspendedAt: null, createdById: 'owner_1', createdAt: new Date(T0),
  });
  store.processes.set('proc_2', { ...store.processes.get('proc_1')!, id: 'proc_2', slug: 'other', engineKey: 'ap_proc_2', deployedVersionId: null });
  store.rows.push(version(1, 'superseded', 'ap_proc_1:1:a'), version(2, 'deployed', 'ap_proc_1:2:b'));
  // Version 3, proposed by hand by editor_1 and waiting for them to confirm it.
  if (opts.stale) {
    // Version 2 waits for approval while version 3, proposed after it, is deployed.
    store.rows.splice(1, 1, { ...version(2, 'awaiting-approval', null), requestedById: 'editor_1', approvedById: null, approvedAt: null });
    store.rows.push(version(3, 'deployed', 'ap_proc_1:3:c'));
    store.processes.get('proc_1')!.deployedVersionId = 'v3';
  }
  if (opts.awaiting) store.rows.push({ ...version(3, 'awaiting-approval', null), requestedById: 'editor_1', approvedById: null, approvedAt: null });
  // A writer to the space can replace a version's file; the engine still runs what was approved.
  spaces.put('space_1', '.termag/processes/review/versions/2/process.bpmn', opts.tampered ? REVIEW.replace('Ship it?', 'Changed after approval') : REVIEW);
  hist.xml.set('ap_proc_1:2:b', REVIEW);
  hist.instances.push(
    { id: 'pi_1', businessKey: 'first', processDefinitionId: 'ap_proc_1:1:a', processDefinitionKey: 'ap_proc_1', processDefinitionVersion: 1, startTime: T0, endTime: T0, durationInMillis: 5, startActivityId: 'start', deleteReason: null, tenantId: 'up_1', state: 'COMPLETED' },
    { id: 'pi_2', businessKey: 'second', processDefinitionId: 'ap_proc_1:2:b', processDefinitionKey: 'ap_proc_1', processDefinitionVersion: 2, startTime: T0, endTime: null, durationInMillis: null, startActivityId: 'start', deleteReason: null, tenantId: 'up_1', state: 'ACTIVE' },
    { id: 'pi_other', businessKey: null, processDefinitionId: 'ap_proc_2:1:c', processDefinitionKey: 'ap_proc_2', processDefinitionVersion: 1, startTime: T0, endTime: null, durationInMillis: null, startActivityId: 'start', deleteReason: null, tenantId: 'up_1', state: 'ACTIVE' },
  );
  const step = (id: string, activityId: string, activityType: string, endTime: string | null, canceled = false) => ({
    id, parentActivityInstanceId: null, activityId, activityName: null, activityType, processInstanceId: 'pi_2', processDefinitionId: 'ap_proc_1:2:b',
    executionId: 'e', taskId: null, assignee: null, startTime: T0, endTime, durationInMillis: null, canceled, completeScope: false, tenantId: 'up_1',
  });
  hist.steps.push(step('s1', 'start', 'startEvent', T0), step('s2', 'ask', 'userTask', T0, true), step('s3', 'ask_deadline', 'boundaryTimer', T0), step('s4', 'wait', 'intermediateTimer', null));
  // What each step set: the start's value comes with the process instance's id, a step's with its own.
  hist.updates.push(
    { id: 'd1', type: 'variableUpdate', variableName: 'answer', variableInstanceId: 'var1', variableType: 'String', value: 'draft', processInstanceId: 'pi_2', activityInstanceId: 'pi_2', time: T0, revision: 0, tenantId: 'up_1' },
    { id: 'd2', type: 'variableUpdate', variableName: 'answer', variableInstanceId: 'var1', variableType: 'String', value: 'ship', processInstanceId: 'pi_2', activityInstanceId: 's2', time: T1, revision: 1, tenantId: 'up_1' },
    { id: 'd3', type: 'variableUpdate', variableName: 'big', variableInstanceId: 'var2', variableType: 'String', value: 'x'.repeat(VALUE_MAX_CHARS + 10), processInstanceId: 'pi_2', activityInstanceId: 's2', time: T1, revision: 0, tenantId: 'up_1' },
  );
  hist.variables.push(
    { id: 'var1', name: 'answer', type: 'String', value: 'ship', valueInfo: {}, processInstanceId: 'pi_2', activityInstanceId: null, createTime: T0, state: 'CREATED', tenantId: 'up_1' },
    { id: 'var2', name: 'big', type: 'String', value: 'x'.repeat(VALUE_MAX_CHARS + 10), valueInfo: {}, processInstanceId: 'pi_2', activityInstanceId: null, createTime: T0, state: 'CREATED', tenantId: 'up_1' },
    // The same name in another scope (a loop's variable): its own row.
    { id: 'var3', name: 'big', type: 'String', value: 'small', valueInfo: {}, processInstanceId: 'pi_2', activityInstanceId: 'a1', createTime: T0, state: 'CREATED', tenantId: 'up_1' },
  );
  pages.records.push({
    processId: 'proc_1', processInstanceId: 'pi_2', id: 'rec_1', kind: 'manual', direction: 'in', producer: 'person:owner_1', trust: 'person', keys: ['second'],
    summary: 'Started by hand', payload: { businessKey: 'second' }, receivedAt: new Date(T0), delivery: { messageName: '(manual start)', result: 'started', at: new Date(T0) },
  });
  pages.attempts.push({
    processId: 'proc_1', processInstanceId: 'pi_2', id: 'att_1', activityId: 'log', topic: 'op.log', role: 'log', roleVersion: 1, model: '-', effort: '-',
    state: 'completed', outcome: 'ok', why: null, retriesLeft: null, sessionKey: null, automationRunId: null, startedAt: new Date(T0), finishedAt: new Date(T0), session: null,
  });
  opts.setup?.(pages);

  if (opts.bulk) {
    // A long-running instance: more steps than are read, then the one it is at; and more variables, records and attempts than are shown.
    const fill = Array.from({ length: ACTIVITY_PAGES * 500 }, (_, n) => step(`f${n}`, 'ask', 'userTask', T0));
    hist.steps.splice(0, hist.steps.length, ...fill, step('live', 'wait', 'intermediateTimer', null));
    for (let n = 0; n < VARIABLES_MAX + 5; n++) hist.variables.push({ ...hist.variables[0], id: `bulk_${n}`, name: `v${n}` });
    // Variables the engine reports as deleted come first and use up none of the cap.
    for (let n = 0; n < 30; n++) hist.variables.unshift({ ...hist.variables[1], id: `del_${n}`, name: `a_deleted_${n}`, state: 'DELETED' });
    for (let n = 0; n < UPDATES_MAX + 5; n++) hist.updates.push({ ...hist.updates[0], id: `bulk_d${n}` });
    for (let n = 0; n < LIST_MAX + 5; n++) {
      pages.records.push({ ...pages.records[0], id: `rec_b${n}` });
      pages.attempts.push({ ...pages.attempts[0], id: `att_b${n}` });
    }
  }

  // Deleted variables that fill every page that is read: live ones may be left unread.
  for (let n = 0; n < (opts.deleted ?? 0); n++) hist.variables.unshift({ ...hist.variables[1], id: `gone_${n}`, name: `a_gone_${n}`, state: 'DELETED' });

  const enabled = async () => opts.enabled ?? true;
  const engine = () => ({
    ...eng.engine, ...hist.engine,
    listHistoricVariableInstances: (q?: Parameters<typeof hist.engine.listHistoricVariableInstances>[0]) => { opts.onVariables?.(q ?? {}); return hist.engine.listHistoricVariableInstances(q); },
  });
  const service = agentProcesses({ store, spaces, engine, enabled, registry: defaultRegistry(), log: () => {} });
  const pageService = agentProcessPages({ store, pages, spaces, engine, enabled });
  const app = express();
  app.use(express.json({ limit: '3mb' }));
  const userId = opts.user ?? 'viewer_1';
  app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { id: userId }; next(); });
  app.use('/api/agent-processes', agentProcessesRouter(service, undefined, undefined, pageService));
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
}

describe('GET /:ref/overview', () => {
  it('shows a viewer the process, its versions newest first and its instances, and says they may not act', async () => {
    const call = await serve({ user: 'viewer_1' });
    const r = await call('GET', '/api/agent-processes/proc_1/overview');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ process: { id: 'proc_1', slug: 'review', space: 'shop-files', deployedVersion: 2 }, bpmn: REVIEW, role: 'viewer', canAct: false });
    expect(r.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(r.body.versions[0]).toMatchObject({ state: 'deployed', path: '.termag/processes/review/versions/2/process.bpmn' });
    expect(r.body.instances).toEqual([
      { id: 'pi_2', businessKey: 'second', version: 2, state: 'ACTIVE', startedAt: T0, endedAt: null },
      { id: 'pi_1', businessKey: 'first', version: 1, state: 'COMPLETED', startedAt: T0, endedAt: T0 },
    ]);
  });

  it('lets an editor and an owner act', async () => {
    for (const user of ['editor_1', 'owner_1']) {
      const r = await (await serve({ user }))('GET', '/api/agent-processes/shop-files:review/overview');
      expect(r.body).toMatchObject({ canAct: true });
      await new Promise<void>((done) => server!.close(() => done())); server = null;
    }
  });

  it("offers Start to a project editor whose role on the files space is read-only, as the start route lets them (T9-6)", async () => {
    // Start goes through the shared route, which goes by the project role once the space lets them read.
    const r = await (await serve({ user: 'editor_ro' }))('GET', '/api/agent-processes/shop-files:review/overview');
    expect(r.body).toMatchObject({ role: 'editor', canAct: true });
  });

  it('is 404 for a project member with no read role on the files space, by id, by slug and for an instance', async () => {
    // A personal project's files space is unmanaged: its owners can take a member off it, and that member keeps
    // the project row. The space role is the gate on the process's files, as processes.ts's load has it.
    const call = await serve({ user: 'no_space' });
    for (const path of ['/api/agent-processes/proc_1/overview', '/api/agent-processes/shop-files:review/overview', '/api/agent-processes/proc_1/instances/pi_2/view']) {
      expect(await call('GET', path)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    }
  });

  it('is 404 for anyone outside the project, even with a role in its files space', async () => {
    for (const user of ['stranger', 'space_only']) {
      const call = await serve({ user });
      expect(await call('GET', '/api/agent-processes/proc_1/overview')).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(await call('GET', '/api/agent-processes/proc_1/instances/pi_2/view')).toMatchObject({ status: 404, body: { code: 'not_found' } });
      await new Promise<void>((done) => server!.close(() => done())); server = null;
    }
  });

  it('shows a proposal older than the deployed version as superseded, with nothing to approve', async () => {
    // Version 3 is deployed; version 2 was proposed before it and never approved.
    const call = await serve({ user: 'editor_1', stale: true });
    const r = await call('GET', '/api/agent-processes/proc_1/overview');
    expect(r.body.versions.map((v: { version: number; state: string; approval: unknown }) => [v.version, v.state, v.approval]))
      .toEqual([[3, 'deployed', null], [2, 'superseded', null], [1, 'superseded', null]]);
  });

  it('says who may approve a version that is awaiting approval, and why not', async () => {
    const approvalOf = async (user: string) => {
      const r = await (await serve({ user, awaiting: true }))('GET', '/api/agent-processes/proc_1/overview');
      await new Promise<void>((done) => server!.close(() => done())); server = null;
      return r.body.versions.map((v: { version: number; approval: unknown }) => [v.version, v.approval]);
    };
    // The person who proposed it confirms it; the deployed and older versions have nothing to approve.
    expect(await approvalOf('editor_1')).toEqual([[3, { allowed: true, reason: null }], [2, null], [1, null]]);
    expect((await approvalOf('owner_1'))[0]).toEqual([3, { allowed: false, reason: expect.stringContaining('Only the person who proposed version 3') }]);
    expect((await approvalOf('viewer_1'))[0]).toEqual([3, { allowed: false, reason: expect.stringContaining('needs an editor or owner') }]);
    // A project editor who only reads the files space: the approve route checks the space role.
    expect((await approvalOf('editor_ro'))[0]).toEqual([3, { allowed: false, reason: expect.stringContaining('needs an editor or owner') }]);
  });

  it('is 404 agent_processes_disabled with the flag off', async () => {
    const call = await serve({ enabled: false, user: 'owner_1' });
    expect((await call('GET', '/api/agent-processes/proc_1/overview')).body).toMatchObject({ code: 'agent_processes_disabled' });
    expect((await call('POST', '/api/agent-processes/layout', { xml: REVIEW })).body).toMatchObject({ code: 'agent_processes_disabled' });
  });
});

describe('GET /:ref/instances/:pid/view', () => {
  it("gives a viewer the version's diagram, the steps, variables, records and attempts", async () => {
    const call = await serve({ user: 'viewer_1' });
    const r = await call('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(r.status).toBe(200);
    expect(r.body.instance).toMatchObject({ id: 'pi_2', version: 2, state: 'ACTIVE' });
    expect(r.body.bpmn).toBe(REVIEW);
    expect(r.body.steps.map((s: { activityId: string; canceled: boolean; endedAt: string | null }) => [s.activityId, s.canceled, s.endedAt === null]))
      .toEqual([['start', false, false], ['ask', true, false], ['ask_deadline', false, false], ['wait', false, true]]);
    expect(r.body.variables[0]).toEqual({ id: 'var1', name: 'answer', type: 'String', value: 'ship', truncated: false });
    expect(r.body.variables.map((v: { id: string }) => v.id)).toEqual(['var1', 'var2', 'var3']);
    expect(r.body.variables[1]).toMatchObject({ name: 'big', truncated: true });
    expect(r.body.variables[1].value).toHaveLength(VALUE_MAX_CHARS);
    expect(r.body.records).toEqual([expect.objectContaining({ id: 'rec_1', kind: 'manual', payload: { value: '{"businessKey":"second"}', truncated: false }, delivery: expect.objectContaining({ result: 'started' }) })]);
    expect(r.body.attempts).toEqual([expect.objectContaining({ id: 'att_1', activityId: 'log', state: 'completed', outcome: 'ok' })]);
    expect(r.body).toMatchObject({ role: 'viewer', canAct: false });
  });

  it("gives each attempt its reason, and links its session only for someone who could open it, archived or not", async () => {
    const checks: string[] = [];
    const setup = (pages: MemoryPageStore) => {
      pages.attempts.push(
        { ...pages.attempts[0], id: 'att_r', activityId: 'review', role: 'reviewer', outcome: 'approve', why: 'Tests pass and the diff is small.', session: { projectId: 'proj_9', workstream: 'ap-review-1', archived: true } },
        { ...pages.attempts[0], id: 'att_r2', activityId: 'review', role: 'reviewer', outcome: 'reject', why: '<b>no</b> [link](https://x)', session: { projectId: 'proj_9', workstream: 'ap-review-1', archived: true } },
      );
      // The checkout's owner (the process's creator) can open it in the chat; a project viewer can't.
      pages.openable.add('owner_1/proj_9/ap-review-1');
      const can = pages.canOpenSession.bind(pages);
      pages.canOpenSession = async (u, p, w) => { checks.push(`${u}/${p}/${w}`); return can(u, p, w); };
    };
    const owner = await (await serve({ user: 'owner_1', setup }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(owner.body.attempts.map((a: { id: string; why: string | null; session: unknown }) => [a.id, a.why, a.session])).toEqual([
      ['att_1', null, null],
      ['att_r', 'Tests pass and the diff is small.', { projectId: 'proj_9', workstream: 'ap-review-1', archived: true }],
      // Sent as it was kept: the page shows it as text, never markup.
      ['att_r2', '<b>no</b> [link](https://x)', { projectId: 'proj_9', workstream: 'ap-review-1', archived: true }],
    ]);
    // One check per session, however many attempts ran in it.
    expect(checks).toEqual(['owner_1/proj_9/ap-review-1']);
    const viewer = await (await serve({ user: 'viewer_1', setup }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(viewer.body.attempts.map((a: { id: string; why: string | null; session: unknown }) => [a.id, a.why, a.session])).toEqual([
      ['att_1', null, null], ['att_r', 'Tests pass and the diff is small.', null], ['att_r2', '<b>no</b> [link](https://x)', null],
    ]);
  });

  it('says what each step set, oldest first, with the step that set it', async () => {
    const r = await (await serve({ user: 'viewer_1' }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(r.body.updates.map((u: { name: string; value: string; activityInstanceId: string; at: string }) => [u.name, u.value.slice(0, 5), u.activityInstanceId, u.at]))
      .toEqual([['answer', 'draft', 'pi_2', T0], ['answer', 'ship', 's2', T1], ['big', 'xxxxx', 's2', T1]]);
    expect(r.body.updates[0]).toEqual({ id: 'd1', name: 'answer', type: 'String', value: 'draft', truncated: false, activityInstanceId: 'pi_2', at: T0 });
    expect(r.body.updates[2]).toMatchObject({ truncated: true });
    expect(r.body.updates[2].value).toHaveLength(VALUE_MAX_CHARS);
  });

  it('keeps the open step when the history is longer than is read, and says what the tabs leave out', async () => {
    const r = await (await serve({ user: 'viewer_1', bulk: true }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(r.status).toBe(200);
    expect(r.body.stepsTruncated).toBe(true);
    expect(r.body.steps.at(-1)).toMatchObject({ activityId: 'wait', endedAt: null });
    expect(r.body.variables).toHaveLength(VARIABLES_MAX);
    expect(r.body.variables.some((v: { id: string }) => v.id.startsWith('del_'))).toBe(false);
    expect(r.body.records).toHaveLength(LIST_MAX);
    expect(r.body.attempts).toHaveLength(LIST_MAX);
    expect(r.body.updates).toHaveLength(UPDATES_MAX);
    expect(r.body.truncated).toEqual({ variables: true, records: true, attempts: true, updates: true });
  });

  it('says variables are left out when deleted ones fill everything that is read', async () => {
    const r = await (await serve({ user: 'viewer_1', deleted: 2100 }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(r.body.truncated.variables).toBe(true);
  });

  it('reads the variables in one request, so names shared across scopes cannot fall between pages', async () => {
    const calls: Array<{ firstResult?: number }> = [];
    const call = await serve({ user: 'viewer_1', bulk: true, onVariables: (q) => calls.push(q) });
    await call('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(calls).toHaveLength(1);
    expect(calls[0].firstResult ?? 0).toBe(0);
  });

  it("draws the approved definition when the version's file in the space was changed", async () => {
    const call = await serve({ user: 'viewer_1', tampered: true });
    expect((await call('GET', '/api/agent-processes/proc_1/instances/pi_2/view')).body.bpmn).toBe(REVIEW);
    expect((await call('GET', '/api/agent-processes/proc_1/overview')).body.bpmn).toBe(REVIEW);
  });

  it('draws the definition the engine runs, without reading the copy in the files space', async () => {
    // The copy is the laid-out XML deploy wrote, so it never has the proposal's sha256; the engine holds the same bytes.
    const reads: string[] = [];
    const call = await serve({ user: 'viewer_1', reads });
    expect((await call('GET', '/api/agent-processes/proc_1/instances/pi_2/view')).body.bpmn).toBe(REVIEW);
    expect((await call('GET', '/api/agent-processes/proc_1/overview')).body.bpmn).toBe(REVIEW);
    expect(reads.filter((r) => r.includes('/versions/'))).toEqual([]);
  });

  it('says nothing is left out when nothing is', async () => {
    const r = await (await serve({ user: 'viewer_1' }))('GET', '/api/agent-processes/proc_1/instances/pi_2/view');
    expect(r.body.truncated).toEqual({ variables: false, records: false, attempts: false, updates: false });
  });

  it("is 404 for another process's instance, an unknown one and a malformed id", async () => {
    const call = await serve({ user: 'owner_1' });
    expect(await call('GET', '/api/agent-processes/proc_1/instances/pi_other/view')).toMatchObject({ status: 404, body: { code: 'instance_not_found' } });
    expect(await call('GET', '/api/agent-processes/proc_1/instances/nope/view')).toMatchObject({ status: 404, body: { code: 'instance_not_found' } });
    expect(await call('GET', '/api/agent-processes/proc_1/instances/a%20b/view')).toMatchObject({ status: 404, body: { code: 'instance_not_found' } });
  });

  it("reads an older version's diagram from the engine when its laid-out copy isn't in the space", async () => {
    const call = await serve({ user: 'owner_1' });
    // pi_1 is on v1, whose versions/1/ copy the fixture doesn't have.
    const r = await call('GET', '/api/agent-processes/proc_1/instances/pi_1/view');
    expect(r.body).toMatchObject({ instance: { version: 1, state: 'COMPLETED' }, bpmn: null, incidents: [] });
  });
});

describe('POST /layout', () => {
  it('adds BPMNDI to a definition that has none, and keeps one that has it', async () => {
    const call = await serve({ user: 'viewer_1' });
    const laid = await call('POST', '/api/agent-processes/layout', { xml: REVIEW });
    expect(laid.status).toBe(200);
    expect(laid.body.diagram).toBe('added');
    expect(laid.body.xml).toContain('bpmndi:BPMNShape');
    const again = await call('POST', '/api/agent-processes/layout', { xml: laid.body.xml });
    expect(again.body).toEqual({ xml: laid.body.xml, diagram: 'kept' });
  });

  it('is 400 without xml and 422 for XML that is not a process', async () => {
    const call = await serve({ user: 'viewer_1' });
    expect(await call('POST', '/api/agent-processes/layout', {})).toMatchObject({ status: 400 });
    expect(await call('POST', '/api/agent-processes/layout', { xml: '<nope/>' })).toMatchObject({ status: 422, body: { code: 'bad_bpmn' } });
  });
});
