// @vitest-environment jsdom
// New session's project list (useUserProjectList.ts) on a `projects` push: read again, each project's data the
// fresh one's, in the order already shown (Devin: a repository added in Project settings reaches Send).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProjectView } from '../services/api';
import { PROJECTS_PUSH_EVENT } from '../utils/workspacePush';

const list = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ userProjectsApi: { list } }));

import { refreshedInPlace, useUserProjectList } from './useUserProjectList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const view = (id: string, repos: string[] = []) =>
  ({ id, name: id, repos: repos.map(k => ({ repoKey: k, name: k, url: '', defaultBranch: 'main' })), archived: false, lastActiveAt: '', filesSpace: null, checkouts: [] }) as unknown as UserProjectView;

describe('refreshedInPlace', () => {
  it("keeps the order shown, takes each project's fresh data, drops one gone and puts a new one last", () => {
    const out = refreshedInPlace([view('a'), view('b', ['x/1']), view('c')], [view('d'), view('b', ['x/1', 'x/2']), view('a')]);
    expect(out.map(p => p.id)).toEqual(['a', 'b', 'd']);
    expect(out[1].repos.map(r => r.repoKey)).toEqual(['x/1', 'x/2']);
  });
});

describe('useUserProjectList on a projects push', () => {
  let root: Root;
  let host: HTMLDivElement;
  let shown: UserProjectView[] = [];
  let state = '';
  function Probe() { const s = useUserProjectList(true); shown = s.kind === 'ready' ? s.projects : []; state = s.kind; return null; }
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('settles a list still loading on a push, even when the push read fails (Bugbot)', async () => {
    let first: (v: UserProjectView[]) => void = () => {};
    list.mockReset().mockImplementationOnce(() => new Promise(r => { first = r; })).mockRejectedValueOnce(new Error('down'));
    await act(async () => { root.render(<Probe />); });
    await act(async () => { window.dispatchEvent(new Event(PROJECTS_PUSH_EVENT)); });
    await act(async () => { first([view('a')]); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(state).toBe('failed');
  });

  it("reads the list again, so a repository added elsewhere is the project's now, without reordering", async () => {
    list.mockReset().mockResolvedValueOnce([view('a', ['x/1']), view('b')]).mockResolvedValueOnce([view('b'), view('a', ['x/1', 'x/2'])]);
    await act(async () => { root.render(<Probe />); });
    expect(shown.map(p => p.id)).toEqual(['a', 'b']);
    await act(async () => { window.dispatchEvent(new Event(PROJECTS_PUSH_EVENT)); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(shown.map(p => p.id)).toEqual(['a', 'b']);
    expect(shown[0].repos.map(r => r.repoKey)).toEqual(['x/1', 'x/2']);
  });
});
