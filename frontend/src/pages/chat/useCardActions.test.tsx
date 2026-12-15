// @vitest-environment jsdom
// The sidebar card's Archive (useCardActions): archiving the session on screen leaves it before the project list
// reloads. The reload drops the archived checkout, so leaving after it showed "This session is not in your project
// list" for a moment before the home (a flicker).
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveWay } from '../../chat/cardActions';

const mocks = vi.hoisted(() => ({
  archive: vi.fn(),
  archivePlan: vi.fn(),
  explorerArchive: vi.fn(),
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatsApi: { archive: mocks.archive, archivePlan: mocks.archivePlan },
  workstreamsApi: { explorerArchive: mocks.explorerArchive },
}));
vi.mock('../../services/boxFeed', () => ({ boxFeed: { reload: vi.fn(async () => {}) } }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));

import { SidebarToastsFallback, useCardActions, type ArchiveTarget } from './useCardActions';
import { addSidebarToast } from './sidebarToastActions';
import { snackbarQueue } from '@launchpad-ui/components';

let root: Root;
let host: HTMLDivElement;
let at = '';
let actions: ReturnType<typeof useCardActions> | null = null;

function Where() { const l = useLocation(); at = l.pathname + l.search; return null; }
function Harness({ reload }: { reload: () => Promise<unknown> }) {
  actions = useCardActions({ reloadProjects: reload });
  return <>{actions.ui}</>;
}

const target = (way: ArchiveWay): ArchiveTarget => ({
  row: { key: 'p1|main', projectId: 'p1', workstream: 'main', workstreamId: 'w1' },
  title: 'Fix the flaky test', way, project: { id: 'p1', name: 'termag-1', instanceId: 'b1' }, open: true, href: '/p/p1',
});

/** A reload that waits until released, and the screen each one started on. */
function heldReload() {
  const started: string[] = [];
  let release = () => {};
  const reload = vi.fn(() => { started.push(at); return new Promise<void>(r => { release = r; }); });
  return { reload, started, release: () => release() };
}

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.archivePlan.mockResolvedValue({ box: { action: null, reason: 'other sessions use it' } });
  mocks.archive.mockResolvedValue({ archived: true, box: { action: null, reason: 'the chat has no box' } });
  mocks.explorerArchive.mockResolvedValue({});
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  actions = null;
});

function render(reload: () => Promise<unknown>) {
  act(() => root.render(
    <MemoryRouter initialEntries={['/p/p1']}>
      <Harness reload={reload} />
      <Routes><Route path="*" element={<Where />} /></Routes>
    </MemoryRouter>,
  ));
}

describe('useCardActions archive', () => {
  it.each<ArchiveWay>(['chat', 'session'])('leaves the session on screen before the list reloads (%s archive)', async way => {
    const r = heldReload();
    render(r.reload);
    await act(async () => { actions!.archive(target(way)); });
    await flush();
    // The reload is still in flight and the screen is already on the home, so the route never draws the session as missing.
    expect(r.reload).toHaveBeenCalledTimes(1);
    expect(at).toBe('/');
    await act(async () => { r.release(); });
    await flush();
    expect(at).toBe('/');
  });

  it('stays where it is when the archived session is not the one on screen', async () => {
    const r = heldReload();
    render(r.reload);
    await act(async () => { actions!.archive({ ...target('chat'), open: false }); });
    await flush();
    await act(async () => { r.release(); });
    await flush();
    expect(r.reload).toHaveBeenCalledTimes(1);
    expect(at).toBe('/p/p1');
  });
});

describe('the sidebar toasts in the tabs view', () => {
  const clear = () => { for (const t of [...snackbarQueue.visibleToasts]) snackbarQueue.close(t.key); };
  beforeEach(clear);
  afterEach(clear);

  it("draws a region of its own while the Projects view's isn't mounted, and gives way once it is", async () => {
    act(() => root.render(<MemoryRouter><SidebarToastsFallback /></MemoryRouter>));
    act(() => { addSidebarToast({ title: 'Jo removed you' }); });
    await flush();
    expect(document.querySelectorAll('.sb-toast')).toHaveLength(1);
    act(() => root.render(<MemoryRouter><SidebarToastsFallback /><Harness reload={async () => {}} /></MemoryRouter>));
    await flush();
    // One region, the Projects view's: the toast shows once.
    expect(document.querySelectorAll('.sb-toast')).toHaveLength(1);
    expect(document.querySelectorAll('.sb-toast-region')).toHaveLength(1);
  });
});
