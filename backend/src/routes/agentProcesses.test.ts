import { afterEach, describe, expect, it } from 'vitest';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { agentProcessesRouter, cliCaller, mountCliAgentProcessRoutes } from './agentProcesses';
import type { CliAuth } from './cliApi';
import { OperatonError, type Incident } from '../services/agentProcesses/engine';
import { agentProcesses } from '../services/agentProcesses/processes';
import { createDashboardData } from '../services/agentProcesses/dashboard/data';
import { fakeEngine, MemoryProcessStore, MemorySpaces } from '../services/agentProcesses/processesTestkit';
import { defaultRegistry } from '../services/agentProcesses/worker/loop';

const USER = { id: 'user_1', googleEmail: 'a@example.com', unixUsername: 'a', displayName: 'A' };

let server: Server | null = null;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });

type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: Record<string, unknown> }>;

async function serve(opts: { enabled?: boolean; viaCli?: CliAuth['credential']; members?: Record<string, 'owner' | 'editor' | 'viewer'> } = {}) {
  const store = new MemoryProcessStore();
  const spaces = new MemorySpaces();
  const eng = fakeEngine();
  spaces.addSpace('space_1', 'shop-files', { user_1: 'viewer' });
  store.projects.set('space_1', { id: 'up_1', userId: 'owner_1' });
  // A person acts by their project role (T9-6); the files space mirrors it, and a box reads by the space's.
  store.addMembers('up_1', opts.members ?? { owner_1: 'owner', user_1: 'viewer' });
  store.processes.set('proc_1', {
    id: 'proc_1', userProjectId: 'up_1', spaceId: 'space_1', slug: 'triage', engineKey: 'ap_proc_1', tenantId: 'up_1',
    deployedVersionId: null, suspendedAt: null, createdById: 'owner_1', createdAt: new Date(0),
  });
  const service = agentProcesses({ store, spaces, engine: () => eng.engine, enabled: async () => opts.enabled ?? true, registry: defaultRegistry(), log: () => {} });
  const app = express();
  app.use(express.json());
  if (opts.viaCli) {
    const bearer: RequestHandler = (_req, res, next) => { res.locals.cliAuth = { user: USER, credential: opts.viaCli } satisfies CliAuth; next(); };
    const r = express.Router();
    mountCliAgentProcessRoutes(r, service, bearer);
    app.use('/api/cli/v1', r);
  } else {
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = USER; next(); });
    const dashboards = createDashboardData({ access: service.dashboardAccess, read: async () => { throw new Error('not read here'); }, log: () => {} });
    app.use('/api/agent-processes', agentProcessesRouter(service, undefined, dashboards));
  }
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  // A browser page of this app: its requests say so (Sec-Fetch-Site), and the CLI's carry a bearer instead.
  const call: Call = async (method, path, body, headers = { 'sec-fetch-site': 'same-origin' }) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { call, eng, spaces, store };
}

describe('the browser routes', () => {
  it('answers a dashboard file\'s data, not as a process named dashboard-data', async () => {
    const { call, spaces } = await serve();
    spaces.put('space_1', 'dash.ui.json', JSON.stringify({ sources: { processes: ['triage'], views: { kpis: '/kpi' } }, root: 'x', elements: {} }));
    expect(await call('GET', '/api/agent-processes/dashboard-data?space=shop-files&path=dash.ui.json')).toEqual({
      status: 200, body: { values: {}, sources: [{ ref: 'triage', shown: false, reason: 'not_deployed' }], rowCap: 50 },
    });
    expect((await call('GET', '/api/agent-processes/dashboard-data?space=shop-files')).body).toMatchObject({ code: 'bad_query' });
  });

  it('status, list and show for a viewer; refuses their writes', async () => {
    const { call } = await serve();
    expect(await call('GET', '/api/agent-processes/status')).toEqual({ status: 200, body: { enabled: true } });
    expect((await call('GET', '/api/agent-processes')).body).toMatchObject({ processes: [{ id: 'proc_1', slug: 'triage', space: 'shop-files' }] });
    expect((await call('GET', '/api/agent-processes/shop-files:triage')).body).toMatchObject({ process: { id: 'proc_1' }, versions: [] });
    expect((await call('POST', '/api/agent-processes/proc_1/suspend', {})).body).toMatchObject({ code: 'forbidden' });
  });

  it('is 404 agent_processes_disabled with the flag off', async () => {
    const { call } = await serve({ enabled: false });
    expect((await call('GET', '/api/agent-processes/proc_1')).body).toMatchObject({ code: 'agent_processes_disabled' });
    expect((await call('GET', '/api/agent-processes/status')).body).toEqual({ enabled: false });
  });

  it('is 404 not_found for an unknown or malformed ref', async () => {
    const { call } = await serve();
    expect((await call('GET', '/api/agent-processes/nope')).status).toBe(404);
    expect((await call('GET', '/api/agent-processes/a%20b')).body).toMatchObject({ code: 'not_found' });
  });
});

