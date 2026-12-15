// @vitest-environment jsdom
// Use as Project files' confirm: what changes and what doesn't, who else can see the space, and a refusal
// said on the dialog, which stays open.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ members: vi.fn(), sessionMovePlan: vi.fn(), moveSessions: vi.fn() }));
vi.mock('../../services/api', () => ({ spacesApi: { members: api.members, sessionMovePlan: api.sessionMovePlan, moveSessions: api.moveSessions } }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'me' } }) }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));

import { UseAsProjectFilesDialog } from './UseAsProjectFiles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let closed: number;

const member = (userId: string, displayName: string) => ({ userId, displayName, email: `${userId}@example.com`, role: 'editor', addedAt: '' });
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const text = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === label)!;

let moved: number;

function render(onUse: () => Promise<void>, back = false, userProjectId?: string) {
  return act(async () => {
    root.render(<UseAsProjectFilesDialog space="termag-general" project="termag" replaced="hbrook-termag" back={back} userProjectId={userProjectId}
      onUse={onUse} onMoved={() => { moved++; }} onClose={() => { closed++; }} />);
  });
}
const checkbox = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]');
const PLAN = { sessions: 2, stay: { otherProjects: 0, automationRuns: 0, otherPeople: 0 }, memory: { files: 1, copy: 1, keptBoth: 0, same: 0 } };

