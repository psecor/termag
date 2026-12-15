import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Multiplayer chat's member access. Alice owns myproj (chats main, feature
// and an ask's chat); Bob has a project share; Sammy joined Alice's feature chat; Lee was invited and never
// answered; Pat was removed. chat-multiplayer-enabled is read for Alice, the chat's owner.
const project = {
  id: 'p-myproj', name: 'myproj', userId: 'u-alice', instanceId: 'box-a', archived: false, setupStatus: 'ready',
  automationHomeProjectId: null as string | null, user: { unixUsername: 'alice' },
  workstreams: [{ name: 'main', askThread: null }, { name: 'feature', askThread: null }, { name: 'ask-t1', askThread: { id: 't1' } }],
};
const members = [
  { id: 'm-sammy', projectId: 'p-myproj', userId: 'u-sammy', status: 'joined', scope: 'chat', canApprove: true, ws: 'feature' },
  { id: 'm-lee', projectId: 'p-myproj', userId: 'u-lee', status: 'invited', scope: 'chat', canApprove: false, ws: 'feature' },
  { id: 'm-pat', projectId: 'p-myproj', userId: 'u-pat', status: 'removed', scope: 'chat', canApprove: false, ws: 'feature' },
];
const flag = { on: true };
let loadedProject: typeof project | null = project;

vi.mock('../db', () => ({
  prisma: {
    project: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (loadedProject && where.id === loadedProject.id ? loadedProject : null)),
      findFirst: vi.fn(async () => null),
    },
    projectShare: {
      findUnique: vi.fn(async ({ where }: { where: { projectId_userId: { projectId: string; userId: string } } }) =>
        where.projectId_userId.userId === 'u-bob' && where.projectId_userId.projectId === 'p-myproj' ? { projectId: 'p-myproj', userId: 'u-bob' } : null),
    },
    // Only what chatSessionAccess's query asks: joined, chat-scoped rows of this person on this project.
    chatMember: {
      findMany: vi.fn(async ({ where }: { where: { projectId: string; userId: string; status: string; scope: string } }) =>
        members
          .filter(m => m.projectId === where.projectId && m.userId === where.userId && m.status === where.status && m.scope === where.scope)
          .map(m => ({ id: m.id, canApprove: m.canApprove, workstream: { id: `ws-${m.ws}`, name: m.ws } }))),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, googleEmail: `${where.id}@example.com`, displayName: where.id, unixUsername: 'alice', defaultAgentProvider: 'claude', earlyAccess: false, earlyAccessOff: false })),
    },
  },
}));
vi.mock('./chatMembers', async importOriginal => ({
  ...await importOriginal<typeof import('./chatMembers')>(),
  chatMultiplayerOn: vi.fn(async () => flag.on),
}));

const { chatSessionAccess } = await import('./chatMemberAccess');
const { projectSessionAccess, terminalSessionAccess } = await import('./sessionAccess');
const { chatMultiplayerOn } = await import('./chatMembers');

beforeEach(() => {
  flag.on = true;
  loadedProject = { ...project };
  vi.mocked(chatMultiplayerOn).mockClear();
});

