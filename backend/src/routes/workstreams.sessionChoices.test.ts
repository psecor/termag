import { beforeEach, describe, expect, it, vi } from 'vitest';

// New session's own choices for a worktree session (CreateWorkstreamInput.sessionChoices):
// Read only keeps the session's chat read-only under a
// trusted project, the orchestrator is the session's own where it has full access, and
// nothing in them ever trusts a project.
vi.mock('../db', () => ({
  prisma: {
    project: { findFirst: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    workstream: { findUnique: vi.fn(), findMany: vi.fn(async () => []), create: vi.fn(), update: vi.fn(async () => ({})) },
    workflow: { findMany: vi.fn(async () => []), create: vi.fn() },
  },
}));
vi.mock('../services/agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  sendForProject: vi.fn(),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => true) }));
vi.mock('../slack/channels', () => ({ createChannelFor: vi.fn(async () => null), archiveChannel: vi.fn() }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn(), renameNotificationTargets: vi.fn() }));

const { prisma } = await import('../db');
const registry = await import('../services/agentRegistry');
const {
  browserSessionChoices, createWorkstreamBody, createWorkstreamFor, sessionChoiceColumns, sessionChoicesOf,
  WORKTREE_FETCH_ATTENDED_CAPABILITY, WORKTREE_FETCH_CAPABILITY,
} = await import('./workstreams');

const USER = { id: 'u1', unixUsername: 'ada' } as Express.User;
const TRUSTED_AT = new Date('2026-11-01T00:00:00Z');
const PROJECT = {
  id: 'p1', userId: 'u1', name: 'termag-22', kind: 'normal', instanceId: 'box1', setupStatus: 'none', chatTrustedAt: TRUSTED_AT,
  repoUrl: 'https://github.com/example-org/termag.git',
  user: { unixUsername: 'ada' }, instance: { hostHome: '/home/ada', status: 'ready', setupEnabled: true },
};
const send = vi.mocked(registry.sendForProject);
const caps = vi.mocked(registry.projectAgentCapabilities);
const fetched = (fullAccess: boolean) => ({ name: 'fix-login', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess } });
const offCheckout = { name: 'fix-login', baseRef: 'HEAD' };

function worktreeAdd() {
  return send.mock.calls.find(c => c[1] === 'git-worktree-add')?.[2] as Record<string, unknown> | undefined;
}
function inserted() {
  return vi.mocked(prisma.workstream.create).mock.calls[0]?.[0]?.data as Record<string, unknown> | undefined;
}
async function create(body: Record<string, unknown>, session: Record<string, unknown> | null) {
  const sessionChoices = browserSessionChoices(session ? { ...body, session } : body);
  return createWorkstreamFor(USER, 'p1', { ...createWorkstreamBody(body, { allowFetch: true }), ...(sessionChoices ? { sessionChoices } : {}) });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.project.findFirst).mockResolvedValue(PROJECT as never);
  vi.mocked(prisma.workstream.findUnique).mockResolvedValue(null);
  vi.mocked(prisma.workstream.create).mockImplementation((async ({ data }: { data: object }) => ({ id: 'w1', ...data })) as never);
  caps.mockReturnValue([WORKTREE_FETCH_CAPABILITY, WORKTREE_FETCH_ATTENDED_CAPABILITY]);
  send.mockResolvedValue({ ok: true, path: '/x', fetched: true, baseSha: 'abc123' });
});

describe('sessionChoicesOf / browserSessionChoices', () => {
  it('reads Read only and the orchestrator, and nothing that trusts a project', () => {
    expect(sessionChoicesOf({ session: { readOnly: true, orchestrator: true } })).toEqual({ readOnly: true, orchestrator: true });
    // A body asking to trust its project gets nothing for it.
    expect(sessionChoicesOf({ session: { trustProject: true } })).toEqual({ readOnly: false, orchestrator: null });
    expect(sessionChoicesOf({ session: { readOnly: 'yes', orchestrator: 'on' } })).toEqual({ readOnly: false, orchestrator: null });
    expect(sessionChoicesOf({ name: 'a' })).toBeNull();
    expect(sessionChoicesOf(null)).toBeNull();
  });

  it('reads the choices of a body that has them, and nothing of one that has none', () => {
    expect(browserSessionChoices({ session: { readOnly: true } })).toEqual({ readOnly: true, orchestrator: null });
    expect(browserSessionChoices({ name: 'a' })).toBeNull();
  });
});

