import { describe, it, expect, vi } from 'vitest';

// Alice owns myproj (workstreams main and feature) and myproj-secret; Bob has
// a share on myproj only. Their names overlap the way the bypass needs.
// Alice also owns an automation and two of its managed run checkouts (kind
// automation-checkout): one placed on the automation's own box, one on another
// box of hers (Cursor Security on #2432).
const projects = [
  { id: 'p-myproj', name: 'myproj', userId: 'u-alice', instanceId: 'box-a', archived: false, setupStatus: 'ready', kind: 'normal', automationHomeProjectId: null, workstreams: ['main', 'feature', 'ask-thread0001'] },
  { id: 'p-secret', name: 'myproj-secret', userId: 'u-alice', instanceId: 'box-a', archived: false, setupStatus: 'ready', kind: 'normal', automationHomeProjectId: null, workstreams: ['main'] },
  { id: 'p-old', name: 'old', userId: 'u-alice', instanceId: 'box-a', archived: true, setupStatus: 'ready', kind: 'normal', automationHomeProjectId: null, workstreams: ['main'] },
  { id: 'p-auto', name: 'auto', userId: 'u-alice', instanceId: 'box-a', archived: false, setupStatus: 'ready', kind: 'automation', automationHomeProjectId: null, workstreams: ['main'] },
  { id: 'p-run-a', name: 'run-a', userId: 'u-alice', instanceId: 'box-a', archived: false, setupStatus: 'ready', kind: 'automation-checkout', automationHomeProjectId: 'p-auto', workstreams: ['main'] },
  { id: 'p-run-b', name: 'run-b', userId: 'u-alice', instanceId: 'box-b', archived: false, setupStatus: 'ready', kind: 'automation-checkout', automationHomeProjectId: 'p-auto', workstreams: ['main'] },
];
const shares = [
  { projectId: 'p-myproj', userId: 'u-bob' }, { projectId: 'p-old', userId: 'u-bob' }, { projectId: 'p-auto', userId: 'u-bob' },
];
vi.mock('../db', () => ({
  prisma: {
    project: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const p = projects.find(x => x.id === where.id);
        return p ? { ...p, user: { id: p.userId, unixUsername: 'alice' }, workstreams: p.workstreams.map(name => ({ name, askThread: name.startsWith('ask-') ? { id: name.slice(4) } : null })) } : null;
      }),
      // The home project a run checkout names (services/sessionAccess.ts projectSessionAccess).
      findFirst: vi.fn(async ({ where }: { where: { id: string; archived?: boolean; userId?: string; kind?: string } }) => {
        const p = projects.find(x => x.id === where.id);
        if (!p || (where.archived === false && p.archived) || (where.userId && p.userId !== where.userId) || (where.kind && p.kind !== where.kind)) return null;
        return { id: p.id, instanceId: p.instanceId };
      }),
    },
    projectShare: {
      findUnique: vi.fn(async ({ where }: { where: { projectId_userId: { projectId: string; userId: string } } }) =>
        shares.find(s => s.projectId === where.projectId_userId.projectId && s.userId === where.projectId_userId.userId) ?? null),
    },
  },
}));

const { askChatPaneRefusal, legalSessions, isSessionRole, isOnCallerHost, parseReviewSlot, projectSessionAccess, terminalSessionAccess, SESSION_ROLES } = await import('./sessionAccess');
const { MAX_REVIEW_SLOTS, MAX_TERMINAL_SLOTS } = await import('./tmux');
const { prisma } = await import('../db');

