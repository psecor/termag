import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setWorkspaceChangeCallback } from '../services/workspaceEvents';

/**
 * Terminating or powering a box tells the owner's tabs (services/workspaceEvents.ts),
 * whichever caller asked: the cookie route, the CLI, the simple UI or a sweep.
 */

type Box = {
  id: string; userId: string; name: string; kind: string; status: string;
  ec2InstanceId: string | null; autoTerminatedAt: Date | null; hibernationConfigured: boolean;
  projects: { id: string; name: string; kind?: string; workstreams: { id: string }[] }[];
};

const state = { box: null as Box | null };

const prisma = {
  instance: {
    findFirst: vi.fn(async (args: { where: { id: string; userId: string } }) =>
      state.box && state.box.id === args.where.id && state.box.userId === args.where.userId ? state.box : null),
    findUnique: vi.fn(async (args: { where: { id: string } }) => (state.box?.id === args.where.id ? state.box : null)),
    update: vi.fn(async () => ({})),
  },
  project: { updateMany: vi.fn(async () => ({ count: 0 })) },
  agentToken: { updateMany: vi.fn(async () => ({ count: 0 })) },
  spaceSlack: { findMany: vi.fn(async () => [{ projectId: 'p-space', space: { name: 'design' } }]) },
  $transaction: vi.fn(async () => []),
};

const requestPower = vi.fn(async (_box: unknown, action: string) => (action === 'start' ? 'starting' : 'stopping'));
class PowerRequestConflict extends Error {}

