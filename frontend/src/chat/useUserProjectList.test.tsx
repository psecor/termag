// @vitest-environment jsdom
// New session's project list (useUserProjectList.ts): read once, and a project New project's dialog announces
// (USER_PROJECT_MADE_EVENT) listed at once, first, so a New session already open can pick it (Bugbot).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProjectView } from '../services/api';

const list = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ userProjectsApi: { list } }));

import { USER_PROJECT_MADE_EVENT, useUserProjectList } from './useUserProjectList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const view = (id: string, name: string) => ({ id, name, repos: [], archived: false, lastActiveAt: '', filesSpace: null, checkouts: [] }) as unknown as UserProjectView;

let root: Root;
let host: HTMLDivElement;
let names: string[] | string;
function Probe({ active }: { active: boolean }) {
  const s = useUserProjectList(active);
  names = s.kind === 'ready' ? s.projects.map(p => p.name) : s.kind;
  return null;
}
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); list.mockReset().mockResolvedValue([view('a', 'termag')]); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('useUserProjectList', () => {
  it('lists a project the dialog announces at once, first', async () => {
    await act(async () => { root.render(<Probe active />); });
    expect(names).toEqual(['termag']);
    await act(async () => { window.dispatchEvent(new CustomEvent(USER_PROJECT_MADE_EVENT, { detail: view('b', 'Relay streaming') })); });
    expect(names).toEqual(['Relay streaming', 'termag']);
  });

  it('reads the list again when a project is announced while the first read is still out, keeping the rest (Bugbot)', async () => {
    let answer: (v: UserProjectView[]) => void = () => {};
    list.mockReset().mockImplementationOnce(() => new Promise(r => { answer = r; })).mockResolvedValueOnce([view('b', 'Relay streaming'), view('a', 'termag')]);
    await act(async () => { root.render(<Probe active />); });
    expect(names).toBe('loading');
    await act(async () => { window.dispatchEvent(new CustomEvent(USER_PROJECT_MADE_EVENT, { detail: view('b', 'Relay streaming') })); });
    await act(async () => { answer([view('a', 'termag')]); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(names).toEqual(['Relay streaming', 'termag']);
  });

  it('ignores the announcement while off', async () => {
    await act(async () => { root.render(<Probe active={false} />); });
    await act(async () => { window.dispatchEvent(new CustomEvent(USER_PROJECT_MADE_EVENT, { detail: view('b', 'Relay streaming') })); });
    expect(names).toBe('loading');
  });
});