describe('projectSessionAccess with an already-read project (routes/chat.ts chatRowsFor)', () => {
  // ACCESS_PROJECT_SELECT's shape, as chatRowsFor reads it.
  const loaded = {
    id: 'p-myproj', archived: false, userId: 'u-alice', name: 'myproj', instanceId: 'box-a', setupStatus: 'ready',
    user: { unixUsername: 'alice' },
    workstreams: [{ name: 'main', askThread: null }, { name: 'ask-thread0001', askThread: { id: 'thread0001' } }],
  };

  it('answers from the row it was given, without reading the project again', async () => {
    vi.mocked(prisma.project.findUnique).mockClear();
    const forPane = await projectSessionAccess('u-alice', 'p-myproj', loaded);
    expect(forPane('agent', 'main')).toMatchObject({ isOwner: true, session: 'alice-myproj-agent' });
    expect(forPane('agent', 'ask-thread0001').askChat).toBe(true);
    expect(vi.mocked(prisma.project.findUnique)).not.toHaveBeenCalled();
  });

  it('refuses a project the caller read as missing, with no read of its own', async () => {
    vi.mocked(prisma.project.findUnique).mockClear();
    await expect(projectSessionAccess('u-alice', 'p-missing', null)).rejects.toMatchObject({ status: 404 });
    expect(vi.mocked(prisma.project.findUnique)).not.toHaveBeenCalled();
  });

  it('keeps the owner-or-share check: a stranger with the row is refused', async () => {
    await expect(projectSessionAccess('u-carol', 'p-myproj', loaded)).rejects.toMatchObject({ status: 404 });
  });
});

// Cursor Security on #2432: a managed run checkout (kind automation-checkout) hangs off its automation's home
// project, whose sharee may reach it only where it runs on the home project's own box. Placement can put a run
// on any other box the owner has, whose ctrl and agent panes are ordinary shells running as that owner.
describe("a managed run checkout and its home project's share", () => {
  it("lets the home project's sharee reach a checkout on the home project's own box", async () => {
    const forPane = await projectSessionAccess('u-bob', 'p-run-a');
    expect(forPane('agent', 'main')).toMatchObject({ isOwner: false, host: { userId: 'u-alice', instanceId: 'box-a' } });
  });

  it("refuses the sharee a checkout placed on another of the owner's boxes", async () => {
    await expect(projectSessionAccess('u-bob', 'p-run-b')).rejects.toMatchObject({ status: 404, message: 'Project not found' });
    expect(await terminalSessionAccess('u-bob', 'p-run-b', 'alice-run-b-ctrl')).toEqual({ refusal: 'session forbidden' });
  });

  it('still lets the owner reach either checkout', async () => {
    expect((await projectSessionAccess('u-alice', 'p-run-a'))('agent', 'main').isOwner).toBe(true);
    expect((await projectSessionAccess('u-alice', 'p-run-b'))('agent', 'main').isOwner).toBe(true);
  });
});

describe('legalSessions', () => {
  it('builds every role for main, collapsing the workstream segment', () => {
    expect(legalSessions('alice', 'termag', ['main'])).toEqual([
      'alice-termag-agent', 'alice-termag-ctrl', 'alice-termag-data', 'alice-termag-data-ctrl', 'alice-termag-review',
      // Review slots 2..8.
      'alice-termag-review-2', 'alice-termag-review-3', 'alice-termag-review-4', 'alice-termag-review-5',
      'alice-termag-review-6', 'alice-termag-review-7', 'alice-termag-review-8',
      // Terminal slots 2..8; slot 1 is the ctrl pane itself.
      'alice-termag-ctrl-2', 'alice-termag-ctrl-3', 'alice-termag-ctrl-4', 'alice-termag-ctrl-5',
      'alice-termag-ctrl-6', 'alice-termag-ctrl-7', 'alice-termag-ctrl-8',
    ]);
  });
  it('threads non-main workstreams through the name', () => {
    expect(legalSessions('alice', 'termag', ['feature'])).toContain('alice-termag-feature-agent');
    expect(legalSessions('alice', 'termag', ['feature'])).toContain('alice-termag-feature-data-ctrl');
  });
  it('defaults to main when a project has no workstreams', () => {
    expect(legalSessions('alice', 'termag', [])).toEqual(legalSessions('alice', 'termag', ['main']));
  });
  it('covers all workstreams × roles', () => {
    expect(legalSessions('alice', 'p', ['main', 'a', 'b']))
      .toHaveLength(3 * (SESSION_ROLES.length + MAX_REVIEW_SLOTS - 1 + MAX_TERMINAL_SLOTS - 1));
  });
  it('handles hyphenated project and workstream names verbatim', () => {
    expect(legalSessions('alice', 'ic-sample-app', ['small-fixes']))
      .toContain('alice-ic-sample-app-small-fixes-agent');
  });
});

