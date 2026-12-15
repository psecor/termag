// @vitest-environment jsdom
// A project's Members (TeamMembersDialog.tsx, T9): who is in it, adding by email (a member at once, else a
// team-project invite), removing, Leave, your own name for it, and Make team / Make personal.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamMember, TeamMembersView } from '../../services/api';

const mocks = vi.hoisted(() => ({
  view: null as unknown as TeamMembersView,
  list: [] as unknown[],
  reload: vi.fn(async () => {}),
  api: {
    members: vi.fn(), add: vi.fn(), setRole: vi.fn(), remove: vi.fn(), withdrawInvite: vi.fn(), nameForMe: vi.fn(),
    seen: vi.fn(), makeTeam: vi.fn(), makePersonal: vi.fn(),
  },
}));
// Settings › Projects has no chat data, only its own ProjectsDataProvider: the dialog reads that one too (Bugbot).
vi.mock('./simpleData', () => ({
  useSimpleDataIfAny: () => null,
  useProjectsDataIfAny: () => ({ userProjects: { list: mocks.list, reload: mocks.reload } }),
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'me' } }) }));
vi.mock('../../services/api', () => ({ teamProjectsApi: mocks.api }));

import { TeamMembersDialog } from './TeamMembersDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = (userId: string, role: TeamMember['role'], creator = false, name = 'Termag'): TeamMember => ({
  userId, email: `${userId}@x.test`, displayName: userId === 'me' ? 'Me' : userId, role, name, renamed: false, addedAt: '', addedById: null, creator,
});
const project = { id: 'up-1', name: 'Termag' };

