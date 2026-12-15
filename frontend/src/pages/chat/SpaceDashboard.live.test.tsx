// @vitest-environment jsdom
// A dashboard file that declares sources gets its data while it is open:
// the viewer asks the backend every
// few seconds and draws the answer into the file's state, keeping its own.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ data: vi.fn() }));
vi.mock('../../services/api', () => ({ dashboardsApi: { data: mocks.data } }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

import { SpaceDashboard } from './SpaceDashboard';

const file = (sources: unknown = { processes: ['triage'], views: { kpis: '/kpi' } }) => JSON.stringify({
  ...(sources ? { sources } : {}),
  root: 'main',
  elements: {
    main: { type: 'Stack', props: {}, children: ['running', 'tabs'] },
    running: { type: 'Stat', props: { label: 'Running', value: { $state: '/kpi/running' } } },
    tabs: { type: 'Tabs', props: { tabs: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, children: ['pa', 'pb'] },
    pa: { type: 'Text', props: { text: 'A panel' } },
    pb: { type: 'Text', props: { text: 'B panel' } },
  },
  state: { kpi: { running: 0 } },
});
const answer = (running: number, sources: unknown[] = [{ ref: 'triage', shown: true, process: 'procs:triage' }]) => ({ values: { '/kpi': { running } }, sources, rowCap: 50 });

let root: Root;
let host: HTMLDivElement;
beforeAll(() => {
  const css = globalThis as { CSS?: { escape?: (s: string) => string } };
  css.CSS ??= {};
  css.CSS.escape ??= (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);
});
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  mocks.data.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
async function draw(text: string) {
  await act(async () => { root.render(<SpaceDashboard space="procs" path="dash.ui.json" text={text} refreshMs={60} />); });
  for (let i = 0; i < 25 && !host.querySelector('.genui-surface'); i++) await wait(20);
  await wait(0);
}
const shown = () => host.querySelector('.genui-surface')?.textContent ?? '';
const note = () => host.querySelector('.fv-dash-note')?.textContent ?? null;
const tab = (label: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => t.textContent === label)!;
const selectedTab = () => host.querySelector('[role="tab"][aria-selected="true"]')?.textContent;

describe('SpaceDashboard: data from its sources', () => {
  it('asks for the file\'s data, draws it, and asks again while open, keeping the open tab', async () => {
    // The later answers wait until the first is seen drawn.
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    mocks.data.mockResolvedValueOnce(answer(3)).mockImplementation(() => gate.then(() => answer(7)));
    await draw(file());
    expect(mocks.data).toHaveBeenCalledWith('procs', 'dash.ui.json');
    for (let i = 0; i < 10 && !shown().includes('3'); i++) await wait(10);
    expect(shown()).toContain('3');
    await act(async () => { tab('B').click(); });
    release();
    for (let i = 0; i < 20 && !shown().includes('7'); i++) await wait(20);
    expect(shown()).toContain('7');
    expect(selectedTab()).toBe('B');
    expect(note()).toBeNull();
  });

  it("draws a rebound file from its own state, not the last process's data; an engine that didn't answer keeps it (Devin)", async () => {
    const failed = { values: {}, sources: [{ ref: 'triage', shown: false, reason: 'engine_failed' }], rowCap: 50 };
    mocks.data.mockResolvedValueOnce(answer(12)).mockResolvedValue(failed);
    await draw(file());
    for (let i = 0; i < 10 && !shown().includes('12'); i++) await wait(10);
    await wait(150); // the engine fails on the later asks: triage's last numbers stay
    expect(shown()).toContain('12');
    expect(note()).toContain("triage (the engine didn't answer)");
    // The same file, now naming review, which has nothing deployed: no values on any ask.
    mocks.data.mockResolvedValue({ values: {}, sources: [{ ref: 'review', shown: false, reason: 'not_deployed' }], rowCap: 50 });
    await act(async () => { root.render(<SpaceDashboard space="procs" path="dash.ui.json" text={file({ processes: ['review'], views: { kpis: '/kpi' } })} refreshMs={60} />); });
    expect(shown()).not.toContain('12');
    for (let i = 0; i < 10 && !note()?.includes('review'); i++) await wait(10);
    await wait(150);
    expect(note()).toBe('Not shown: review (nothing deployed yet)');
    expect(shown()).not.toContain('12');
    expect(shown()).toContain('0');
  });

  it('says which processes it left out', async () => {
    mocks.data.mockResolvedValue(answer(1, [
      { ref: 'triage', shown: true, process: 'procs:triage' },
      { ref: 'other:hidden', shown: false, reason: 'not_found' },
      { ref: 'draft', shown: false, reason: 'not_deployed' },
    ]));
    await draw(file());
    for (let i = 0; i < 10 && !note(); i++) await wait(10);
    expect(note()).toBe('Not shown: other:hidden (not found, or you can\'t see it), draft (nothing deployed yet)');
  });

  it('keeps the file\'s own data, and says why, when the data can\'t be had', async () => {
    mocks.data.mockRejectedValue({ response: { data: { error: 'Agent processes are not on', code: 'agent_processes_disabled' } } });
    await draw(file());
    for (let i = 0; i < 10 && !note(); i++) await wait(10);
    expect(note()).toBe('Live data unavailable: Agent processes are not on');
    expect(shown()).toContain('0');
  });

  it('draws the sample file\'s board, a lane per step, from the backend\'s views', async () => {
    const dir = '../../../../backend/src/services/agentProcesses/dashboard/testdata';
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const sample = readFileSync(join(__dirname, dir, 'sample.ui.json'), 'utf8');
    const views = JSON.parse(readFileSync(join(__dirname, dir, 'sample.views.json'), 'utf8'));
    mocks.data.mockResolvedValue({ values: { '/kpi': views.kpis, '/board': views.board }, sources: [{ ref: 'software-factory', shown: true, process: 'procs:software-factory' }], rowCap: 50 });
    await draw(sample);
    for (let i = 0; i < 20 && !shown().includes('report-1'); i++) await wait(20);
    const cards = [...host.querySelectorAll('.genui-surface table')].length;
    expect(shown()).toContain('Waiting (timer)');
    expect(shown()).toContain('report-1 · 11111111');
    // Log it, Waiting (timer), Check: done? and Done: a table each.
    expect(cards).toBe(4);
  });

  it('asks for nothing for a file without sources', async () => {
    await draw(file(null));
    await wait(150);
    expect(mocks.data).not.toHaveBeenCalled();
    expect(note()).toBeNull();
  });

  it('does not ask while the page is hidden, and asks as soon as it is shown again', async () => {
    mocks.data.mockResolvedValue(answer(2));
    await draw(file());
    const calls = () => mocks.data.mock.calls.length;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await wait(80);
      const hiddenAt = calls();
      await wait(200);
      expect(calls()).toBe(hiddenAt);
      visibility.mockReturnValue('visible');
      // Asked at once, in the event itself: counted before anything yields, so an interval tick that
      // comes due while React settles can't be mistaken for it (a busy run saw two).
      document.dispatchEvent(new Event('visibilitychange'));
      expect(calls()).toBe(hiddenAt + 1);
      await act(async () => { await Promise.resolve(); });
    } finally { visibility.mockRestore(); }
  });
});
