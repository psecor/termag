// @vitest-environment jsdom
// Keep as a session: the button keeps an agent's chat as a session of its own, or puts it
// back among its session's agents, and reads the projects again so every list moves it at once.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const keepAgent = vi.hoisted(() => vi.fn());
const reloadProjects = vi.hoisted(() => vi.fn(async () => {}));
const data = vi.hoisted(() => ({ rows: [] as Array<{ key: string; keptAsSession?: boolean }>, items: { open: vi.fn() } }));
vi.mock('../../services/api', () => ({ chatApi: { keepAgent } }));
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ reloadProjects }) }));
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => data }));

import { KeepAsSessionButton, useKeptAsSession } from './KeepAsSession';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  keepAgent.mockReset();
  reloadProjects.mockClear();
  data.items.open.mockClear();
  data.rows = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const chat = { projectId: 'p2', workstream: 'ask-t1' };
const button = () => host.querySelector('button')!;

describe('KeepAsSessionButton', () => {
  it('keeps the agent, gives it a tab without leaving this chat, and reads the projects again', async () => {
    keepAgent.mockResolvedValue({ workstream: 'ask-t1', keptAsSessionAt: '2026-11-24T18:00:00.000Z' });
    act(() => root.render(<KeepAsSessionButton chat={chat} kept={false} />));
    expect(button().textContent).toBe('Keep as a session');
    await act(async () => { button().click(); });
    expect(keepAgent).toHaveBeenCalledWith('p2', 'ask-t1', true);
    // The tabs view lists open tabs only: the tab already showing it, else a new one, not made active.
    expect(data.items.open).toHaveBeenCalledWith({ kind: 'chat', projectId: 'p2', workstream: 'ask-t1' }, null);
    expect(reloadProjects).toHaveBeenCalled();
  });

  it('puts a kept one back, and says so when that fails', async () => {
    keepAgent.mockRejectedValue(new Error('box is down'));
    act(() => root.render(<KeepAsSessionButton chat={chat} kept />));
    expect(button().textContent).toBe('Back to agents');
    await act(async () => { button().click(); });
    expect(keepAgent).toHaveBeenCalledWith('p2', 'ask-t1', false);
    expect(reloadProjects).not.toHaveBeenCalled();
    expect(data.items.open).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe('useKeptAsSession', () => {
  function Probe({ of }: { of: typeof chat | null }) {
    const kept = useKeptAsSession(of);
    return <span>{String(kept)}</span>;
  }
  it("reads the sidebar's row: kept, not kept, or no row yet", () => {
    data.rows = [{ key: 'p2|ask-t1', keptAsSession: true }, { key: 'p2|ask-t2' }];
    act(() => root.render(<Probe of={chat} />));
    expect(host.textContent).toBe('true');
    act(() => root.render(<Probe of={{ projectId: 'p2', workstream: 'ask-t2' }} />));
    expect(host.textContent).toBe('false');
    act(() => root.render(<Probe of={{ projectId: 'p2', workstream: 'ask-t9' }} />));
    expect(host.textContent).toBe('undefined');
  });
});
