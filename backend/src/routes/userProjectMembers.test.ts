// The member routes of a team project (routes/userProjectMembers.ts): who may reach each, what the flags gate,
// and that the service's refusals come out as they are. The service is mocked; its own tests run its rules.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const svc = vi.hoisted(() => {
  const ok = { ok: true as const };
  return {
    membersView: vi.fn(async (): Promise<unknown> => ({ ok: true, view: { team: true, role: 'owner', members: [], invites: [], otherSpaceMembers: [] } })),
    addMember: vi.fn(async (): Promise<unknown> => ({ ...ok, added: { kind: 'member', userId: 'bob', role: 'editor', name: 'Termag', changed: false } })),
    setMemberRole: vi.fn(async (): Promise<unknown> => ({ ...ok, role: 'viewer' })),
    removeMember: vi.fn(async (): Promise<unknown> => ({ ...ok, left: true, rehomed: { moved: 1, made: 0, paused: 0 } })),
    renameForSelf: vi.fn(async (): Promise<unknown> => ({ ...ok, name: 'Mine' })),
    removeInvite: vi.fn(async (): Promise<unknown> => ok),
    makeTeam: vi.fn(async (): Promise<unknown> => ({ ...ok, members: 1, invited: 0, removed: 0, joined: [] })),
    makePersonal: vi.fn(async (): Promise<unknown> => ({ ...ok, invitesWithdrawn: 0 })),
    teamProjectsEnabled: vi.fn(async () => true),
  };
});
vi.mock('../services/projectMembers', () => svc);
const flags = vi.hoisted(() => ({ userProjectsEnabled: vi.fn(async () => true) }));
vi.mock('../services/userProjects', () => flags);
const pushed = vi.hoisted(() => ({ notifyWorkspaceChange: vi.fn() }));
vi.mock('../services/workspaceEvents', () => pushed);
// A signed-in person, or none: what the real requireAuth does with a session.
vi.mock('../middleware/auth', () => ({
  requireAuth: (req: express.Request, res: express.Response, next: express.NextFunction) => (req.user ? next() : void res.status(401).json({ error: 'Unauthorized' })),
}));

