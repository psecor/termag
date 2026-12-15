// @vitest-environment jsdom
// Copy into Project files' dialog: it counts first, copies a page at a time with progress, can stop
// between pages, and says what was copied and skipped; a failure says so and can carry on.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ copyPlan: vi.fn(), copyTo: vi.fn(), sessionMovePlan: vi.fn(), moveSessions: vi.fn() }));
vi.mock('../../services/api', () => ({ spacesApi: { copyPlan: api.copyPlan, copyTo: api.copyTo, sessionMovePlan: api.sessionMovePlan, moveSessions: api.moveSessions } }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));

import { CopyIntoProjectFilesDialog } from './CopyIntoProjectFiles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let closed: number;
let copiedCalls: number;

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const text = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === label);
const page = (copied: number, skipped: Array<{ path: string; reason: 'exists' | 'too_large' | 'gone' }>, done: boolean, after: string) =>
  ({ copied, skipped, total: 5, done, after });

let movedCalls: number;

async function render(userProjectId?: string) {
  await act(async () => {
    root.render(<CopyIntoProjectFilesDialog from="termag-general" to="hbrook-termag" project="termag" userProjectId={userProjectId}
      onCopied={() => { copiedCalls++; }} onMoved={() => { movedCalls++; }} onClose={() => { closed++; }} />);
  });
  await settle();
}
const checkbox = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]');
const MOVE_PLAN = { sessions: 24, stay: { otherProjects: 12, automationRuns: 0, otherPeople: 0 }, memory: { files: 2, copy: 2, keptBoth: 0, same: 0 } };

beforeEach(() => {
  closed = 0;
  copiedCalls = 0;
  movedCalls = 0;
  api.copyPlan.mockReset();
  api.copyTo.mockReset();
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

describe('CopyIntoProjectFilesDialog', () => {
  it('counts, copies page by page to the end, and says what it copied and skipped', async () => {
    api.copyPlan.mockResolvedValue({ files: 5, bytes: 2048, existing: 1, memory: 0 });
    api.copyTo
      .mockResolvedValueOnce(page(2, [{ path: 'b.md', reason: 'exists' }], false, 'c.md'))
      .mockResolvedValueOnce(page(2, [], true, 'e.md'));
    await render();
    expect(api.copyPlan).toHaveBeenCalledWith('termag-general', 'hbrook-termag');
    expect(text()).toContain('Copy termag-general into Project files?');
    expect(text()).toContain('termag-general has 5 files (2.0 KiB).');
    expect(text()).toContain('1 file already at the same path in Project files is skipped, not replaced.');
    await act(async () => { button('Copy 4 files')!.click(); });
    await settle();
    expect(api.copyTo.mock.calls).toEqual([['termag-general', 'hbrook-termag', null], ['termag-general', 'hbrook-termag', 'c.md']]);
    expect(text()).toContain('Copied into Project files');
    expect(text()).toContain('Copied 4 files into Project files.');
    expect(text()).toContain('Skipped 1 file already there, not replaced: b.md.');
    expect(copiedCalls).toBe(2);
    await act(async () => { button('Done')!.click(); });
    expect(closed).toBe(1);
  });

  it("doesn't stop on a double-click's second press, and Stop after that stops between pages (Bugbot, #1947)", async () => {
    api.copyPlan.mockResolvedValue({ files: 300, bytes: 10, existing: 0, memory: 0 });
    let release: () => void = () => {};
    api.copyTo
      .mockImplementationOnce(() => new Promise(r => { release = () => r({ copied: 100, skipped: [], total: 300, done: false, after: 'f099' }); }))
      .mockResolvedValueOnce({ copied: 100, skipped: [], total: 300, done: false, after: 'f199' })
      .mockResolvedValueOnce({ copied: 100, skipped: [], total: 300, done: true, after: 'f299' });
    await render();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await act(async () => { button('Copy 300 files')!.click(); });
    // The double-click's second press lands on Stop, at once: ignored.
    await act(async () => { button('Stop')!.click(); });
    await act(async () => { release(); });
    await settle();
    expect(api.copyTo).toHaveBeenCalledTimes(3);
    expect(text()).toContain('Copied 300 files into Project files.');
    // A Stop pressed later does stop, between pages.
    api.copyTo.mockReset();
    api.copyTo
      .mockImplementationOnce(() => new Promise(r => { release = () => r({ copied: 100, skipped: [], total: 300, done: false, after: 'f099' }); }))
      .mockResolvedValueOnce({ copied: 0, skipped: [], total: 300, done: true, after: 'f299' });
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render();
    now.mockReturnValue(2_000);
    await act(async () => { button('Copy 300 files')!.click(); });
    now.mockReturnValue(3_000);
    await act(async () => { button('Stop')!.click(); });
    await act(async () => { release(); });
    await settle();
    expect(api.copyTo).toHaveBeenCalledTimes(1);
    expect(text()).toContain('The copy stopped');
    now.mockRestore();
  });

  it('offers nothing to copy when every file is already there', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 2, memory: 1 });
    await render();
    expect(text()).toContain('Every one is already in Project files, so there is nothing new to copy.');
    expect(text()).toContain("Agents' memory (.termag/) stays in termag-general.");
    expect(button('Copy')!.disabled).toBe(true);
  });

  it('says where a failed copy stopped, and Copy again carries on without copying twice', async () => {
    api.copyPlan.mockResolvedValue({ files: 5, bytes: 10, existing: 0, memory: 0 });
    api.copyTo
      .mockResolvedValueOnce(page(3, [], false, 'c.md'))
      .mockRejectedValueOnce({ response: { status: 413, data: { code: 'over_quota', error: 'full' } } });
    await render();
    await act(async () => { button('Copy 5 files')!.click(); });
    await settle();
    expect(text()).toContain('The copy stopped');
    expect(text()).toContain('Copied 3 files into Project files.');
    expect(text()).toContain('Project files has no room for them.');
    expect(text()).toContain("Copy again to carry on: what's already there is skipped, so nothing is copied twice.");
    // Copy again counts from what's known, not 0 of 0 (Bugbot, #1947): held mid-page to read it.
    let release: () => void = () => {};
    api.copyTo.mockImplementationOnce(() => new Promise(r => { release = () => r(page(0, [{ path: 'a.md', reason: 'exists' }, { path: 'b.md', reason: 'exists' }, { path: 'c.md', reason: 'exists' }], false, 'c.md')); }));
    api.copyTo.mockResolvedValueOnce(page(2, [], true, 'e.md'));
    await act(async () => { button('Copy again')!.click(); });
    expect(text()).toContain('Copying… 0 of 5');
    await act(async () => { release(); });
    await settle();
    expect(text()).toContain('Copied 2 files into Project files.');
    expect(text()).toContain('Skipped 3 files already there, not replaced: a.md, b.md and 1 more.');
  });

  it('says when it could not count', async () => {
    api.copyPlan.mockRejectedValue({ response: { status: 404, data: { code: 'project_files_disabled', error: 'Copying files between spaces is not on for you' } } });
    await render();
    expect(text()).toContain("Couldn't count termag-general's files: Copying files between spaces is not on for you");
    expect(button('Copy')!.disabled).toBe(true);
  });
});

