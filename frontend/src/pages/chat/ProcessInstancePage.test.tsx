// @vitest-environment jsdom
// The instance page (ProcessInstancePage.tsx): variables of one name in different scopes are separate rows, a
// slow older poll doesn't replace a newer snapshot, and the Why card and Steps tab say what each step set and
// which way each gateway went.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessInstanceView } from '../../services/api';
import { POLL_MS, ProcessInstancePage } from './ProcessInstancePage';

const instance = vi.hoisted(() => vi.fn());
vi.mock('../../flags', async importOriginal => ({ ...(await importOriginal<typeof import('../../flags')>()), useFlag: () => true }));
vi.mock('../../services/api', () => ({ agentProcessPagesApi: { instance } }));
vi.mock('../../chat/bpmnView', () => ({ BpmnBlock: () => null }));
// Back and Forward read the chrome this file mocks without useChatChrome; they have tests of their own.
vi.mock('./ChatNavButtons', () => ({ ChatNavButtons: () => null }));
vi.mock('./chatChrome', () => ({ ChatHistoryButton: () => null }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

const view = (over: Partial<ProcessInstanceView['instance']>, variables: ProcessInstanceView['variables'] = []): ProcessInstanceView => ({
  process: { id: 'p1', space: 'shop-files', slug: 'review', engineKey: 'ap_p1', dir: '', deployedVersion: 1, suspended: false, suspendedAt: null, createdById: 'u', createdAt: '2026-12-09T10:00:00.000Z' },
  instance: { id: 'pi1', businessKey: 'k', version: 1, state: 'ACTIVE', startedAt: '2026-12-09T10:00:00.000+0000', endedAt: null, ...over },
  bpmn: null, steps: [], stepsTruncated: false, truncated: { variables: false, records: false, attempts: false, updates: false }, updates: [], variables, records: [], attempts: [], incidents: [], role: 'viewer', canAct: false,
} as unknown as ProcessInstanceView);

describe('ProcessInstancePage', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    instance.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

  const open = async () => {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={['/processes/p1/instances/pi1']}><Routes><Route path="processes/:id/instances/:pid" element={<ProcessInstancePage />} /></Routes></MemoryRouter>);
    });
  };

  it('lists a variable of the same name in two scopes as two rows', async () => {
    instance.mockResolvedValue(view({ state: 'COMPLETED', endedAt: '2026-12-09T10:01:00.000+0000' }, [
      { id: 'v1', name: 'loopCounter', type: 'Integer', value: '1', truncated: false },
      { id: 'v2', name: 'loopCounter', type: 'Integer', value: '2', truncated: false },
    ]));
    await open();
    await act(async () => { host.querySelector<HTMLElement>('[role="tab"]:nth-child(2)')?.click(); });
    const cells = [...host.querySelectorAll('code')].map(c => c.textContent);
    expect(cells.filter(t => t === 'loopCounter')).toHaveLength(2);
    expect(cells).toEqual(expect.arrayContaining(['1', '2']));
  });

  it('says when the tabs leave rows out', async () => {
    const v = view({ state: 'COMPLETED', endedAt: '2026-12-09T10:01:00.000+0000' });
    instance.mockResolvedValue({ ...v, truncated: { variables: true, records: true, attempts: false } });
    await open();
    expect(host.textContent).toContain('Variables (0+)');
    expect(host.textContent).toContain('Records (0+)');
    expect(host.textContent).toContain('Attempts (0)');
    expect(host.textContent).not.toContain('Attempts (0+)');
  });

  it('says when the steps tab leaves steps out', async () => {
    const v = view({ state: 'COMPLETED', endedAt: '2026-12-09T10:01:00.000+0000' });
    instance.mockResolvedValue({ ...v, stepsTruncated: true });
    await open();
    expect(host.textContent).toContain('Steps (0+)');
    expect(host.textContent).toContain('Showing the first 2,000 steps and the ones still open.');
    instance.mockResolvedValue({ ...v, stepsTruncated: false });
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await open();
    expect(host.textContent).toContain('Steps (0)');
    expect(host.textContent).not.toContain('Steps (0+)');
  });

  const GATEWAY = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="t">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:serviceTask id="read" name="Read severity" />
    <bpmn:sequenceFlow id="f1" sourceRef="read" targetRef="gw" />
    <bpmn:exclusiveGateway id="gw" name="Urgent?" default="later" />
    <bpmn:sequenceFlow id="expedite" name="expedite" sourceRef="gw" targetRef="fix"><bpmn:conditionExpression>\${recordValue == 'high'}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="later" sourceRef="gw" targetRef="batch" />
    <bpmn:serviceTask id="fix" name="Fix it" />
    <bpmn:serviceTask id="batch" name="Batch it" />
  </bpmn:process>
