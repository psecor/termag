// @vitest-environment jsdom
// The process page's Approve panel (ProcessPage.tsx): a version awaiting approval shows its diagram and what it
// changes to a person who may approve it, whose Approve confirms it; anyone else is told why they can't.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessOverview, ProcessPageVersion } from '../../services/api';
import { ProcessPage } from './ProcessPage';

const api = vi.hoisted(() => ({ overview: vi.fn(), approve: vi.fn(), drawn: [] as string[] }));
vi.mock('../../flags', async importOriginal => ({ ...(await importOriginal<typeof import('../../flags')>()), useFlag: () => true }));
vi.mock('../../services/api', () => ({ agentProcessPagesApi: { overview: api.overview }, approveProcessVersion: api.approve, startProcessInstance: vi.fn() }));
vi.mock('../../chat/bpmnView', () => ({ BpmnBlock: ({ xml }: { xml: string }) => { api.drawn.push(xml); return <div data-bpmn={xml} />; } }));
vi.mock('./ChatNavButtons', () => ({ ChatNavButtons: () => null }));
vi.mock('./chatChrome', () => ({ ChatHistoryButton: () => null }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

const PROPOSAL = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL">
  <bpmn:collaboration id="c"><bpmn:participant id="intake" processRef="pa" /><bpmn:participant id="resolve-alert" processRef="pb" /></bpmn:collaboration>
  <bpmn:process id="pa"><bpmn:serviceTask id="notify" /></bpmn:process>
  <bpmn:process id="pb"><bpmn:exclusiveGateway id="gw_urgent" /><bpmn:sequenceFlow id="f1" sourceRef="gw_urgent" targetRef="fix" /><bpmn:serviceTask id="fix" /></bpmn:process>
</bpmn:definitions>`;

const version = (n: number, state: string, approval: ProcessPageVersion['approval']): ProcessPageVersion => ({
  version: n, source: 'hand-written', state, summary: `v${n}`, requestedById: 'u_editor', approvedById: null, approvedAt: null,
  checkerOk: true, violations: 0, path: null, createdAt: '2026-12-09T10:00:00.000Z', approval,
});

const overview = (versions: ProcessPageVersion[], deployedVersion = 1): ProcessOverview => ({
  process: { id: 'p1', space: 'shop-files', slug: 'dependabot', engineKey: 'ap_p1', dir: '.termag/processes/dependabot/', deployedVersion, suspended: false, suspendedAt: null, createdById: 'u', createdAt: '2026-12-09T10:00:00.000Z' },
  bpmn: '<deployed/>', versions, instances: [], role: 'editor', canAct: true,
});

describe('ProcessPage: Approve', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    api.overview.mockReset(); api.approve.mockReset(); api.drawn.length = 0;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  const open = async () => {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={['/processes/p1']}><Routes><Route path="processes/:id" element={<ProcessPage />} /></Routes></MemoryRouter>);
    });
  };
  const panel = () => host.querySelector('[role="region"][aria-label="Waiting for approval"]');
  const toggle = (name: string) => [...(panel()?.querySelectorAll('button') ?? [])].find(b => b.textContent === name);
  const approveButton = () => [...(panel()?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Approve and deploy');

  it('shows the proposal drawn and its diff per pool, and Approve confirms it and reloads the page', async () => {
    api.overview.mockResolvedValueOnce(overview([version(2, 'awaiting-approval', { allowed: true, reason: null }), version(1, 'deployed', null)]));
    api.approve.mockResolvedValueOnce({ bpmn: PROPOSAL, diff: { added: ['gw_urgent', 'fix', 'f1'], removed: [], changed: ['notify'] }, against: 1, checkerText: 'version 2: OK', confirmed: false });
    await open();
    expect(api.approve).toHaveBeenCalledWith('p1', 2, false);
    expect(panel()?.textContent).toContain('Version 2');
    expect(panel()?.textContent).toContain('Against version 1');
    // Counts per pool; the ids only behind the toggle.
    expect(panel()?.textContent).toContain('Adds: resolve-alert: 1 step, 1 gateway, 1 flow');
    expect(panel()?.textContent).toContain('Changes: intake: 1 step');
    expect(panel()?.textContent).not.toContain('gw_urgent');
    await act(async () => { toggle('Show ids')!.click(); });
    expect(panel()?.textContent).toContain('gw_urgent');
    expect(panel()?.querySelector(`[data-bpmn]`)?.getAttribute('data-bpmn')).toBe(PROPOSAL);

    api.approve.mockResolvedValueOnce({ confirmed: true, deployed: true });
    api.overview.mockResolvedValueOnce(overview([version(2, 'deployed', null), version(1, 'superseded', null)]));
    await act(async () => { approveButton()!.click(); });
    expect(api.approve).toHaveBeenLastCalledWith('p1', 2, true);
    expect(api.overview).toHaveBeenCalledTimes(2);
    expect(panel()).toBeNull();
  });

  it('previews a version again, against the new deployment, when another version is approved first', async () => {
    const allowed = { allowed: true, reason: null };
    api.overview.mockResolvedValueOnce(overview([version(3, 'awaiting-approval', allowed), version(2, 'awaiting-approval', allowed), version(1, 'deployed', null)]));
    let replacement!: (preview: unknown) => void;
    const threeSeen: unknown[] = [];
    api.approve.mockImplementation((_id: string, v: number, confirm: boolean) => {
      if (confirm) return Promise.resolve({ confirmed: true, deployed: true });
      if (v === 2) return Promise.resolve({ bpmn: PROPOSAL, diff: { added: ['fix'], removed: [], changed: [] }, against: 1, checkerText: '', confirmed: false });
      threeSeen.push(v);
      return threeSeen.length === 1
        ? Promise.resolve({ bpmn: PROPOSAL, diff: { added: ['f1'], removed: [], changed: [] }, against: 1, checkerText: '', confirmed: false })
        : new Promise((resolve) => { replacement = resolve; });
    });
    await open();
    const item = (n: number) => [...host.querySelectorAll('.ap-approval')].find(el => el.querySelector('h3')?.textContent?.startsWith(`Version ${n}`))!;
    const approveOf = (n: number) => [...item(n).querySelectorAll('button')].find(b => b.textContent === 'Approve and deploy');
    expect(item(3).textContent).toContain('Against version 1');

    // Approving version 2 deploys it, so version 3 now changes version 2, not version 1.
    api.overview.mockResolvedValueOnce(overview([version(3, 'awaiting-approval', allowed), version(2, 'deployed', null), version(1, 'superseded', null)], 2));
    await act(async () => { approveOf(2)!.click(); });
    expect(api.approve).toHaveBeenCalledWith('p1', 2, true);
    expect(threeSeen).toHaveLength(2);
    // Until the new preview is in, the old one and its Approve are not shown.
    expect(item(3).textContent).not.toContain('Against version 1');
    expect(approveOf(3)).toBeUndefined();
    expect(item(3).textContent).toContain('Loading the proposal');

    await act(async () => { replacement({ bpmn: PROPOSAL, diff: { added: ['f1'], removed: ['validate'], changed: [] }, against: 2, checkerText: '', confirmed: false }); });
    expect(item(3).textContent).toContain('Against version 2');
    expect(approveOf(3)).toBeDefined();
  });

  it("tells a person who may not approve why, without a preview or a button", async () => {
    api.overview.mockResolvedValueOnce(overview([version(2, 'awaiting-approval', { allowed: false, reason: 'Only the person who proposed version 2 can confirm it' })]));
    await open();
    expect(panel()?.textContent).toContain('Only the person who proposed version 2 can confirm it');
    expect(approveButton()).toBeUndefined();
    expect(api.approve).not.toHaveBeenCalled();
  });

  it('shows why an approval was refused, and keeps the version listed', async () => {
    api.overview.mockResolvedValue(overview([version(2, 'awaiting-approval', { allowed: true, reason: null })]));
    api.approve.mockResolvedValueOnce({ bpmn: '<proposal/>', diff: { added: [], removed: [], changed: [] }, against: 1, checkerText: 'OK', confirmed: false });
    await open();
    api.approve.mockRejectedValueOnce(Object.assign(new Error('409'), { response: { data: { error: 'Version 2 no longer passes the checker' } } }));
    await act(async () => { approveButton()!.click(); });
    expect(panel()?.textContent).toContain('Version 2 no longer passes the checker');
  });

  it("says the proposal couldn't be drawn, in a line, when its layout failed", async () => {
    api.overview.mockResolvedValueOnce(overview([version(2, 'awaiting-approval', { allowed: true, reason: null })]));
    api.approve.mockResolvedValueOnce({ bpmn: null, bpmnError: 'layout needs a process', diff: { added: [], removed: [], changed: [] }, against: 1, checkerText: 'OK', confirmed: false });
    await open();
    expect(panel()?.textContent).toContain("Couldn't draw this proposal: layout needs a process");
    expect(api.drawn).toEqual(['<deployed/>']);
    expect(approveButton()).toBeDefined();
  });

  it('has no panel when nothing awaits approval', async () => {
    api.overview.mockResolvedValueOnce(overview([version(1, 'deployed', null)]));
    await open();
    expect(panel()).toBeNull();
  });
});