describe('CopyIntoProjectFilesDialog moving the sessions along', () => {
  it("offers the project's sessions in that space, on by default, says what stays, and moves them once the files are copied", async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 0, memory: 2 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    const order: string[] = [];
    api.copyTo.mockImplementation(async () => { order.push('copy'); return page(2, [], true, 'b.md'); });
    api.moveSessions.mockImplementation(async () => { order.push('move'); return { moved: 24, memory: { copied: 2, keptBoth: 0, same: 0, skipped: [] } }; });
    await render('up1');
    expect(api.sessionMovePlan).toHaveBeenCalledWith('termag-general', 'hbrook-termag', 'up1');
    expect(text()).toContain("Also move termag's 24 sessions in termag-general to Project files, with their memory");
    expect(text()).toContain('12 sessions belong to other projects, so they stay in termag-general.');
    expect(checkbox()!.checked).toBe(true);
    // Its memory is copied with the sessions, so the plan's "memory stays" line goes while the option is on.
    expect(text()).not.toContain("Agents' memory (.termag/) stays");
    await act(async () => { checkbox()!.click(); });
    expect(text()).toContain("Agents' memory (.termag/) stays in termag-general.");
    await act(async () => { checkbox()!.click(); });
    await act(async () => { button('Copy 2 files, move 24 sessions')!.click(); });
    await settle();
    expect(order).toEqual(['copy', 'move']);
    expect(api.moveSessions).toHaveBeenCalledWith('termag-general', 'hbrook-termag', 'up1');
    expect(text()).toContain('Moved 24 sessions to Project files, and copied 2 memories from termag-general.');
    expect(movedCalls).toBe(1);
  });

  it('moves the sessions alone when every file is already there', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 2, memory: 0 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    api.moveSessions.mockResolvedValue({ moved: 24, memory: { copied: 0, keptBoth: 0, same: 2, skipped: [] } });
    await render('up1');
    await act(async () => { button('Move 24 sessions')!.click(); });
    await settle();
    expect(api.copyTo).not.toHaveBeenCalled();
    expect(text()).toContain('Moved into Project files');
  });

  it('moves nothing with the option off, and a stopped copy moves nothing either', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 0, memory: 0 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    api.copyTo.mockResolvedValue(page(2, [], true, 'b.md'));
    await render('up1');
    await act(async () => { checkbox()!.click(); });
    await act(async () => { button('Copy 2 files')!.click(); });
    await settle();
    expect(api.moveSessions).not.toHaveBeenCalled();
    act(() => { root.unmount(); });
    root = createRoot(host);
    api.copyTo.mockReset();
    api.copyTo.mockRejectedValue({ response: { status: 503, data: { error: 'Spaces storage is unavailable right now' } } });
    await render('up1');
    await act(async () => { button('Copy 2 files, move 24 sessions')!.click(); });
    await settle();
    expect(api.moveSessions).not.toHaveBeenCalled();
    expect(text()).toContain('The copy stopped');
  });

  it('a Stop during the last batch stops before the sessions move (Devin, #2050)', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 0, memory: 0 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    let release: () => void = () => {};
    api.copyTo.mockImplementationOnce(() => new Promise(r => { release = () => r(page(2, [], true, 'b.md')); }));
    await render('up1');
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await act(async () => { button('Copy 2 files, move 24 sessions')!.click(); });
    now.mockReturnValue(5_000);
    await act(async () => { button('Stop')!.click(); });
    await act(async () => { release(); });
    await settle();
    now.mockRestore();
    expect(api.moveSessions).not.toHaveBeenCalled();
    expect(text()).toContain('The copy stopped');
  });

  it('says which memories a move left out, and Copy again takes them (Devin, #2050)', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 2, memory: 1 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    api.moveSessions
      .mockResolvedValueOnce({ moved: 24, memory: { copied: 1, keptBoth: 0, same: 0, skipped: [{ path: '.termag/memory/a.md', reason: 'changed' }] } })
      .mockResolvedValueOnce({ moved: 0, memory: { copied: 1, keptBoth: 0, same: 1, skipped: [] } });
    await render('up1');
    await act(async () => { button('Move 24 sessions')!.click(); });
    await settle();
    expect(text()).toContain("1 memory from termag-general wasn't copied (changed while moving): memory/a.md. Move again to take it; nothing is copied twice.");
    expect(movedCalls).toBe(1);
    await act(async () => { button('Copy again')!.click(); });
    await settle();
    expect(api.moveSessions).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain("wasn't copied");
  });

  it('a retry for memories left out keeps the first move, and a failed one never says the sessions stayed (Bugbot, #2050)', async () => {
    api.copyPlan.mockResolvedValue({ files: 2, bytes: 10, existing: 2, memory: 1 });
    api.sessionMovePlan.mockResolvedValue(MOVE_PLAN);
    api.moveSessions
      .mockResolvedValueOnce({ moved: 24, memory: { copied: 1, keptBoth: 0, same: 0, skipped: [{ path: '.termag/memory/a.md', reason: 'changed' }] } })
      .mockRejectedValueOnce({ response: { status: 503, data: { error: 'Spaces storage is unavailable right now' } } })
      .mockResolvedValueOnce({ moved: 0, memory: { copied: 1, keptBoth: 0, same: 1, skipped: [] } });
    await render('up1');
    await act(async () => { button('Move 24 sessions')!.click(); });
    await settle();
    await act(async () => { button('Copy again')!.click(); });
    await settle();
    expect(text()).toContain("The sessions moved, but the memory left out didn't copy: Spaces storage is unavailable right now");
    expect(text()).not.toContain("The sessions didn't move");
    expect(text()).toContain('Moved 24 sessions to Project files, and copied 1 memory from termag-general.');
    await act(async () => { button('Copy again')!.click(); });
    await settle();
    // Only memory this time, nothing new in files: still a move, not "Nothing new to copy".
    expect(text()).toContain('Moved into Project files');
    expect(text()).toContain('Moved 24 sessions to Project files, and copied 2 memories from termag-general.');
  });

  it("offers nothing with none of the project's sessions there", async () => {
    api.copyPlan.mockResolvedValue({ files: 1, bytes: 1, existing: 0, memory: 0 });
    api.sessionMovePlan.mockResolvedValue({ ...MOVE_PLAN, sessions: 0 });
    await render('up1');
    expect(checkbox()).toBeNull();
    expect(button('Copy 1 file')).toBeDefined();
  });
});
