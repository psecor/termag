import { beforeEach, describe, expect, it, vi } from 'vitest';

// Two projects of `owner` (unix user ada): `here` on box-a and `there` on
// box-b, each with a `kid` workstream; `there` is shared with `collab`. The
// rules themselves are services/sendKeysPolicy.test.ts; this file holds the
// route to them: who is scoped, what is read, and what the box clock sees.
interface Fixture {
  id: string; name: string; userId: string; instanceId: string; archived: boolean;
  user: { id: string; unixUsername: string };
  workstreams: { name: string }[];
}
const project = (id: string, instanceId: string): Fixture => ({
  id, name: id, userId: 'owner', instanceId, archived: false,
  user: { id: 'owner', unixUsername: 'ada' },
  workstreams: [{ name: 'main' }, { name: 'kid' }],
});
const projects: Record<string, Fixture> = { here: project('here', 'box-a'), there: project('there', 'box-b') };

interface SpawnRow {
  userId: string; childProjectId: string; childWorkstream: string;
  parentProjectId: string | null; parentWorkstream: string | null; parentRole?: string;
  fosterProjectId?: string; fosterWorkstream?: string; fosterRole?: string;
  retiredAt?: Date; orphanedAt?: Date; state?: string;
}
// The spawn rows, as findFirst would pick one for a child project + workstream.
let spawns: SpawnRow[] = [];
type Where<T> = { where: T };
vi.mock('../db', () => ({
  prisma: {
    project: {
      findUnique: vi.fn(async ({ where }: Where<{ id: string }>) => projects[where.id] ?? null),
      findFirst: vi.fn(async ({ where }: Where<{ id: string; userId: string }>) => {
        const p = projects[where.id];
        return p && p.userId === where.userId && !p.archived ? { instanceId: p.instanceId } : null;
      }),
    },
    projectShare: {
      findUnique: vi.fn(async ({ where }: Where<{ projectId_userId: { projectId: string; userId: string } }>) =>
        where.projectId_userId.userId === 'collab' && where.projectId_userId.projectId === 'there' ? { id: 's1' } : null),
    },
    instance: { findUnique: vi.fn(async ({ where }: Where<{ id: string }>) => ({ id: where.id, name: where.id, kind: 'ec2' })) },
    agentSpawn: {
      // Honours the filters the route passes, a `state: { not }` included, so a row it should skip is skipped.
      findFirst: vi.fn(async ({ where }: Where<{ userId: string; childProjectId: string; childWorkstream: string; state?: { not: string } }>) => spawns.find(s =>
        s.userId === where.userId && s.childProjectId === where.childProjectId && s.childWorkstream === where.childWorkstream
        && !s.retiredAt && !s.orphanedAt && (where.state === undefined || (s.state ?? 'running') !== where.state.not)) ?? null),
    },
  },
}));
const sendForProject = vi.fn();
vi.mock('../services/agentRegistry', () => ({
  sendForProject: (...a: unknown[]) => sendForProject(...a),
  isProjectAgentConnected: () => true,
}));
const noteBoxActivity = vi.fn();
vi.mock('../services/boxActivity', () => ({ noteBoxActivity: (...a: unknown[]) => noteBoxActivity(...a) }));
const flags: Record<string, boolean> = {};
const boolVariation = vi.fn(async (key: string) => flags[key] ?? false);
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: (key: string) => boolVariation(key) }));
let paneStatus = 'idle';
vi.mock('../services/status', () => ({ getStatus: () => ({ status: paneStatus, updatedAt: new Date() }) }));
let humanLastTyped: number | null = null;
vi.mock('../services/humanActivity', () => ({ lastHumanHeartbeat: () => humanLastTyped }));

const { sendKeysFor } = await import('./sessions');
const { exactPaneTarget, sessionName } = await import('../services/tmux');
const { NUDGE_HUMAN_QUIET_MS } = await import('../services/agentSpawn');

// Only the fields sendKeysFor reads; the rest of a user row does not matter here.
const owner = { id: 'owner', unixUsername: 'ada' } as unknown as Express.User;
const collab = { id: 'collab', unixUsername: 'bea' } as unknown as Express.User;
const KEYS = { keys: 'go on', workstream: 'main' };

// A distinct clock per test, so the 2/s rate limit never leaks between them.
let clock = 1_000_000_000;
const tick = () => (clock += 10_000);

beforeEach(() => {
  sendForProject.mockReset().mockResolvedValue({ ok: true });
  noteBoxActivity.mockReset();
  boolVariation.mockClear();
  for (const k of Object.keys(flags)) delete flags[k];
  spawns = [];
  paneStatus = 'idle';
  humanLastTyped = null;
});