vi.mock('../db', () => ({ prisma }));
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }));
const provisioning = vi.hoisted(() => ({ on: true }));
vi.mock('../services/boxProvisioner', () => ({
  provisionBox: vi.fn(), terminateBox: vi.fn(async () => true), isBoxProvisioningConfigured: () => provisioning.on,
}));
vi.mock('../services/boxPower', () => ({ requestPower, PowerRequestConflict }));
const runners = { live: 0 };
vi.mock('../services/boxLifecycle', () => ({
  recentAutoTerminations: vi.fn(), setBoxLifecycle: vi.fn(),
  liveRunnerSessions: vi.fn(async (ids: string[]) => new Map(runners.live ? [[ids[0], runners.live]] : [])),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/warmPool', () => ({ poolSpecHashOrNull: vi.fn(async () => null), reconcileWarmPool: vi.fn() }));
vi.mock('../services/agentRegistry', () => ({
  isInstanceAgentConnected: vi.fn(() => true), sendToInstanceAgent: vi.fn(), connectedInstanceIds: vi.fn(() => []),
}));
vi.mock('../services/warmPoolClaim', () => ({
  claimWarmBox: vi.fn(), isNameConflict: () => false, prismaClaimEffects: {},
}));
vi.mock('../services/chatRevoke', () => ({ revokeChats: vi.fn(async () => null) }));
// The pre-stop token-usage scan: none (null) unless a test gives it something to do meanwhile.
const usageScan = vi.hoisted(() => ({ during: null as null | (() => void), calls: 0 }));
vi.mock('../services/boxStopScan', () => ({
  preStopScan: () => (usageScan.during ? Promise.resolve().then(() => { usageScan.calls++; usageScan.during!(); return 'scanned'; }) : null),
}));

const { powerOwnedBox, terminateOwnedBox } = await import('./instances');

const user = { id: 'u1', unixUsername: 'alice' } as unknown as Express.User;
const changed = vi.fn();

function box(over: Partial<Box> = {}): Box {
  return {
    id: 'b1', userId: 'u1', name: 'askbox', kind: 'ec2', status: 'ready', ec2InstanceId: 'i-0abc',
    autoTerminatedAt: null, hibernationConfigured: false, projects: [], ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.box = box();
  setWorkspaceChangeCallback(changed);
});
afterEach(() => setWorkspaceChangeCallback(null));

describe('terminateOwnedBox', () => {
  it('tells the owner both lists changed, since its projects are archived with it', async () => {
    state.box = box({ projects: [{ id: 'p1', name: 'sample', workstreams: [{ id: 'w1' }] }] });
    const result = await terminateOwnedBox(user, 'b1', true);
    expect(result.status).toBe(200);
    expect(changed.mock.calls).toEqual([['u1', 'boxes'], ['u1', 'projects']]);
  });

  it('says nothing when it asks for confirmation or the box is not the caller\'s', async () => {
    state.box = box({ projects: [{ id: 'p1', name: 'sample', workstreams: [] }] });
    expect((await terminateOwnedBox(user, 'b1', false)).status).toBe(409);
    expect((await terminateOwnedBox({ id: 'u2' } as Express.User, 'b1', true)).status).toBe(404);
    expect(changed).not.toHaveBeenCalled();
  });

  // The web Terminate confirm names what the 409 lists: every live project,
  // a space orchestrator's labelled (projectKind.ts inProjectLists).
  it("names a space orchestrator's project, labelled, among the projects it would archive", async () => {
    state.box = box({ projects: [
      { id: 'p1', name: 'sample', kind: 'normal', workstreams: [] },
      { id: 'p-space', name: 'space-design', kind: 'space-orchestrator', workstreams: [] },
    ] });
    const result = await terminateOwnedBox(user, 'b1', false);
    expect(result.status).toBe(409);
    expect((result.body as { projects: unknown[] }).projects).toEqual([
      { id: 'p1', name: 'sample' },
      { id: 'p-space', name: 'space-design', label: 'space orchestrator for design' },
    ]);
  });
});

describe('terminateOwnedBox with an agent that may be offline', () => {
  const external = () => box({ kind: 'external', ec2InstanceId: null, projects: [{ id: 'p1', name: 'sample', workstreams: [{ id: 'w1' }] }] });

  it('blocks on an offline self-managed host by default, and does not when the caller says the agent may be offline', async () => {
    const { revokeChats } = await import('../services/chatRevoke');
    state.box = external();
    await terminateOwnedBox(user, 'b1', true);
    expect(vi.mocked(revokeChats).mock.calls.at(-1)![4]).toEqual({ offlineBlocks: true });
    await terminateOwnedBox(user, 'b1', true, { agentMayBeOffline: true });
    expect(vi.mocked(revokeChats).mock.calls.at(-1)![4]).toEqual({ offlineBlocks: false });
  });

  it('answers 409 to an ordinary termination of an offline self-managed box with chats, and 200 to the same box when the agent may be offline', async () => {
    const { revokeChats } = await import('../services/chatRevoke');
    const { chatRevokeError } = await vi.importActual<typeof import('../services/chatRevoke')>('../services/chatRevoke');
    const { isInstanceAgentConnected } = await import('../services/agentRegistry');
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    vi.mocked(revokeChats).mockImplementation(async (_send, connected, _p, _w, opts) => chatRevokeError(connected, [], opts));
    try {
      state.box = external();
      expect((await terminateOwnedBox(user, 'b1', true)).status).toBe(409);
      state.box = external();
      expect((await terminateOwnedBox(user, 'b1', true, { agentMayBeOffline: true })).status).toBe(200);
    } finally {
      vi.mocked(isInstanceAgentConnected).mockReturnValue(true);
      vi.mocked(revokeChats).mockImplementation(async () => null);
    }
  });
});

describe('powerOwnedBox', () => {
  it('tells the owner the box list changed on an accepted stop or start (202)', async () => {
    expect((await powerOwnedBox(user, 'b1', 'stop')).status).toBe(202);
    state.box = box({ status: 'stopped' });
    expect((await powerOwnedBox(user, 'b1', 'start')).status).toBe(202);
    expect(changed.mock.calls).toEqual([['u1', 'boxes'], ['u1', 'boxes']]);
  });

  it('marks every power change as the owner\'s own: a stop or hibernate drops the idle note a reviewer could wake by', async () => {
    requestPower.mockClear();
    expect((await powerOwnedBox(user, 'b1', 'stop')).status).toBe(202);
    expect(requestPower).toHaveBeenLastCalledWith(expect.anything(), 'stop', { markInUse: false, byOwner: true, stopScanDone: true });
    state.box = box({ status: 'stopped' });
    expect((await powerOwnedBox(user, 'b1', 'start')).status).toBe(202);
    expect(requestPower).toHaveBeenLastCalledWith(expect.anything(), 'start', { markInUse: true, byOwner: true });
  });

  it('refuses to stop a box running cloud sessions until a person forces it, and never for a box credential', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    requestPower.mockClear();
    runners.live = 2;
    const refused = await powerOwnedBox(user, 'b1', 'stop');
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'box_busy', forceable: true, blockers: [{ check: 'claude-runner', forceable: true }] });
    expect((refused.body as { error: string }).error).toMatch(/running 2 Claude Code cloud sessions/);
    const agent = await powerOwnedBox(user, 'b1', 'stop', { force: true, boxCredential: true });
    expect(agent.status).toBe(409);
    expect(agent.body).toMatchObject({ code: 'box_busy', forceable: false });
    expect(requestPower).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect((await powerOwnedBox(user, 'b1', 'stop', { force: true })).status).toBe(202);
    expect(requestPower).toHaveBeenLastCalledWith(expect.anything(), 'stop', { markInUse: false, byOwner: true, stopScanDone: true });
    state.box = box({ status: 'stopped' });
    expect((await powerOwnedBox(user, 'b1', 'start')).status).toBe(202);
    runners.live = 0;
  });

  it('a cloud session placed during the pre-stop scan is refused as busy, and nothing is stopped (Devin on #2590)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    requestPower.mockClear();
    usageScan.calls = 0;
    usageScan.during = () => { runners.live = 1; };
    try {
      const refused = await powerOwnedBox(user, 'b1', 'stop');
      expect(usageScan.calls).toBe(1);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'box_busy', forceable: true });
      expect(requestPower).not.toHaveBeenCalled();
    } finally {
      usageScan.during = null;
      runners.live = 0;
    }
  });

  it('a stop the cloud sessions refuse is refused before any scan, for a box credential too (Bugbot on #2590)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    requestPower.mockClear();
    usageScan.calls = 0;
    usageScan.during = () => {};
    runners.live = 1;
    try {
      expect((await powerOwnedBox(user, 'b1', 'stop')).status).toBe(409);
      expect((await powerOwnedBox(user, 'b1', 'stop', { force: true, boxCredential: true })).status).toBe(409);
      expect(usageScan.calls).toBe(0);
      expect(requestPower).not.toHaveBeenCalled();
    } finally {
      usageScan.during = null;
      runners.live = 0;
    }
  });

  it('says nothing when the request is refused or EC2 refuses it', async () => {
    state.box = box({ status: 'stopped' });
    expect((await powerOwnedBox(user, 'b1', 'stop')).status).toBe(409);
    state.box = box();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    requestPower.mockRejectedValueOnce(new Error('throttled'));
    // Coded, so the reopen wake's retry can tell it from a gateway's 502.
    expect(await powerOwnedBox(user, 'b1', 'stop')).toEqual({ status: 502, body: { error: 'EC2 refused the stop: throttled', code: 'box-power-refused' } });
    // Our database failing before EC2 is asked isn't EC2's refusal: uncoded, so the reopen wake asks again (Devin on #2397).
    requestPower.mockRejectedValueOnce(new Prisma.PrismaClientUnknownRequestError('connection reset', { clientVersion: 'test' }));
    expect((await powerOwnedBox(user, 'b1', 'stop')).body).not.toHaveProperty('code');
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('terminateOwnedBox and the EC2 a person must remove', () => {
  afterEach(() => { provisioning.on = true; });
  const body = async () => (await terminateOwnedBox(user, 'b1', true)).body as Record<string, unknown>;

  it('names the EC2 id for a launched box this orchestrator cannot tear down, not a Terraform command', async () => {
    provisioning.on = false;
    state.box = box();
    expect(await body()).toMatchObject({ manualTeardown: true, hint: expect.stringContaining('i-0abc') });
    expect(String((await (async () => { state.box = box(); return body(); })()).hint)).not.toContain('terraform');
  });

  it('asks for nothing when the teardown ran (cleanedUpAt) or provisioning will run it', async () => {
    provisioning.on = false;
    state.box = box({ cleanedUpAt: new Date() });
    expect((await body()).manualTeardown).toBeUndefined();
    provisioning.on = true;
    state.box = box();
    expect((await body()).manualTeardown).toBeUndefined();
  });

  it('asks for `terraform destroy` for a Terraform-launched box (no EC2 id, its agent dialed in), whether or not provisioning is configured', async () => {
    for (const on of [false, true]) {
      provisioning.on = on;
      state.box = box({ ec2InstanceId: null, readyAt: new Date() });
      expect(await body()).toMatchObject({ manualTeardown: true, hint: expect.stringContaining('terraform destroy') });
    }
  });

  it('asks for nothing for a box that never launched (no EC2 id, no agent ever dialed in)', async () => {
    provisioning.on = false;
    state.box = box({ ec2InstanceId: null, readyAt: null });
    const unlaunched = await body();
    expect(unlaunched.manualTeardown).toBeUndefined();
    expect(unlaunched.hint).toBeUndefined();
  });
});