describe('isSessionRole', () => {
  it('accepts the four roles and rejects anything else', () => {
    for (const r of SESSION_ROLES) expect(isSessionRole(r)).toBe(true);
    expect(isSessionRole('shell')).toBe(false);
    expect(isSessionRole('')).toBe(false);
    expect(isSessionRole(undefined)).toBe(false);
  });
});

describe('isOnCallerHost', () => {
  it('matches a box token to projects on that box only', () => {
    expect(isOnCallerHost('box-1', 'box-1')).toBe(true);
    expect(isOnCallerHost('box-2', 'box-1')).toBe(false);
    expect(isOnCallerHost(null, 'box-1')).toBe(false);
  });
  it('matches a per-user token to box-less projects', () => {
    expect(isOnCallerHost(null, null)).toBe(true);
    expect(isOnCallerHost('box-1', null)).toBe(false);
  });
  it('is false for a browser session, which has no host', () => {
    expect(isOnCallerHost(null, undefined)).toBe(false);
    expect(isOnCallerHost('box-1', undefined)).toBe(false);
  });
});

describe('review slots', () => {
  it('attaches every review slot of a workstream, and no slot past the last', async () => {
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-review-3')).toMatchObject({ role: 'review', slot: 3, session: 'alice-myproj-review-3' });
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-review')).toMatchObject({ role: 'review', slot: 1 });
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-feature-review-8', 'feature')).toMatchObject({ slot: 8 });
    for (const target of ['alice-myproj-review-9', 'alice-myproj-review-1', 'alice-myproj-review-02', 'alice-myproj-review-']) {
      expect(await terminalSessionAccess('u-bob', 'p-myproj', target)).toEqual({ refusal: 'session/project mismatch' });
    }
  });
  it('attaches every terminal slot of a workstream, and no slot past the last', async () => {
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-ctrl-3')).toMatchObject({ role: 'ctrl', slot: 3, session: 'alice-myproj-ctrl-3' });
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-ctrl')).toMatchObject({ role: 'ctrl', slot: 1 });
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-feature-ctrl-8', 'feature')).toMatchObject({ slot: 8 });
    for (const target of ['alice-myproj-ctrl-9', 'alice-myproj-ctrl-02']) {
      expect(await terminalSessionAccess('u-bob', 'p-myproj', target)).toEqual({ refusal: 'session/project mismatch' });
    }
  });
  it('builds a slot only for the slotted roles, and only 1 to their max', async () => {
    const forPane = await projectSessionAccess('u-alice', 'p-myproj');
    expect(forPane('review', 'main', 2)).toMatchObject({ session: 'alice-myproj-review-2', slot: 2 });
    expect(forPane('review', 'main')).toMatchObject({ session: 'alice-myproj-review', slot: 1 });
    expect(forPane('agent', 'main')).toMatchObject({ slot: null });
    expect(forPane('ctrl', 'main', 2)).toMatchObject({ session: 'alice-myproj-ctrl-2', slot: 2 });
    expect(forPane('ctrl', 'main')).toMatchObject({ session: 'alice-myproj-ctrl', slot: 1 });
    expect(() => forPane('agent', 'main', 2)).toThrow(/only for the review and ctrl roles/);
    expect(() => forPane('review', 'main', 9)).toThrow(/slot must be 1 to 8/);
    expect(() => forPane('ctrl', 'main', 9)).toThrow(/slot must be 1 to 8/);
  });
  it('parses a slot from a request, absent being slot 1', () => {
    expect(parseReviewSlot(undefined)).toEqual({ ok: true, slot: 1 });
    expect(parseReviewSlot('4')).toEqual({ ok: true, slot: 4 });
    expect(parseReviewSlot(8)).toEqual({ ok: true, slot: 8 });
    for (const bad of [0, 9, '2.5', 'x', -1, 1.5]) expect(parseReviewSlot(bad).ok).toBe(false);
  });
});