const { mountMemberRoutes } = await import('./userProjectMembers');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.get('x-user');
    if (id) req.user = { id } as Express.User;
    next();
  });
  const router = Router();
  mountMemberRoutes(router);
  app.use('/api/user-projects', router);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/user-projects`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
  vi.clearAllMocks();
  svc.teamProjectsEnabled.mockResolvedValue(true);
  flags.userProjectsEnabled.mockResolvedValue(true);
});

async function call(method: string, path: string, body?: unknown, as: string | null = 'alice') {
  const res = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(as ? { 'x-user': as } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('the member routes', () => {
  it('answer 401 with no signed-in person: a box never changes who is a member', async () => {
    for (const [method, path] of [['GET', '/p1/members'], ['POST', '/p1/members'], ['PATCH', '/p1/members/bob'], ['PATCH', '/p1/members/me'], ['DELETE', '/p1/members/bob'], ['DELETE', '/p1/invites/i1'], ['POST', '/p1/make-team'], ['POST', '/p1/make-personal']] as const) {
      expect((await call(method, path, method === 'GET' ? undefined : {}, null)).status).toBe(401);
    }
    expect(Object.values(svc).flatMap(f => f.mock.calls)).toEqual([]);
  });

  it('read the view, add a member (201) or an invite, change a role, remove, withdraw an invite, and convert', async () => {
    expect(await call('GET', '/p1/members')).toMatchObject({ status: 200, body: { team: true } });
    expect(svc.membersView).toHaveBeenCalledWith('p1', 'alice');
    expect(await call('POST', '/p1/members', { email: 'bob@example.com', role: 'editor' })).toMatchObject({ status: 201, body: { member: { userId: 'bob' } } });
    expect(svc.addMember).toHaveBeenCalledWith('p1', 'alice', { email: 'bob@example.com', role: 'editor' }, expect.anything());
    svc.addMember.mockResolvedValueOnce({ ok: true, added: { kind: 'invite', id: 'i1', email: 'x@example.com', role: 'viewer' } });
    expect(await call('POST', '/p1/members', { email: 'x@example.com', role: 'viewer' })).toMatchObject({ status: 201, body: { invite: { id: 'i1' } } });
    expect(await call('PATCH', '/p1/members/bob', { role: 'viewer' })).toMatchObject({ status: 200, body: { ok: true, role: 'viewer' } });
    expect(svc.setMemberRole).toHaveBeenCalledWith('p1', 'alice', 'bob', 'viewer', expect.anything());
    expect(await call('DELETE', '/p1/members/bob')).toMatchObject({ status: 200, body: { ok: true, left: true } });
    expect(await call('DELETE', '/p1/invites/i1')).toMatchObject({ status: 200 });
    expect(svc.removeInvite).toHaveBeenCalledWith('p1', 'alice', 'i1');
    expect(await call('POST', '/p1/make-team', { keep: ['bob'] })).toMatchObject({ status: 200, body: { members: 1 } });
    expect(svc.makeTeam).toHaveBeenCalledWith('p1', 'alice', ['bob'], expect.anything());
    expect(await call('POST', '/p1/make-personal')).toMatchObject({ status: 200, body: { invitesWithdrawn: 0 } });
    expect(svc.makePersonal).toHaveBeenCalledWith('p1', 'alice');
  });

  it("send `members/me` to the caller's own name, not to a member called me", async () => {
    expect(await call('PATCH', '/p1/members/me', { name: 'Mine' })).toMatchObject({ status: 200, body: { ok: true, name: 'Mine' } });
    expect(svc.renameForSelf).toHaveBeenCalledWith('p1', 'alice', 'Mine');
    expect(svc.setMemberRole).not.toHaveBeenCalled();
  });

  it("answer the service's refusals as they are, with the clash's project", async () => {
    svc.addMember.mockResolvedValueOnce({ ok: false, status: 400, code: 'last_owner', error: 'A project needs at least one owner' });
    expect(await call('POST', '/p1/members', { email: 'a@example.com', role: 'viewer' })).toEqual({ status: 400, body: { code: 'last_owner', error: 'A project needs at least one owner' } });
    svc.renameForSelf.mockResolvedValueOnce({ ok: false, status: 409, code: 'user_project_name_taken', error: 'taken', projectId: 'p2', archived: false });
    expect(await call('PATCH', '/p1/members/me', { name: 'x' })).toEqual({ status: 409, body: { code: 'user_project_name_taken', error: 'taken', projectId: 'p2', archived: false } });
    svc.membersView.mockResolvedValueOnce({ ok: false, status: 404, code: 'user_project_not_found', error: 'No such project' });
    expect((await call('GET', '/nope/members')).status).toBe(404);
  });

  it('turn member changes and conversion off without agent-processes-enabled, and leave reading, leaving and naming it on', async () => {
    svc.teamProjectsEnabled.mockResolvedValue(false);
    const gated = [
      await call('POST', '/p1/members', { email: 'a@example.com', role: 'viewer' }),
      await call('PATCH', '/p1/members/bob', { role: 'viewer' }),
      await call('DELETE', '/p1/members/bob'),
      await call('DELETE', '/p1/invites/i1'),
      await call('POST', '/p1/make-team'),
      await call('POST', '/p1/make-personal'),
    ];
    for (const r of gated) expect(r).toMatchObject({ status: 404, body: { code: 'team_projects_disabled' } });
    expect(svc.addMember).not.toHaveBeenCalled();
    expect(svc.removeMember).not.toHaveBeenCalled();
    expect(svc.makeTeam).not.toHaveBeenCalled();
    // Access doesn't depend on it: a member without it still reads, names it for themselves and leaves.
    expect((await call('GET', '/p1/members')).status).toBe(200);
    expect((await call('PATCH', '/p1/members/me', { name: 'Mine' })).status).toBe(200);
    expect(await call('DELETE', '/p1/members/alice')).toMatchObject({ status: 200, body: { left: true } });
    expect(svc.removeMember).toHaveBeenCalledWith('p1', 'alice', 'alice', expect.anything());
  });

  it('are off without user-projects-enabled, and tell the people changed to read their projects again', async () => {
    flags.userProjectsEnabled.mockResolvedValue(false);
    expect(await call('GET', '/p1/members')).toMatchObject({ status: 404, body: { code: 'user_projects_disabled' } });
    flags.userProjectsEnabled.mockResolvedValue(true);
    await call('DELETE', '/p1/members/bob');
    expect(pushed.notifyWorkspaceChange).toHaveBeenCalledWith('bob', 'projects');
    expect(pushed.notifyWorkspaceChange).toHaveBeenCalledWith('alice', 'projects');
  });

  it('tell everyone make team brought in from its Project files to read their projects again, not only the caller', async () => {
    svc.makeTeam.mockResolvedValueOnce({ ok: true, members: 3, invited: 0, removed: 0, joined: ['bob', 'carol'] });
    expect(await call('POST', '/p1/make-team')).toEqual({ status: 200, body: { ok: true, members: 3, invited: 0, removed: 0 } });
    expect(pushed.notifyWorkspaceChange.mock.calls.map(c => c[0]).sort()).toEqual(['alice', 'bob', 'carol']);
  });

  it('answer 500 when the service throws, without its message', async () => {
    svc.makeTeam.mockRejectedValueOnce(new Error('connection reset'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await call('POST', '/p1/make-team')).toEqual({ status: 500, body: { error: 'Failed to make the project a team project' } });
    } finally {
      warn.mockRestore();
    }
  });
});
