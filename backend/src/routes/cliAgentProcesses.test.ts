import { afterEach, describe, expect, it } from 'vitest';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { LEASE_HEADER, mountCliAgentStepRoutes, toolCaller } from './cliAgentProcesses';
import { mountCliAgentProcessRoutes } from './agentProcesses';
import type { CliAuth } from './cliApi';
import { OperatonError, type LockedExternalTask } from '../services/agentProcesses/engine';
import { agentSteps, type AgentSteps, type StepEngine } from '../services/agentProcesses/attempts';
import { fakeRunPath, memoryAttemptStore, toolArgs } from '../services/agentProcesses/attemptsTestkit';
import { agentProcesses } from '../services/agentProcesses/processes';
import { fakeEngine, MemoryProcessStore, MemorySpaces } from '../services/agentProcesses/processesTestkit';
import { defaultRegistry } from '../services/agentProcesses/worker/loop';
import { lockedTask } from '../services/agentProcesses/worker/testkit';

const OWNER = { id: 'owner', googleEmail: 'o@example.com', unixUsername: 'o', displayName: 'O' };

let server: Server | null = null;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });

async function serve(credential: CliAuth['credential'], opts: { steps?: boolean } = {}) {
  const mem = memoryAttemptStore();
  const fake = fakeRunPath();
  mem.processes.set('p1', { id: 'p1', slug: 'x', spaceId: 's1', engineKey: 'ap_x', tenantId: 't1', createdById: 'owner', identity: 'owner', suspendedAt: null });
  let gone = false;
  const engine = {
    extendExternalTaskLock: async () => {}, unlockExternalTask: async () => {}, handleExternalTaskFailure: async () => {},
    completeExternalTask: async () => { if (gone) throw new OperatonError('externalTask.complete', 404, 'not found'); },
    getExternalTask: async (id: string) => ({ id, retries: null }), getProcessInstanceVariables: async () => ({}),
    getActivityInstances: async () => null, setProcessInstanceVariable: async () => {},
  } as unknown as StepEngine;
  const steps: AgentSteps = agentSteps({
    engine, store: mem.store, runs: fake.runs, roleText: async () => 'Role', documentation: async () => null,
    processName: async () => 'files:x', enabled: async () => true, log: () => {},
  });
  await steps.startStep(lockedTask({ topicName: 'agent.echo', processDefinitionKey: 'ap_x' }) as LockedExternalTask);
  const args = toolArgs([...fake.all.values()][0].brief);
  const app = express();
  app.use(express.json());
  const bearer: RequestHandler = (_req, res, next) => { res.locals.cliAuth = { user: OWNER, credential } satisfies CliAuth; next(); };
  const r = express.Router();
  // As cliApi.ts mounts them: the attempt routes before Q5's `/:ref` ones.
  mountCliAgentStepRoutes(r, () => (opts.steps === false ? null : steps), bearer);
  const store = new MemoryProcessStore();
  mountCliAgentProcessRoutes(r, agentProcesses({ store, spaces: new MemorySpaces(), engine: () => fakeEngine().engine, enabled: async () => true, registry: defaultRegistry(), log: () => {} }), bearer);
  app.use('/api/cli/v1', r);
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/cli/v1/agent-processes/attempts/${args.attemptId}`;
  const call = async (method: string, path: string, lease: string | null, body?: unknown) => {
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', ...(lease ? { [LEASE_HEADER]: lease } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { call, args, goneLock: () => { gone = true; } };
}

const BOX_CREDENTIAL = { kind: 'box', boxId: 'box_1' } as unknown as CliAuth['credential'];

describe('the agent step tools over HTTP', () => {
  it("takes the box's own credential with the lease, and refuses a wrong or missing lease with 403", async () => {
    const { call, args } = await serve(BOX_CREDENTIAL);
    expect(await call('GET', '', args.lease)).toMatchObject({ status: 200, body: { attempt: { state: 'running', outcomes: ['ok'] } } });
    expect(await call('POST', '/result', 'wrong', { outcome: 'ok' })).toMatchObject({ status: 403, body: { code: 'bad_lease' } });
    expect((await call('POST', '/result', null, { outcome: 'ok' })).status).toBe(403);
    expect(await call('POST', '/result', args.lease, { outcome: 'ok' })).toMatchObject({ status: 200, body: { completed: 'ok' } });
  });

  it('answers 409 when the lock is lost, and once the attempt is over', async () => {
    const { call, args, goneLock } = await serve(BOX_CREDENTIAL);
    goneLock();
    expect(await call('POST', '/result', args.lease, { outcome: 'ok' })).toMatchObject({ status: 409, body: { code: 'lock_lost' } });
    expect(await call('POST', '/set', args.lease, { name: 'x', value: 1 })).toMatchObject({ status: 409, body: { code: 'attempt_over' } });
  });

  it("refuses a laptop sign-in (no box) and another box's", async () => {
    const laptop = await serve({ kind: 'device', sessionId: 's', deviceName: 'mac', expiresAt: new Date(), maxExpiresAt: new Date(), issuedOnBoxId: null });
    expect(await laptop.call('POST', '/result', laptop.args.lease, { outcome: 'ok' })).toMatchObject({ status: 403, body: { code: 'not_this_box' } });
    const other = await (async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; return serve({ kind: 'box', boxId: 'box_2' } as unknown as CliAuth['credential']); })();
    expect(await other.call('POST', '/result', other.args.lease, { outcome: 'ok' })).toMatchObject({ status: 403, body: { code: 'not_this_box' } });
  });

  it('is 404 agent_processes_disabled with no engine, and a sign-in made on the box counts as the box', async () => {
    const off = await serve(BOX_CREDENTIAL, { steps: false });
    expect(await off.call('GET', '', off.args.lease)).toMatchObject({ status: 404, body: { code: 'agent_processes_disabled' } });
    expect(toolCaller({ user: OWNER, credential: { kind: 'device', sessionId: 's', deviceName: 'b', expiresAt: new Date(), maxExpiresAt: new Date(), issuedOnBoxId: 'box_1' } } as CliAuth)).toEqual({ userId: 'owner', boxId: 'box_1' });
  });
});