</bpmn:definitions>`;
  const at = (s: number) => `2026-12-09T10:00:0${s}.000+0000`;
  const ran = (id: string, activityId: string, activityType: string, name: string | null, start: number) => ({ id, activityId, activityName: name, activityType, startedAt: at(start), endedAt: at(start), canceled: false });

  it('says why: what each step set, and the flow each gateway took with the value its condition read', async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    instance.mockResolvedValue({
      ...v, bpmn: GATEWAY,
      steps: [ran('s_read', 'read', 'serviceTask', 'Read severity', 1), ran('s_gw', 'gw', 'exclusiveGateway', 'Urgent?', 1), ran('s_fix', 'fix', 'serviceTask', 'Fix it', 1)],
      updates: [
        { id: 'u0', name: 'repo', type: 'String', value: 'shop/web', truncated: false, activityInstanceId: 'pi1', at: at(0) },
        // termag's own start values: not the process's, never shown.
        { id: 'u8', name: 'termagStartedBy', type: 'String', value: 'cmx_user', truncated: false, activityInstanceId: 'pi1', at: at(0) },
        { id: 'u9', name: 'termagRecordId', type: 'String', value: 'cmx_record', truncated: false, activityInstanceId: 'pi1', at: at(0) },
        { id: 'u1', name: 'recordValue', type: 'String', value: 'high', truncated: false, activityInstanceId: 's_read', at: at(1) },
      ],
    });
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]');
    // A sentence, not the expression: the gateway, the way taken and the values set apart.
    const decision = why?.querySelector('.ap-why-decision');
    expect(decision?.textContent).toBe('Urgent? → expedite, because recordValue is high (this way is taken when recordValue is high)');
    expect([...(decision?.querySelectorAll('strong, em') ?? [])].map(c => c.textContent)).toEqual(['Urgent?', 'expedite', 'high', 'high']);
    expect(why?.textContent).not.toContain('${');
    expect(why?.textContent).not.toContain('Condition');
    expect(why?.textContent).toContain('Started with');
    expect([...(why?.querySelectorAll('.ap-why-start li') ?? [])].map(li => li.textContent)).toEqual(['repo = shop/web']);
    expect(why?.textContent).not.toContain('termag');
    // The Steps tab: each step with what it set.
    const steps = host.querySelector('[aria-label="Steps"]');
    expect(steps?.textContent).toContain('Set');
    expect([...(steps?.querySelectorAll('.ap-set li') ?? [])].map(li => li.textContent)).toEqual(['recordValue = high']);
  });

  it('says a gateway took its default flow when no condition held, with the values those conditions read', async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    instance.mockResolvedValue({
      ...v, bpmn: GATEWAY,
      steps: [ran('s_read', 'read', 'serviceTask', null, 1), ran('s_gw', 'gw', 'exclusiveGateway', 'Urgent?', 1), ran('s_b', 'batch', 'serviceTask', null, 1)],
      updates: [{ id: 'u1', name: 'recordValue', type: 'String', value: 'low', truncated: false, activityInstanceId: 's_read', at: at(1) }],
    });
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]');
    expect(why?.querySelector('.ap-why-decision')?.textContent)
      .toBe('Urgent? → later, because none of the other ways matched: recordValue is low (expedite is taken only when recordValue is high)');
    expect(why?.textContent).not.toContain('${');
  });

  it("keeps a condition it can't put into words out of the sentence, in a Condition detail that starts closed", async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    instance.mockResolvedValue({
      ...v, bpmn: GATEWAY.replace("\${recordValue == 'high'}", "\${recordValue.startsWith('h')}"),
      steps: [ran('s_read', 'read', 'serviceTask', null, 1), ran('s_gw', 'gw', 'exclusiveGateway', 'Urgent?', 1), ran('s_fix', 'fix', 'serviceTask', null, 1)],
      updates: [{ id: 'u1', name: 'recordValue', type: 'String', value: 'high', truncated: false, activityInstanceId: 's_read', at: at(1) }],
    });
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]')!;
    expect(why.querySelector('.ap-why-decision')?.textContent).toBe('Urgent? → expedite, because recordValue is high');
    const toggle = [...why.querySelectorAll('button')].find(b => b.textContent?.includes('Condition'));
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { toggle!.click(); });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(why.querySelector('.ap-why-raw code')?.textContent).toBe("\${recordValue.startsWith('h')}");
  });

  it('says on the Steps tab that later values set are left out when the updates were cut, with no Why card', async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    instance.mockResolvedValue({
      ...v, truncated: { ...v.truncated, updates: true },
      steps: [ran('s_read', 'read', 'serviceTask', null, 1)],
      updates: [{ id: 'u1', name: 'recordValue', type: 'String', value: 'high', truncated: false, activityInstanceId: 's_read', at: at(1) }],
    });
    await open();
    expect(host.querySelector('[role="region"][aria-label="Why"]')).toBeNull();
    expect(host.textContent).toContain('The Set column shows the first 2,000 values set');
  });

  it('lists several values a step set, and cuts a long one with Show all for the rest', async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    const long = `${'word '.repeat(30)}end`;
    instance.mockResolvedValue({
      ...v, bpmn: GATEWAY,
      steps: [ran('s_read', 'read', 'serviceTask', 'Read severity', 1)],
      updates: [
        { id: 'u1', name: 'recordValue', type: 'String', value: 'high', truncated: false, activityInstanceId: 's_read', at: at(1) },
        { id: 'u2', name: 'summary', type: 'String', value: long, truncated: false, activityInstanceId: 's_read', at: at(1) },
      ],
    });
    await open();
    const items = () => [...host.querySelectorAll('[aria-label="Steps"] .ap-set li')];
    expect(items().map(li => li.textContent)).toEqual(['recordValue = high', `summary = ${long.slice(0, 40)}…Show all`]);
    const more = items()[1].querySelector('button')!;
    await act(async () => { more.click(); });
    expect(items()[1].textContent).toBe(`summary = ${long}Show less`);
  });

  it("leaves out Started with when the instance started with only termag's own values", async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    const start = (id: string, name: string) => ({ id, name, type: 'String', value: 'cmx', truncated: false, activityInstanceId: 'pi1', at: at(0) });
    instance.mockResolvedValue({
      ...v, bpmn: GATEWAY,
      steps: [ran('s_read', 'read', 'serviceTask', null, 1), ran('s_gw', 'gw', 'exclusiveGateway', 'Urgent?', 1), ran('s_fix', 'fix', 'serviceTask', null, 1)],
      updates: [start('u8', 'termagStartedBy'), start('u9', 'termagRecordId'), start('u7', 'termagAnything'),
        { id: 'u1', name: 'recordValue', type: 'String', value: 'high', truncated: false, activityInstanceId: 's_read', at: at(1) }],
    });
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]');
    expect(why?.querySelector('.ap-why-decision')).not.toBeNull();
    expect(why?.textContent).not.toContain('Started with');
    expect(why?.textContent).not.toContain('termag');
  });

  it('has no Why card when the only start values are termag\'s and no gateway was passed', async () => {
    const v = view({ state: 'COMPLETED', endedAt: at(5) });
    instance.mockResolvedValue({ ...v, updates: [{ id: 'u8', name: 'termagStartedBy', type: 'String', value: 'cmx', truncated: false, activityInstanceId: 'pi1', at: at(0) }] });
    await open();
    expect(host.querySelector('[role="region"][aria-label="Why"]')).toBeNull();
  });

  it('has no Why card when no gateway was passed and nothing was set', async () => {
    instance.mockResolvedValue(view({ state: 'COMPLETED', endedAt: at(5) }));
    await open();
    expect(host.querySelector('[role="region"][aria-label="Why"]')).toBeNull();
  });

  it("doesn't let a slow older poll replace a newer snapshot", async () => {
    const running = view({});
    const done = view({ state: 'COMPLETED', endedAt: '2026-12-09T10:01:00.000+0000' });
    let slow!: (v: ProcessInstanceView) => void;
    instance
      .mockResolvedValueOnce(running) // the first load
      .mockImplementationOnce(() => new Promise<ProcessInstanceView>(r => { slow = r; })) // a poll that takes long
      .mockResolvedValueOnce(done); // the next poll, which finishes first
    await open();
    expect(host.textContent).toContain('Running');
    await act(async () => { vi.advanceTimersByTime(POLL_MS); });
    await act(async () => { vi.advanceTimersByTime(POLL_MS); });
    expect(host.textContent).toContain('Completed');
    await act(async () => { slow(running); });
    expect(host.textContent).toContain('Completed');
    expect(host.textContent).not.toContain('Running');
  });

  const REVIEW = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="t">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:serviceTask id="review" name="Review" />
    <bpmn:sequenceFlow id="f1" sourceRef="review" targetRef="gw" />
    <bpmn:exclusiveGateway id="gw" name="Approved?" />
    <bpmn:sequenceFlow id="ship" name="ship" sourceRef="gw" targetRef="merge"><bpmn:conditionExpression>\${outcome == 'approve'}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="back" name="rework" sourceRef="gw" targetRef="fix"><bpmn:conditionExpression>\${outcome == 'reject'}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:serviceTask id="merge" name="Merge" />
    <bpmn:serviceTask id="fix" name="Fix" />
  </bpmn:process>
</bpmn:definitions>`;
  type Attempt = ProcessInstanceView['attempts'][number];
  const attempt = (over: Partial<Attempt>): Attempt => ({
    id: 'att1', activityId: 'review', topic: 'agent.reviewer', role: 'reviewer', roleVersion: 1, model: 'm', effort: 'e', state: 'completed',
    outcome: 'approve', retriesLeft: null, sessionKey: null, automationRunId: 'run1', startedAt: '2026-12-09T10:00:01.200Z', finishedAt: '2026-12-09T10:00:02.100Z',
    why: 'Tests pass and the change is small.', session: null, ...over,
  });
  const reviewed = (attempts: Attempt[]) => ({
    ...view({ state: 'COMPLETED', endedAt: at(5) }), bpmn: REVIEW, attempts,
    steps: [
      { id: 's_rev', activityId: 'review', activityName: 'Review', activityType: 'serviceTask', startedAt: at(1), endedAt: at(2), canceled: false },
      ran('s_gw', 'gw', 'exclusiveGateway', 'Approved?', 2), ran('s_merge', 'merge', 'serviceTask', 'Merge', 2),
    ],
    updates: [{ id: 'u1', name: 'outcome', type: 'String', value: 'approve', truncated: false, activityInstanceId: 's_rev', at: at(2) }],
  });

  it("puts what the reviewer said beside the pass that routed on its outcome, as its words in plain text", async () => {
    instance.mockResolvedValue(reviewed([attempt({ why: 'Looks fine. <img src=x onerror=alert(1)> **ship** [it](https://evil.example)' })]));
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]')!;
    const item = why.querySelector('.ap-list li')!;
    expect(item.querySelector('.ap-why-decision')?.textContent).toBe('Approved? → ship, because outcome is approve (this way is taken when outcome is approve)');
    const said = item.querySelector('.ap-why-said')!;
    expect(said.textContent).toBe('The reviewer said: Looks fine. <img src=x onerror=alert(1)> **ship** [it](https://evil.example)');
    expect(said.querySelector('q')?.textContent).toBe('Looks fine. <img src=x onerror=alert(1)> **ship** [it](https://evil.example)');
    // Text, never markup: no element from it, no markdown, and a URL in it is no link.
    expect(said.querySelector('img, strong, b')).toBeNull();
    expect(said.querySelector('a')).toBeNull();
    // No session sent (the viewer couldn't open it): no link anywhere.
    expect(host.querySelector('.ap-session')).toBeNull();
  });

  it("says on the Why card when the attempts are cut to the newest, since older steps' reasons aren't shown", async () => {
    instance.mockResolvedValue({ ...reviewed([attempt({})]), truncated: { variables: false, records: false, attempts: true, updates: false } });
    await open();
    expect(host.querySelector('[role="region"][aria-label="Why"]')?.textContent).toContain("Only the newest 200 attempts are read, so the reasons older steps gave aren't shown.");
  });

  it("still shows the Why card with its notice when the cut attempts leave it no line of its own", async () => {
    instance.mockResolvedValue({ ...view({ state: 'COMPLETED', endedAt: '2026-12-09T10:00:05.000+0000' }), truncated: { variables: false, records: false, attempts: true, updates: false } });
    await open();
    const card = host.querySelector('[role="region"][aria-label="Why"]');
    expect(card?.textContent).toContain("Only the newest 200 attempts are read, so the reasons older steps gave aren't shown.");
  });

  it('links the session from the Why line and the Attempts tab when the server sends it, and says when it is archived', async () => {
    instance.mockResolvedValue(reviewed([attempt({ session: { projectId: 'proj 9', workstream: 'ap-review-1', archived: true } })]));
    await open();
    const said = host.querySelector('[role="region"][aria-label="Why"] .ap-why-said')!;
    const link = said.querySelector('a')!;
    expect(link.textContent).toBe('Open its session');
    expect(link.getAttribute('href')).toBe('/p/proj%209?ws=ap-review-1');
    expect(said.textContent).toContain('(archived)');
    await act(async () => { host.querySelector<HTMLElement>('[role="tab"]:nth-child(4)')?.click(); });
    const table = host.querySelector('[aria-label="Attempts"]')!;
    expect(table.textContent).toContain('Session');
    const open2 = [...table.querySelectorAll('a')].find(a => a.textContent === 'Open')!;
    expect(open2.getAttribute('href')).toBe('/p/proj%209?ws=ap-review-1');
    expect(table.textContent).toContain('The reviewer said: Tests pass and the change is small.');
  });

  it('shows no session link in the Attempts tab for an attempt the server sent without one', async () => {
    instance.mockResolvedValue(reviewed([attempt({ id: 'a1', session: null }), attempt({ id: 'a2', state: 'failed', outcome: null, why: null, startedAt: '2026-12-09T10:00:00.500Z', session: { projectId: 'proj_9', workstream: 'ap-review-0', archived: false } })]));
    await open();
    await act(async () => { host.querySelector<HTMLElement>('[role="tab"]:nth-child(4)')?.click(); });
    const rows = [...host.querySelectorAll('[aria-label="Attempts"] [role="row"]')].slice(1);
    expect(rows.map(r => r.querySelector('a')?.getAttribute('href') ?? null)).toEqual([null, '/p/proj_9?ws=ap-review-0']);
    expect(rows[1].textContent).not.toContain('(archived)');
  });

  it("gives an agent step with one way on its own Why line when it gave a reason", async () => {
    instance.mockResolvedValue({
      ...view({ state: 'COMPLETED', endedAt: at(5) }), bpmn: REVIEW,
      steps: [{ id: 's_rev', activityId: 'review', activityName: 'Review', activityType: 'serviceTask', startedAt: at(1), endedAt: at(2), canceled: false }],
      attempts: [attempt({ outcome: 'ok', why: 'Nothing to change.' })],
    });
    await open();
    const why = host.querySelector('[role="region"][aria-label="Why"]')!;
    expect(why.querySelector('.ap-why-decision')?.textContent).toBe('Review ended with ok');
    expect(why.querySelector('.ap-why-said')?.textContent).toBe('The reviewer said: Nothing to change.');
  });
});