let root: Root;
let host: HTMLDivElement;
let closed: number;
beforeEach(() => {
  mocks.view = { team: true, role: 'owner', members: [m('me', 'owner', true), m('bob', 'editor')], invites: [{ id: 'inv-1', email: 'new@x.test', role: 'viewer', addedAt: '' }], otherSpaceMembers: [] };
  mocks.list = [{ id: 'up-1', name: 'Termag', repos: [], archived: false, lastActiveAt: '', filesSpace: null, checkouts: [], role: 'owner', team: true }];
  mocks.reload.mockClear();
  for (const f of Object.values(mocks.api)) f.mockReset().mockResolvedValue({});
  mocks.api.members.mockImplementation(async () => mocks.view);
  closed = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const render = async () => { await act(async () => { root.render(<TeamMembersDialog project={project} onClose={() => { closed++; }} />); }); await flush(); };
const dialog = () => document.querySelector<HTMLElement>('.chat-ps-dialog')!;
const button = (text: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const rows = () => [...dialog().querySelectorAll('.chat-tm-row .chat-ps-row-title')].map(t => t.textContent);
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('TeamMembersDialog', () => {
  it('lists the members with their roles, and the pending team-project invites', async () => {
    await render();
    expect(rows()).toEqual(['Me (you)', 'bob', 'new@x.test']);
    expect(dialog().textContent).toContain('Invited · joins when they first sign in to termag');
    expect(button('Remove bob@x.test')).toBeTruthy();
    expect(button('Remove me@x.test')).toBeUndefined();
    expect(button('Withdraw the invite to new@x.test')).toBeTruthy();
  });

  it('adds someone by email at the role picked, and says an invite waits for their first sign-in', async () => {
    mocks.api.add.mockResolvedValue({ invite: { email: 'carol@x.test' } });
    await render();
    await type(dialog().querySelector<HTMLInputElement>('input[type="email"]')!, 'carol@x.test');
    await click(button('Add'));
    expect(mocks.api.add).toHaveBeenCalledWith('up-1', 'carol@x.test', 'editor');
    expect(dialog().textContent).toContain('carol@x.test joins Termag when they first sign in to termag.');
    expect(mocks.reload).toHaveBeenCalled();
  });

  it('asks before removing someone, then removes them', async () => {
    await render();
    await click(button('Remove bob@x.test'));
    expect(dialog().querySelector('h2')?.textContent).toBe('Remove bob from Termag?');
    await click(button('Remove'));
    expect(mocks.api.remove).toHaveBeenCalledWith('up-1', 'bob');
  });

  it("lets a member who isn't the last owner leave, after asking, and closes", async () => {
    mocks.view = { ...mocks.view, role: 'editor', members: [m('al', 'owner', true), m('me', 'editor')], invites: [] };
    await render();
    expect(dialog().querySelector('input[type="email"]')).toBeNull();
    await click(button('Leave…'));
    expect(dialog().textContent).toContain('Your automations in it pause');
    await click(button('Leave'));
    expect(mocks.api.remove).toHaveBeenCalledWith('up-1', 'me');
    expect(closed).toBe(1);
    // Not a member any more: its members aren't read again (a 404), only the projects (Bugbot).
    expect(mocks.api.members).toHaveBeenCalledTimes(1);
    expect(mocks.reload).toHaveBeenCalled();
  });

  it("keeps the last owner in while there are others, and Make personal off until they're alone", async () => {
    await render();
    expect(button('Leave…').disabled).toBe(true);
    expect(dialog().textContent).toContain('Make someone else an owner first');
    expect(button('Make personal…').disabled).toBe(true);
    expect(dialog().textContent).toContain('Remove the other members first');
  });

  it('makes it personal for its creator as its last member', async () => {
    mocks.view = { ...mocks.view, members: [m('me', 'owner', true)], invites: [] };
    await render();
    await click(button('Make personal…'));
    await click(button('Make personal'));
    expect(mocks.api.makePersonal).toHaveBeenCalledWith('up-1');
  });

  it('saves your own name for it', async () => {
    await render();
    const field = dialog().querySelector<HTMLInputElement>('section[aria-label="Your name for it"] input')!;
    expect(field.value).toBe('Termag');
    await type(field, 'My termag');
    await click(button('Save'));
    expect(mocks.api.nameForMe).toHaveBeenCalledWith('up-1', 'My termag');
  });

  it("keeps the saved name in the field until the members come back with it, and a failed projects reload isn't a failed rename (Bugbot)", async () => {
    await render();
    const field = () => dialog().querySelector<HTMLInputElement>('section[aria-label="Your name for it"] input')!;
    let resolve!: () => void;
    mocks.api.members.mockImplementationOnce(() => new Promise(r => { resolve = () => r({ ...mocks.view, members: [{ ...m('me', 'owner', true), name: 'My termag' }, m('bob', 'editor')] }); }));
    mocks.reload.mockRejectedValueOnce(new Error('offline'));
    await type(field(), 'My termag');
    await click(button('Save'));
    expect(field().value).toBe('My termag');
    await act(async () => { resolve(); });
    await flush();
    expect(field().value).toBe('My termag');
    expect(dialog().textContent).not.toContain("Couldn't rename it for you");
  });

  it("makes a personal project a team one, keeping its files' other people unless unticked", async () => {
    mocks.view = { team: false, role: 'owner', members: [m('me', 'owner', true)], invites: [], otherSpaceMembers: [
      { userId: 'dee', email: 'dee@x.test', displayName: 'Dee', role: 'viewer' }, { userId: 'eve', email: 'eve@x.test', displayName: 'Eve', role: 'editor' },
    ] };
    mocks.list = [{ ...(mocks.list[0] as object), team: false }];
    mocks.api.makeTeam.mockResolvedValue({ members: 2, invited: 0, removed: 1 });
    await render();
    expect(dialog().querySelector('input[type="email"]')).toBeNull();
    expect(button('Leave…')).toBeUndefined();
    await click(button('Make team project…'));
    const eve = [...dialog().querySelectorAll('label')].find(l => l.textContent?.includes('Eve'))!;
    await click(eve.querySelector('input')!);
    await click(button('Make team project'));
    expect(mocks.api.makeTeam).toHaveBeenCalledWith('up-1', ['dee']);
    expect(dialog().textContent).toContain('Termag is a team project with 2 members');
  });

  it("offers no Make team project for Scratch, which collects every session with no repository", async () => {
    mocks.view = { team: false, role: 'owner', members: [m('me', 'owner', true)], invites: [], otherSpaceMembers: [], scratch: true };
    mocks.list = [{ ...(mocks.list[0] as object), name: 'Notes', team: false, collectsRepoless: true }];
    await render();
    expect(button('Make team project…')).toBeUndefined();
  });

  it("offers Make team project for a project with no repository that isn't Scratch, as the server allows, whatever the owner calls it (Devin)", async () => {
    mocks.view = { team: false, role: 'owner', members: [m('me', 'owner', true)], invites: [], otherSpaceMembers: [], scratch: false };
    mocks.list = [{ ...(mocks.list[0] as object), name: 'Scratch', team: false, collectsRepoless: true }];
    await render();
    expect(button('Make team project…')).toBeDefined();
  });
});