describe('chatSessionAccess', () => {
  it('lets a joined member reach the chat they joined, as a non-owner, with their switches', async () => {
    const forPane = await chatSessionAccess('u-sammy', 'p-myproj');
    expect(forPane('agent', 'feature')).toMatchObject({
      isOwner: false, askChat: false, role: 'agent', workstream: 'feature', slot: null,
      session: 'alice-myproj-feature-agent', host: { userId: 'u-alice', instanceId: 'box-a' },
      chatMember: { memberId: 'm-sammy', workstreamId: 'ws-feature', canApprove: true },
    });
  });

  it("reads the flag for the chat's owner, not the member", async () => {
    await chatSessionAccess('u-sammy', 'p-myproj');
    expect(vi.mocked(chatMultiplayerOn).mock.calls[0]?.[0]).toMatchObject({ id: 'u-alice' });
  });

  it('refuses the member any other chat of the project, and every pane that is not the chat', async () => {
    const forPane = await chatSessionAccess('u-sammy', 'p-myproj');
    for (const ws of ['main', 'ask-t1', 'missing']) expect(() => forPane('agent', ws)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => forPane('agent')).toThrow(expect.objectContaining({ status: 404 }));
    for (const role of ['ctrl', 'review', 'data']) expect(() => forPane(role, 'feature')).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => forPane('agent', 'feature', 1)).toThrow(expect.objectContaining({ status: 404 }));
  });

  it('refuses everyone in once the flag is off for the owner', async () => {
    flag.on = false;
    await expect(chatSessionAccess('u-sammy', 'p-myproj')).rejects.toMatchObject({ status: 404, message: 'Project not found' });
  });

  it('refuses an invite not yet accepted, a removed member, and a stranger', async () => {
    for (const who of ['u-lee', 'u-pat', 'u-carol']) {
      await expect(chatSessionAccess(who, 'p-myproj')).rejects.toMatchObject({ status: 404, message: 'Project not found' });
    }
  });

  it('refuses a member on an archived project or an automation run checkout', async () => {
    loadedProject = { ...project, archived: true };
    await expect(chatSessionAccess('u-sammy', 'p-myproj')).rejects.toMatchObject({ status: 404 });
    loadedProject = { ...project, automationHomeProjectId: 'p-auto' };
    await expect(chatSessionAccess('u-sammy', 'p-myproj')).rejects.toMatchObject({ status: 404 });
  });

  it('answers the owner and a share exactly as projectSessionAccess does, without reading members', async () => {
    const { prisma } = await import('../db');
    vi.mocked(prisma.chatMember.findMany).mockClear();
    expect((await chatSessionAccess('u-alice', 'p-myproj'))('agent', 'main')).toMatchObject({ isOwner: true });
    const bob = (await chatSessionAccess('u-bob', 'p-myproj'))('review', 'main', 1);
    expect(bob).toMatchObject({ isOwner: false });
    expect(bob.chatMember).toBeUndefined();
    expect(vi.mocked(prisma.chatMember.findMany)).not.toHaveBeenCalled();
  });

  it('takes an already-read project row, and a missing one stays missing', async () => {
    await expect(chatSessionAccess('u-sammy', 'p-myproj', null)).rejects.toMatchObject({ status: 404 });
  });
});

describe('every other access check still refuses a member', () => {
  it('projectSessionAccess (the terminal socket, panes, handoff, trust, approvals)', async () => {
    await expect(projectSessionAccess('u-sammy', 'p-myproj')).rejects.toMatchObject({ status: 404 });
  });

  it('terminalSessionAccess', async () => {
    expect(await terminalSessionAccess('u-sammy', 'p-myproj', 'alice-myproj-feature-agent', 'feature')).toEqual({ refusal: expect.any(String) });
  });
});

// routes/chat.ts opts a route in to members by passing MEMBERS; nothing else may. A new chat route stays
// owner-or-share until someone adds it here on purpose (Routes a member may use).
describe('the chat routes a member may use', () => {
  const MEMBER_ROUTES = [
    'chatApprovalFor', 'chatFilePutFor', 'chatHistoryFor', 'chatInterruptFor', 'chatHistoryBeforeFor', 'chatStatusFor', 'chatSubagentFor',
    'chatToolResultFor', 'heldChatFor', 'holdIfContinuing', 'holdUntilReady', 'sendChatMessage',
    // Not a route: held delivery's check that a member's held message may still start the box (PR 5).
    'memberMayWake',
  ].sort();

  it('are exactly the ones that read, send to and stop the chat', () => {
    const src = readFileSync(join(__dirname, '../routes/chat.ts'), 'utf8');
    const fns = [...src.matchAll(/^(?:export )?async function (\w+)\(/gm)].map(m => ({ name: m[1], at: m.index! }));
    const using = fns.filter((f, i) => {
      const body = src.slice(f.at, fns[i + 1]?.at ?? src.length);
      return /, MEMBERS\)|await chatSessionAccess\(/.test(body);
    }).map(f => f.name).sort();
    expect(using).toEqual(MEMBER_ROUTES);
  });
});
