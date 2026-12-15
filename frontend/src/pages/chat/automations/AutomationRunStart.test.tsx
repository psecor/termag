// @vitest-environment jsdom
// A Run now's session, opened at once: its steps while the run comes up, then its chat.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { automation, run } from '../../../chat/automationsView.fixtures';

vi.mock('../../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
const api = vi.hoisted(() => ({ get: vi.fn() }));
const boxes = vi.hoisted(() => ({ list: [] as Array<{ id: string; name: string; status: string }> }));
vi.mock('../../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../services/api')>()),
  automationsApi: api,
}));
vi.mock('../../../services/boxFeed', () => ({
  boxFeed: { subscribe: () => () => {}, getSnapshot: () => boxes.list, reload: async () => {} },
}));

import { AutomationRunStartRoute } from './AutomationRunStart';
import { readQueued, queueKey } from '../../../chat/newChat';

let root: Root;
let host: HTMLDivElement;
let path = '';
function Where() { path = useLocation().pathname + useLocation().search; return null; }
async function mount() {
  await act(async () => root.render(
    <MemoryRouter initialEntries={['/automations/p1/runs/r9']}>
      <Where />
      <Routes>
        <Route path="/automations/:id/runs/:runId" element={<AutomationRunStartRoute />} />
        <Route path="*" element={<p className="elsewhere">elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  ));
  await act(async () => { await Promise.resolve(); });
}
const a = automation({ id: 'a1', projectId: 'p1', projectName: 'morning-triage', instanceId: 'b1', prompt: 'Triage new issues' });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.get.mockReset();
  localStorage.clear();
  boxes.list = [{ id: 'b1', name: 'dev-box', status: 'stopped' }];
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('AutomationRunStart', () => {
  it("shows the prompt and wakes the box in its steps, then hands over to the run's chat with what was typed", async () => {
    boxes.list = [{ id: 'b1', name: 'home-box', status: 'ready' }, { id: 'b2', name: 'run-box', status: 'stopped' }];
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'pending', instanceId: 'b2', workstream: null })] });
    await mount();
    expect(host.textContent).toContain('Triage new issues');
    expect(host.textContent).toContain('Waking run-box…');
    const box = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'also check the flaky test');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // The run has its workstream on the next look.
    boxes.list = [{ id: 'b2', name: 'run-box', status: 'ready' }];
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'running', instanceId: 'b2', executionProjectId: 'remote', workstream: 'run-20261124-1500-2' })] });
    await act(async () => { await new Promise(r => setTimeout(r, 2100)); });
    expect(path).toBe('/p/remote?ws=run-20261124-1500-2');
    expect(readQueued(localStorage, queueKey('remote', 'run-20261124-1500-2'))).toBe('also check the flaky test');
  });

  it('asks before leaving with a message typed: Stay keeps it, Leave goes back to the automation (Devin, #2321)', async () => {
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'pending', workstream: null })] });
    await mount();
    const box = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'keep this');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const press = (label: string) => act(async () => { [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!.click(); });
    await press('Back to the automation');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Leave without your message?');
    await press('Stay');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('textarea')!.value).toBe('keep this');
    await press('Back to the automation');
    await press('Leave');
    expect(path).toBe('/automations/p1');
  });

  it("keeps what was typed on screen when the run ends before it began, saying it wasn't sent (Bugbot, #2321)", async () => {
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'pending', workstream: null })] });
    await mount();
    const box = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'my note');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'skipped', reasonLabel: 'the box was asleep', workstream: null })] });
    await act(async () => { await new Promise(r => setTimeout(r, 2100)); });
    expect(host.textContent).toContain("Not sent: the run didn't start");
    expect(host.querySelector('textarea')!.value).toBe('my note');
    expect(host.querySelector('textarea')!.readOnly).toBe(true);
  });

  it('a slower earlier answer never replaces a later one the page is showing (Bugbot, Devin, #2321)', async () => {
    let releaseSlow: (v: unknown) => void = () => {};
    const slow = new Promise(r => { releaseSlow = r; });
    boxes.list = [{ id: 'b1', name: 'dev-box', status: 'ready' }];
    // The first look is slow; the next says the run was skipped, and the page stays on that result.
    api.get.mockReturnValueOnce(slow)
      .mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'skipped', reasonLabel: "today's run budget is used up", workstream: null })] });
    await mount();
    await act(async () => { await new Promise(r => setTimeout(r, 2100)); });
    expect(host.textContent).toContain("Not started: today's run budget is used up");
    await act(async () => { releaseSlow({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'pending', workstream: null })] }); });
    expect(host.textContent).toContain("Not started: today's run budget is used up");
    expect(host.textContent).not.toContain('Waking');
  });

  it('says why a run that ended before it began did not start, with the way back', async () => {
    boxes.list = [{ id: 'b1', name: 'dev-box', status: 'ready' }];
    api.get.mockResolvedValue({ ...a, runs: [run({ id: 'r9', automationId: 'a1', state: 'skipped', reasonLabel: "today's run budget is used up", workstream: null })] });
    await mount();
    expect(host.textContent).toContain("Not started: today's run budget is used up");
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.textContent).toContain('Back to morning-triage');
  });
});