describe('a change from another origin', () => {
  it('is refused: the session cookie rides a form on a sibling origin', async () => {
    const { call, eng } = await serve();
    for (const headers of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example.com' }, {}]) {
      expect((await call('POST', '/api/agent-processes/proc_1/suspend', {}, headers)).body).toMatchObject({ code: 'cross_origin' });
      expect((await call('POST', '/api/agent-processes/proc_1/instances', {}, headers)).status).toBe(403);
    }
    expect(eng.calls).toEqual([]);
    // Reads are not changes.
    expect((await call('GET', '/api/agent-processes/proc_1', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
  });
});

describe('GET /:ref/incidents (Q6, folded in)', () => {
  const incident: Incident = {
    id: 'inc_1', processDefinitionId: 'ap_proc_1:1:x', processInstanceId: 'pi_1', executionId: 'exec_1', incidentTimestamp: '2026-12-08T00:00:00.000+0000',
    incidentType: 'failedExternalTask', activityId: 'step', failedActivityId: 'step', causeIncidentId: 'inc_1', rootCauseIncidentId: 'inc_1',
    configuration: 'task_1', tenantId: 'up_1', incidentMessage: 'termag:needs_person: Ship?', jobDefinitionId: null, annotation: null,
  } as Incident;

  it("lists a process's incidents with their kind for a viewer", async () => {
    const { call, eng } = await serve();
    eng.engine.listIncidents = async () => [incident];
    eng.engine.getExternalTaskErrorDetails = async () => JSON.stringify({ v: 1, kind: 'needs_person', question: 'Ship?', evidence: 'green', recommendation: 'ship', raisedAt: '2026-12-08T00:00:00.000Z' });
    const r = await call('GET', '/api/agent-processes/proc_1/incidents?instance=pi_1');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ incidents: [{ id: 'inc_1', kind: 'needs_person', needsPerson: { question: 'Ship?' } }] });
  });

  it('refuses a malformed instance id, and is 503 when the engine is down', async () => {
    const { call, eng } = await serve();
    expect((await call('GET', '/api/agent-processes/proc_1/incidents?instance=a%20b')).status).toBe(400);
    eng.engine.listIncidents = async () => { throw new OperatonError('down', 0, null, 'incident.list'); };
    expect((await call('GET', '/api/agent-processes/proc_1/incidents')).body).toMatchObject({ code: 'engine_unavailable' });
  });
});

describe('roles (T9-6): the project role, and the creator', () => {
  const device = { kind: 'device', sessionId: 's', deviceName: 'd', expiresAt: new Date(), maxExpiresAt: new Date(), issuedAt: new Date('2026-12-01T00:00:00Z'), issuedOnBoxId: null } as const;

  it("lets a project editor act through the browser and the CLI though the files space says viewer, and hides it from a space-only member", async () => {
    for (const viaCli of [undefined, device]) {
      const { call } = await serve({ viaCli, members: { owner_1: 'owner', user_1: 'editor' } });
      const base = viaCli ? '/api/cli/v1/agent-processes' : '/api/agent-processes';
      expect((await call('POST', `${base}/proc_1/suspend`, { reason: 'x' })).body).toMatchObject({ process: { suspended: true } });
      expect((await call('POST', `${base}/proc_1/resume`, {})).body).toMatchObject({ process: { suspended: false } });
      // Not deployed, but past every role check.
      expect((await call('POST', `${base}/proc_1/instances`, {})).body).toMatchObject({ code: 'not_deployed' });
    }
    const { call } = await serve({ members: { owner_1: 'owner' } });
    expect((await call('GET', '/api/agent-processes/proc_1')).status).toBe(404);
    expect((await call('GET', '/api/agent-processes')).body).toEqual({ processes: [] });
    expect((await call('POST', '/api/agent-processes/proc_1/suspend', {})).status).toBe(404);
  });

  it("answers 409 creator_unavailable to a start or resume once its creator left the project; an editor still suspends", async () => {
    for (const viaCli of [undefined, device]) {
      const { call } = await serve({ viaCli, members: { user_1: 'owner' } });
      const base = viaCli ? '/api/cli/v1/agent-processes' : '/api/agent-processes';
      expect(await call('POST', `${base}/proc_1/instances`, {})).toMatchObject({ status: 409, body: { code: 'creator_unavailable' } });
      expect((await call('POST', `${base}/proc_1/suspend`, {})).body).toMatchObject({ process: { suspended: true } });
      expect(await call('POST', `${base}/proc_1/resume`, {})).toMatchObject({ status: 409, body: { code: 'creator_unavailable' } });
    }
  });
});

describe('the CLI routes', () => {
  it('a box credential reads, but is not a person', async () => {
    const { call } = await serve({ viaCli: { kind: 'box', boxId: 'box_1' } });
    expect((await call('GET', '/api/cli/v1/agent-processes/proc_1')).status).toBe(200);
    expect((await call('POST', '/api/cli/v1/agent-processes', { space: 'shop-files', slug: 'x' })).body).toMatchObject({ code: 'not_a_person' });
  });

  it('maps credentials to callers', () => {
    const device = { kind: 'device', sessionId: 's', deviceName: 'd', expiresAt: new Date(), maxExpiresAt: new Date() } as const;
    const recorded = { ...device, issuedAt: new Date('2026-12-01T00:00:00Z') };
    expect(cliCaller({ user: USER, credential: { ...recorded, issuedOnBoxId: null } })).toEqual({ userId: 'user_1', via: 'device' });
    expect(cliCaller({ user: USER, credential: { ...recorded, issuedOnBoxId: 'box_1' } })).toEqual({ userId: 'user_1', via: 'box-device' });
    // A sign-in older than termag's record of where sign-ins are made can't say it was made off a box.
    expect(cliCaller({ user: USER, credential: { ...device, issuedOnBoxId: null } })).toEqual({ userId: 'user_1', via: 'box-device' });
    expect(cliCaller({ user: USER, credential: { ...device, issuedOnBoxId: null, issuedAt: new Date('2026-10-01T00:00:00Z') } })).toEqual({ userId: 'user_1', via: 'box-device' });
    expect(cliCaller({ user: USER, credential: { kind: 'box', boxId: 'box_1' } })).toEqual({ userId: 'user_1', via: 'box', instanceId: 'box_1' });
  });
});
