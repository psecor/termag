// @vitest-environment jsdom
// New session with no projects at all (FirstProject.tsx): the two ways to start, each opening New project's
// dialog on that choice; nothing where the dialog isn't.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstProject } from './FirstProject';
import { NewProjectContext, type OpenNewProject } from './NewProjectHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('button')];

describe('FirstProject', () => {
  it('says what a project is and opens New project on Repositories or No repository', async () => {
    const opened: OpenNewProject[] = [];
    const onCreated = vi.fn();
    await act(async () => { root.render(<NewProjectContext.Provider value={o => { opened.push(o ?? {}); }}><FirstProject onCreated={onCreated} /></NewProjectContext.Provider>); });
    expect(host.querySelector('h2')?.textContent).toBe('Start your first project');
    expect(buttons().map(b => b.querySelector('.chat-first-project-start-title')?.textContent)).toEqual(['From a repository', 'No repository']);
    await act(async () => { buttons()[0].click(); });
    await act(async () => { buttons()[1].click(); });
    expect(opened.map(o => o.kind)).toEqual(['repos', 'empty']);
    expect(opened[0].onCreated).toBe(onCreated);
  });

  it('renders nothing where New project has no dialog', async () => {
    await act(async () => { root.render(<FirstProject onCreated={vi.fn()} />); });
    expect(host.innerHTML).toBe('');
  });
});