describe('askChatPaneRefusal', () => {
  it("marks an ask thread's chat, which has no pane, and refuses pane reads of it with 409", async () => {
    const forPane = await projectSessionAccess('u-alice', 'p-myproj');
    const chat = forPane('agent', 'ask-thread0001');
    expect(chat).toMatchObject({ askChat: true, session: 'alice-myproj-ask-thread0001-agent' });
    expect(askChatPaneRefusal(chat)).toMatchObject({ status: 409, body: { code: 'ask_chat_no_pane' } });
    expect(askChatPaneRefusal(chat)!.body.error).toMatch(/ask-thread0001 is an ask thread's chat, which has no tmux pane/);
  });
  it('lets every other workstream through', async () => {
    const forPane = await projectSessionAccess('u-alice', 'p-myproj');
    for (const ws of ['main', 'feature']) {
      expect(forPane('agent', ws).askChat).toBe(false);
      expect(askChatPaneRefusal(forPane('agent', ws))).toBeNull();
    }
  });
});

describe('terminalSessionAccess', () => {
  it("lets a collaborator attach the shared project's own sessions", async () => {
    const access = await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-agent');
    expect(access).toMatchObject({ role: 'agent', workstream: 'main', isOwner: false, session: 'alice-myproj-agent' });
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-feature-data-ctrl', 'feature'))
      .toMatchObject({ role: 'data-ctrl', workstream: 'feature' });
  });

  it("refuses an attach to an ask thread's chat, whose session tmux never has", async () => {
    expect(await terminalSessionAccess('u-alice', 'p-myproj', 'alice-myproj-ask-thread0001-agent', 'ask-thread0001'))
      .toEqual({ refusal: 'ask chat has no pane' });
  });

  it("carries what the socket routes on: the owner, the box and the project's setup", async () => {
    expect(await terminalSessionAccess('u-alice', 'p-myproj', 'alice-myproj-ctrl')).toMatchObject({
      isOwner: true,
      host: { userId: 'u-alice', instanceId: 'box-a' },
      project: { id: 'p-myproj', userId: 'u-alice', ownerUsername: 'alice', instanceId: 'box-a', setupStatus: 'ready' },
    });
  });

  // `tmux attach-session -t alice-myproj-secret?ctrl` attaches
  // alice-myproj-secret-ctrl (fnmatch), and `-t alice-myproj-a` the only
  // session it prefixes (verified on tmux 3.4). The legacy branch parsed
  // project "myproj" out of the first and let Bob's share through.
  it('refuses a tmux pattern or prefix that would reach another project', async () => {
    for (const target of ['alice-myproj-secret?ctrl', 'alice-myproj-s*l', 'alice-myproj-[s]ecret-agent', 'alice-myproj-a', 'alice-myproj-secret-ctrl']) {
      expect(await terminalSessionAccess('u-bob', 'p-myproj', target)).toEqual({ refusal: 'session/project mismatch' });
    }
  });

  it("refuses a workstream the project does not have, which would rebuild another project's name", async () => {
    // myproj + workstream "secret" builds myproj-secret's main ctrl.
    expect(await terminalSessionAccess('u-bob', 'p-myproj', 'alice-myproj-secret-ctrl', 'secret'))
      .toEqual({ refusal: 'session/project mismatch' });
  });

  it('refuses a project the caller neither owns nor has a share on, an archived one and an unknown one', async () => {
    expect(await terminalSessionAccess('u-bob', 'p-secret', 'alice-myproj-secret-ctrl')).toEqual({ refusal: 'session forbidden' });
    expect(await terminalSessionAccess('u-bob', 'p-old', 'alice-old-agent')).toEqual({ refusal: 'session forbidden' });
    expect(await terminalSessionAccess('u-bob', 'p-none', 'alice-myproj-agent')).toEqual({ refusal: 'session forbidden' });
  });

  it("lets the owner attach that other project through its own id", async () => {
    expect(await terminalSessionAccess('u-alice', 'p-secret', 'alice-myproj-secret-ctrl')).toMatchObject({ role: 'ctrl', isOwner: true });
  });
});