describe('sendKeysFor: a box token is scoped, a person and the host token are not', () => {
  it('never scopes a person: a cookie session types into any pane and moves the box clock', async () => {
    paneStatus = 'working';
    humanLastTyped = clock;
    const r = await sendKeysFor(owner, 'there', 'ctrl', KEYS, undefined, tick());
    expect(r.status).toBe(200);
    expect(noteBoxActivity).toHaveBeenCalledWith('box-b');
    expect(boolVariation).not.toHaveBeenCalled();
    expect((await sendKeysFor(collab, 'there', 'agent', KEYS, undefined, tick())).status).toBe(200);
  });

  it("never scopes the orchestrator MetaTerm's per-user host token", async () => {
    const r = await sendKeysFor(owner, 'there', 'ctrl', KEYS, null, tick());
    expect(r.status).toBe(200);
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it("lets a box type into an idle agent pane on its own box, without restarting the box's idle clock", async () => {
    const r = await sendKeysFor(owner, 'here', 'agent', KEYS, 'box-a', tick());
    expect(r).toEqual({ status: 200, body: { ok: true, session: sessionName('ada', 'here', 'agent', 'main') } });
    expect(noteBoxActivity).not.toHaveBeenCalled();
  });

  it('refuses another box with a code MetaTerm shows, and types nothing', async () => {
    const r = await sendKeysFor(owner, 'there', 'agent', KEYS, 'box-a', tick());
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'other_box', error: expect.stringContaining('box-send-keys-cross-box-enabled') });
    expect(sendForProject).not.toHaveBeenCalled();
    expect(noteBoxActivity).not.toHaveBeenCalled();
  });

  it('lets a box type into its own spawn on another box, and into its adopted one', async () => {
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'here', parentWorkstream: 'main', parentRole: 'agent' }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).status).toBe(200);
    // Not box-b's main: only the spawned workstream.
    expect((await sendKeysFor(owner, 'there', 'agent', KEYS, 'box-a', tick())).status).toBe(403);
    // Its foster's, once one adopted it: here, the original parent is on box-b.
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'there', parentWorkstream: 'main', fosterProjectId: 'here', fosterWorkstream: 'main' }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).status).toBe(200);
  });

  it("refuses a spawn that reports to another box, or an orphan", async () => {
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'there', parentWorkstream: 'main' }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).body).toMatchObject({ code: 'other_box' });
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'here', parentWorkstream: 'main', orphanedAt: new Date() }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).body).toMatchObject({ code: 'other_box' });
  });

  it("refuses a spawn whose parent is a ctrl pane on the calling box: it reports to no agent there", async () => {
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'here', parentWorkstream: 'main', parentRole: 'ctrl' }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).body).toMatchObject({ code: 'other_box' });
    // Adopted by a ctrl pane there: the same.
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'there', parentWorkstream: 'main', fosterProjectId: 'here', fosterWorkstream: 'main', fosterRole: 'ctrl' }];
    expect((await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick())).body).toMatchObject({ code: 'other_box' });
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('refuses a failed spawn, even one whose parent is an agent pane on the calling box', async () => {
    spawns = [{ userId: 'owner', childProjectId: 'there', childWorkstream: 'kid', parentProjectId: 'here', parentWorkstream: 'main', parentRole: 'agent', state: 'failed' }];
    const r = await sendKeysFor(owner, 'there', 'agent', { ...KEYS, workstream: 'kid' }, 'box-a', tick());
    expect(r).toMatchObject({ status: 403, body: { code: 'other_box' } });
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('lets a box type into another box with box-send-keys-cross-box-enabled on', async () => {
    flags['box-send-keys-cross-box-enabled'] = true;
    expect((await sendKeysFor(owner, 'there', 'agent', KEYS, 'box-a', tick())).status).toBe(200);
  });

  it("refuses the ctrl pane, even on the box's own project", async () => {
    const r = await sendKeysFor(owner, 'here', 'ctrl', KEYS, 'box-a', tick());
    expect(r).toMatchObject({ status: 403, body: { code: 'not_agent_pane' } });
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('refuses a project shared with the box owner', async () => {
    flags['box-send-keys-cross-box-enabled'] = true;
    const r = await sendKeysFor(collab, 'there', 'agent', KEYS, 'box-c', tick());
    expect(r).toMatchObject({ status: 403, body: { code: 'shared_project' } });
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('waits for an idle pane and two quiet minutes from the owner', async () => {
    paneStatus = 'waiting';
    expect(await sendKeysFor(owner, 'here', 'agent', KEYS, 'box-a', tick())).toMatchObject({ status: 409, body: { code: 'pane_busy' } });
    paneStatus = 'idle';
    const now = tick();
    humanLastTyped = now - 1_000;
    expect(await sendKeysFor(owner, 'here', 'agent', KEYS, 'box-a', now)).toMatchObject({ status: 409, body: { code: 'human_typing' } });
    humanLastTyped = now - NUDGE_HUMAN_QUIET_MS;
    expect((await sendKeysFor(owner, 'here', 'agent', KEYS, 'box-a', now)).status).toBe(200);
    expect(sendForProject).toHaveBeenCalledTimes(1);
  });
});