beforeEach(() => {
  closed = 0;
  moved = 0;
  api.members.mockReset();
  api.sessionMovePlan.mockReset();
  api.moveSessions.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('UseAsProjectFilesDialog', () => {
  it('says what changes, that nothing moves, and who else can see the space; Use saves and closes', async () => {
    api.members.mockResolvedValue({ members: [member('me', 'Me'), member('a', 'Ana'), member('b', 'Bo')], invites: [] });
    const onUse = vi.fn(async () => {});
    await render(onUse);
    expect(text()).toContain('Use termag-general as Project files?');
    expect(text()).toContain("termag's new sessions, and what its agents save to Project files, go to termag-general, and Files opens on it.");
    expect(text()).toContain('No files move or are deleted: hbrook-termag keeps its files, under Other spaces, and Files offers it back.');
    await settle();
    expect(text()).toContain("termag-general is shared: Ana and Bo can see it, and what's saved there.");
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(closed).toBe(1);
  });

  it('says when only the person can see it, and words the switch back as a return', async () => {
    api.members.mockResolvedValue({ members: [member('me', 'Me')], invites: [] });
    await render(async () => {}, true);
    await settle();
    expect(text()).toContain('Switch Project files back to termag-general?');
    expect(text()).toContain('Only you can see termag-general.');
    expect(button('Switch back to termag-general')).toBeDefined();
  });

  it('says why a refusal left it, and stays open', async () => {
    api.members.mockRejectedValue(new Error('offline'));
    const onUse = vi.fn(async () => { throw { response: { status: 409, data: { code: 'space_in_use', error: 'in use' } } }; });
    await render(onUse);
    await settle();
    expect(text()).toContain("Couldn't check who can see termag-general.");
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(text()).toContain("That one is already a project's files or your My files.");
    expect(closed).toBe(0);
  });
});

describe('UseAsProjectFilesDialog moving the sessions along', () => {
  it("offers to move the project's sessions in the Project files it replaces, on by default, and moves them after the switch", async () => {
    api.members.mockResolvedValue({ members: [member('me', 'Me')], invites: [] });
    api.sessionMovePlan.mockResolvedValue(PLAN);
    api.moveSessions.mockResolvedValue({ moved: 2, memory: { copied: 1, keptBoth: 0, same: 0, skipped: [] } });
    const order: string[] = [];
    const onUse = vi.fn(async () => { order.push('use'); });
    api.moveSessions.mockImplementation(async () => { order.push('move'); return { moved: 2, memory: { copied: 1, keptBoth: 0, same: 0, skipped: [] } }; });
    await render(onUse, false, 'up1');
    await settle();
    expect(api.sessionMovePlan).toHaveBeenCalledWith('hbrook-termag', 'termag-general', 'up1');
    expect(text()).toContain("Also move termag's 2 sessions in hbrook-termag to Project files, with their memory");
    expect(checkbox()!.checked).toBe(true);
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(order).toEqual(['use', 'move']);
    expect(api.moveSessions).toHaveBeenCalledWith('hbrook-termag', 'termag-general', 'up1');
    expect(moved).toBe(1);
    expect(closed).toBe(1);
  });

  it('moves nothing with the option off', async () => {
    api.members.mockResolvedValue({ members: [], invites: [] });
    api.sessionMovePlan.mockResolvedValue(PLAN);
    const onUse = vi.fn(async () => {});
    await render(onUse, false, 'up1');
    await settle();
    await act(async () => { checkbox()!.click(); });
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(api.moveSessions).not.toHaveBeenCalled();
    expect(closed).toBe(1);
  });

  it('shows no option when the count is refused, and a failed move retries only the move', async () => {
    api.members.mockResolvedValue({ members: [], invites: [] });
    api.sessionMovePlan.mockRejectedValueOnce({ response: { status: 403 } });
    await render(async () => {}, false, 'up1');
    await settle();
    expect(checkbox()).toBeNull();
    act(() => { root.unmount(); });
    root = createRoot(host);
    api.sessionMovePlan.mockResolvedValue(PLAN);
    api.moveSessions.mockRejectedValueOnce({ response: { data: { error: 'Spaces storage is unavailable right now' } } })
      .mockResolvedValueOnce({ moved: 2, memory: { copied: 0, keptBoth: 0, same: 1, skipped: [] } });
    const onUse = vi.fn(async () => {});
    await render(onUse, false, 'up1');
    await settle();
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(text()).toContain("termag's Project files are now termag-general, but its sessions didn't move: Spaces storage is unavailable right now");
    expect(closed).toBe(0);
    await act(async () => { button('Move the sessions again').click(); });
    await settle();
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(api.moveSessions).toHaveBeenCalledTimes(2);
    expect(closed).toBe(1);
  });
});

describe('UseAsProjectFilesDialog after the switch (Bugbot, Devin, #2050)', () => {
  it('keeps naming the space it left, and stays open to say which memories a move left out', async () => {
    api.members.mockResolvedValue({ members: [], invites: [] });
    api.sessionMovePlan.mockResolvedValue(PLAN);
    api.moveSessions.mockResolvedValueOnce({ moved: 2, memory: { copied: 0, keptBoth: 0, same: 0, skipped: [{ path: '.termag/prompt.md', reason: 'changed' }] } })
      .mockResolvedValueOnce({ moved: 0, memory: { copied: 1, keptBoth: 0, same: 0, skipped: [] } });
    // The save reloads the project: `replaced` then names the new Project files.
    const onUse = vi.fn(async () => {
      await act(async () => {
        root.render(<UseAsProjectFilesDialog space="termag-general" project="termag" replaced="termag-general" userProjectId="up1"
          onUse={onUse} onMoved={() => { moved++; }} onClose={() => { closed++; }} />);
      });
    });
    await render(onUse, false, 'up1');
    await settle();
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    expect(text()).toContain('hbrook-termag keeps its files, under Other spaces');
    expect(text()).toContain("1 memory from hbrook-termag wasn't copied (changed while moving): prompt.md.");
    expect(closed).toBe(0);
    expect(moved).toBe(1);
    await act(async () => { button('Move the sessions again').click(); });
    await settle();
    expect(api.moveSessions.mock.calls).toEqual([['hbrook-termag', 'termag-general', 'up1'], ['hbrook-termag', 'termag-general', 'up1']]);
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(closed).toBe(1);
  });
});

describe('UseAsProjectFilesDialog retrying memories left out (Bugbot, #2050)', () => {
  it("keeps the first move's sessions, and a failed retry says only the memory didn't copy", async () => {
    api.members.mockResolvedValue({ members: [], invites: [] });
    api.sessionMovePlan.mockResolvedValue(PLAN);
    api.moveSessions.mockResolvedValueOnce({ moved: 2, memory: { copied: 0, keptBoth: 0, same: 0, skipped: [{ path: '.termag/prompt.md', reason: 'changed' }] } })
      .mockRejectedValueOnce({ response: { data: { error: 'offline' } } });
    await render(async () => {}, false, 'up1');
    await settle();
    await act(async () => { button('Use termag-general').click(); });
    await settle();
    await act(async () => { button('Move the sessions again').click(); });
    await settle();
    expect(text()).toContain("termag's sessions moved to termag-general, but the memory left out didn't copy: offline");
    expect(text()).toContain('Moved 2 sessions to Project files.');
  });
});