describe('sessionChoiceColumns', () => {
  it('writes why a session is read-only, and an orchestrator only with full access', () => {
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: true }, { full: false, fetchedReadOnly: false })).toEqual({ chatReadOnly: 'picked' });
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: null }, { full: false, fetchedReadOnly: true })).toEqual({ chatReadOnly: 'fetched' });
    expect(sessionChoiceColumns({ readOnly: false, orchestrator: true }, { full: false, fetchedReadOnly: true })).toEqual({ chatReadOnly: 'fetched' });
    expect(sessionChoiceColumns({ readOnly: false, orchestrator: false }, { full: true, fetchedReadOnly: false })).toEqual({ chatOrchestrator: false });
    expect(sessionChoiceColumns({ readOnly: false, orchestrator: true }, { full: false, fetchedReadOnly: false })).toEqual({});
    expect(sessionChoiceColumns({ readOnly: false, orchestrator: null }, { full: true, fetchedReadOnly: false })).toEqual({});
  });

  it('keeps an orchestrator press on a session picked Read only under a trusted project, for when its ceiling is lifted', () => {
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: true }, { full: false, fetchedReadOnly: false, projectTrusted: true }))
      .toEqual({ chatReadOnly: 'picked', chatOrchestrator: true });
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: false }, { full: false, fetchedReadOnly: false, projectTrusted: true }))
      .toEqual({ chatReadOnly: 'picked', chatOrchestrator: false });
    // Not under a project nobody trusts, and not from a fresh fetch kept read only: neither is lifted from the session.
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: true }, { full: false, fetchedReadOnly: false, projectTrusted: false })).toEqual({ chatReadOnly: 'picked' });
    expect(sessionChoiceColumns({ readOnly: true, orchestrator: true }, { full: false, fetchedReadOnly: true, projectTrusted: true })).toEqual({ chatReadOnly: 'fetched' });
  });
});

describe("a worktree session's own choices", () => {
  it('keeps a Read only session off the checkout read-only under a trusted project, a ceiling it can lift', async () => {
    expect((await create(offCheckout, { readOnly: true })).status).toBe(201);
    expect(inserted()).toMatchObject({ chatReadOnly: 'picked' });
    expect(prisma.project.updateMany).not.toHaveBeenCalled();
  });

  it('keeps a Read only fetch read-only on the box and for good, whatever the fetch said', async () => {
    expect((await create(fetched(true), { readOnly: true })).status).toBe(201);
    expect(worktreeAdd()).toMatchObject({ fetch: 'main', readOnly: true });
    expect(worktreeAdd()).not.toHaveProperty('attended');
    expect(inserted()).toMatchObject({ chatReadOnly: 'fetched' });
  });

  it("gives a trusted project's Full access fetch its own tree and the orchestrator picked", async () => {
    expect((await create(fetched(true), { orchestrator: true })).status).toBe(201);
    expect(worktreeAdd()).toMatchObject({ fetch: 'main', attended: true });
    expect(inserted()).toMatchObject({ chatOrchestrator: true });
    expect(inserted()).not.toHaveProperty('chatReadOnly');
  });

  it("keeps an untrusted project's fetch read-only for good, whatever the body asks, and trusts nothing", async () => {
    vi.mocked(prisma.project.findFirst).mockResolvedValue({ ...PROJECT, chatTrustedAt: null } as never);
    expect((await create(fetched(true), { orchestrator: true, trustProject: true })).status).toBe(201);
    expect(worktreeAdd()).toMatchObject({ readOnly: true });
    expect(worktreeAdd()).not.toHaveProperty('attended');
    expect(inserted()).toMatchObject({ chatReadOnly: 'fetched' });
    expect(inserted()).not.toHaveProperty('chatOrchestrator');
    expect(prisma.project.updateMany).not.toHaveBeenCalled();
  });

  it('refuses the orchestrator on a box with termag setup off', async () => {
    vi.mocked(prisma.project.findFirst).mockResolvedValue({ ...PROJECT, instance: { ...PROJECT.instance, setupEnabled: false } } as never);
    const got = await create(offCheckout, { orchestrator: true });
    expect(got.status).toBe(409);
    expect(worktreeAdd()).toBeUndefined();
  });

  it("leaves an untrusted project's session off the checkout following its project: no ceiling, no orchestrator", async () => {
    vi.mocked(prisma.project.findFirst).mockResolvedValue({ ...PROJECT, chatTrustedAt: null } as never);
    expect((await create(offCheckout, { orchestrator: true })).status).toBe(201);
    expect(inserted()).not.toHaveProperty('chatReadOnly');
    expect(inserted()).not.toHaveProperty('chatOrchestrator');
    expect(prisma.project.updateMany).not.toHaveBeenCalled();
  });

  it("are a person's: a PR checkout or a system caller never takes them", async () => {
    const choices = { readOnly: false, orchestrator: true };
    vi.mocked(prisma.project.findFirst).mockResolvedValue({ ...PROJECT, chatTrustedAt: null } as never);
    await createWorkstreamFor(USER, 'p1', { name: 'run-20261023-0900', baseRef: 'origin/main', system: true, sessionChoices: choices });
    expect(prisma.project.updateMany).not.toHaveBeenCalled();
    expect(inserted()).not.toHaveProperty('chatOrchestrator');
  });
});
