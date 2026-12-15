// @vitest-environment jsdom
// The BPMN diagram (bpmnPath.ts, BpmnDiagram.tsx) on a fixture definition, with BPMNDI (review.di.bpmn,
// laid out by Q3's ensureDiagram) and without (review.bpmn, as an agent writes it). bpmn-js needs
// SVG layout jsdom doesn't have, so its NavigatedViewer is a stand-in here that records what it was
// given; the e2e screenshot draws the real one.
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { graphOf, isBpmnPath, needsLayout, runPath, stepMark, type PathStep } from './bpmnPath';

const NODI = readFileSync(join(__dirname, 'testdata/review.bpmn'), 'utf8');
const WITH_DI = readFileSync(join(__dirname, 'testdata/review.di.bpmn'), 'utf8');

const viewer = vi.hoisted(() => ({
  imported: [] as string[],
  markers: [] as Array<[string, string]>,
  overlays: [] as Array<[string, string]>,
  options: [] as unknown[],
  destroyed: 0,
  fail: null as Error | null,
}));
vi.mock('bpmn-js/lib/NavigatedViewer', () => ({
  default: class {
    constructor(opts: unknown) { viewer.options.push(opts); }
    async importXML(xml: string) { if (viewer.fail) throw viewer.fail; viewer.imported.push(xml); return { warnings: [] }; }
    get(name: string) {
      if (name === 'canvas') return { zoom: () => {}, addMarker: (id: string, m: string) => viewer.markers.push([id, m]) };
      if (name === 'overlays') return { add: (id: string, o: { html: HTMLElement }) => viewer.overlays.push([id, o.html.textContent ?? '']) };
      return { get: (id: string) => (WITH_DI.includes(`id="${id}"`) ? { id } : undefined) };
    }
    destroy() { viewer.destroyed++; }
  },
}));
vi.mock('bpmn-js/dist/assets/diagram-js.css', () => ({}));
const layout = vi.hoisted(() => vi.fn<(xml: string) => Promise<{ xml: string; diagram: string }>>());
vi.mock('../services/api', () => ({ agentProcessPagesApi: { layout } }));
vi.mock('../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

const T = (s: number) => `2026-12-09T10:00:${String(s).padStart(2, '0')}.000+0000`;
const step = (activityId: string, activityType: string, start: number, end: number | null, canceled = false): PathStep =>
  ({ activityId, activityType, startedAt: T(start), endedAt: end === null ? null : T(end), canceled });
/** The fixture's instance after the question's 15 s deadline: default taken, now in the 3-minute wait. */
const TIMED_OUT: PathStep[] = [
  step('start', 'startEvent', 0, 0), step('log', 'serviceTask', 0, 1), step('ask', 'userTask', 1, 16, true),
  step('ask_deadline', 'boundaryTimer', 16, 16), step('take_default', 'serviceTask', 16, 17), step('merge', 'exclusiveGateway', 17, 17),
  step('wait', 'intermediateTimer', 17, null),
];

describe('bpmnPath', () => {
  it('knows a .bpmn path', () => {
    expect(isBpmnPath('.termag/processes/review/drafts/process.bpmn')).toBe(true);
    expect(isBpmnPath('x.BPMN')).toBe(true);
    expect(isBpmnPath('process.bpmn.md')).toBe(false);
  });

  it('lays out the fixture without BPMNDI, and not the one with it', () => {
    expect(needsLayout(NODI)).toBe(true);
    expect(needsLayout(WITH_DI)).toBe(false);
    // One element without a shape is enough.
    expect(needsLayout(WITH_DI.replace(/<bpmndi:BPMNShape id="wait_di"[\s\S]*?<\/bpmndi:BPMNShape>/, ''))).toBe(true);
    // Elements bpmn-js never draws (a process property, a data object) need no shape.
    expect(needsLayout(WITH_DI.replace(/(<bpmn:process [^>]*>)/, '$1<bpmn:property id="prop_1" name="p" /><bpmn:dataObject id="do_1" />'))).toBe(false);
    // Not BPMN, or not XML: bpmn-js says what is wrong.
    // The layout lays out a file of one process; a file of several is drawn as it is.
    const second = '<bpmn:process id="other" isExecutable="false"><bpmn:task id="undrawn" /></bpmn:process>';
    expect(needsLayout(WITH_DI.replace(/(<\/bpmn:process>)/, `$1${second}`))).toBe(false);
    expect(needsLayout('<x/>')).toBe(false);
    expect(needsLayout('<<<')).toBe(false);
  });

  it("reads the fixture's flows and what its boundary event is attached to, with or without BPMNDI", () => {
    for (const xml of [NODI, WITH_DI]) {
      const g = graphOf(xml);
      expect(g.flows).toHaveLength(8);
      expect(g.flows).toContainEqual({ id: 'f4', source: 'ask_deadline', target: 'take_default' });
      expect([...g.boundaries]).toEqual([['ask_deadline', 'ask']]);
    }
  });

  it('marks what ran green, the question its deadline interrupted amber and the wait blue, with the flows taken', () => {
    const path = runPath(TIMED_OUT, graphOf(WITH_DI));
    expect(Object.fromEntries(path.marks)).toEqual({
      start: 'completed', log: 'completed', ask: 'timer', ask_deadline: 'completed', take_default: 'completed', merge: 'completed', wait: 'current',
    });
    expect([...path.flows].sort()).toEqual(['f1', 'f2', 'f4', 'f5', 'f6']);
    expect(path.counts.size).toBe(0);
  });

  it('marks a step cancelled some other way grey, and a step answered in time green', () => {
    const answered = [step('start', 'startEvent', 0, 0), step('log', 'serviceTask', 0, 1), step('ask', 'userTask', 1, 5), step('merge', 'exclusiveGateway', 5, 5), step('wait', 'intermediateTimer', 5, 9, true)];
    const path = runPath(answered, graphOf(NODI));
    expect(path.marks.get('ask')).toBe('completed');
    expect(path.marks.get('wait')).toBe('canceled');
    expect(path.flows.has('f3')).toBe(true);
    expect(path.flows.has('f4')).toBe(false);
  });

  it("doesn't draw a flow taken when its target was entered later by another route", () => {
    // The question answered in time: the merge was entered as it ended. The default's flow (f4) also ends at
    // take_default, which a later loop entered 30 s after the question ended, so f3's twin isn't taken.
    const steps = [step('start', 'startEvent', 0, 0), step('log', 'serviceTask', 0, 1), step('ask', 'userTask', 1, 5), step('merge', 'exclusiveGateway', 5, 5), step('take_default', 'serviceTask', 35, 36)];
    const path = runPath(steps, graphOf(NODI));
    expect(path.flows.has('f3')).toBe(true);
    expect(path.flows.has('f4')).toBe(false);
    const viaAsk = runPath([...steps.slice(0, 4), step('wait', 'intermediateTimer', 40, null)], { flows: [{ id: 'x', source: 'ask', target: 'wait' }], boundaries: new Map() });
    expect(viaAsk.flows.has('x')).toBe(false);
  });

  it("doesn't draw a loop's way back as taken when the step it goes back to started before the decision", () => {
    const g = { flows: [{ id: 'f_in', source: 'check', target: 'gw' }, { id: 'f_retry', source: 'gw', target: 'check' }, { id: 'f_exit', source: 'gw', target: 'end' }], boundaries: new Map() };
    const steps = [step('check', 'serviceTask', 0, 1), step('gw', 'exclusiveGateway', 1, 1), step('end', 'noneEndEvent', 1, 1)];
    const path = runPath(steps, g);
    expect([...path.flows].sort()).toEqual(['f_exit', 'f_in']);
  });

  it("draws only the route a gateway's decision took when a direct flow and a detour reach the same step", () => {
    const g = {
      flows: [{ id: 'f_in', source: 'review', target: 'gw' }, { id: 'f_direct', source: 'gw', target: 'merge' }, { id: 'f_to_fix', source: 'gw', target: 'fix' }, { id: 'f_from_fix', source: 'fix', target: 'merge' }],
      boundaries: new Map<string, string>(),
    };
    const detour = runPath([step('review', 'userTask', 0, 1), step('gw', 'exclusiveGateway', 1, 1), step('fix', 'serviceTask', 1, 2), step('merge', 'exclusiveGateway', 2, null)], g);
    expect([...detour.flows].sort()).toEqual(['f_from_fix', 'f_in', 'f_to_fix']);
    // A detour that took no time at all is still the route taken.
    const instant = runPath([step('review', 'userTask', 0, 1), step('gw', 'exclusiveGateway', 1, 1), step('fix', 'serviceTask', 1, 1), step('merge', 'exclusiveGateway', 1, null)], g);
    expect([...instant.flows].sort()).toEqual(['f_from_fix', 'f_in', 'f_to_fix']);
    const direct = runPath([step('review', 'userTask', 0, 1), step('gw', 'exclusiveGateway', 1, 1), step('merge', 'exclusiveGateway', 1, null)], g);
    expect([...direct.flows].sort()).toEqual(['f_direct', 'f_in']);
  });

  it('draws every branch that reached a parallel join, however much earlier one ended', () => {
    const g = {
      flows: [{ id: 'a_j', source: 'a', target: 'join' }, { id: 'b_j', source: 'b', target: 'join' }, { id: 'split_a', source: 'split', target: 'a' }, { id: 'split_b', source: 'split', target: 'b' }],
      boundaries: new Map<string, string>(),
      joins: new Set(['join']),
    };
    const path = runPath([step('split', 'parallelGateway', 0, 0), step('a', 'serviceTask', 0, 1), step('b', 'serviceTask', 0, 2), step('join', 'parallelGateway', 2, null)], g);
    expect([...path.flows].sort()).toEqual(['a_j', 'b_j', 'split_a', 'split_b']);
  });

  it('draws a detour of several steps, not the direct flow beside it, whatever their times', () => {
    const g = {
      flows: [{ id: 'direct', source: 'gw', target: 'merge' }, { id: 'to_x', source: 'gw', target: 'x' }, { id: 'x_y', source: 'x', target: 'y' }, { id: 'y_merge', source: 'y', target: 'merge' }],
      boundaries: new Map<string, string>(),
    };
    const path = runPath([step('gw', 'exclusiveGateway', 1, 1), step('x', 'serviceTask', 1, 1), step('y', 'serviceTask', 1, 1), step('merge', 'exclusiveGateway', 1, null)], g);
    expect([...path.flows].sort()).toEqual(['to_x', 'x_y', 'y_merge']);
  });

  it('draws a branch that reached a join long before the last one, and not a branch from an earlier pass', () => {
    const g = {
      flows: [{ id: 'a_j', source: 'a', target: 'join' }, { id: 'b_j', source: 'b', target: 'join' }],
      boundaries: new Map<string, string>(),
      joins: new Set(['join']),
    };
    const slow = runPath([step('a', 'serviceTask', 0, 1), step('b', 'serviceTask', 0, 30), step('join', 'parallelGateway', 30, null)], g);
    expect([...slow.flows].sort()).toEqual(['a_j', 'b_j']);
    // Second pass: only b ran again before the join's second entry, so a's earlier arrival isn't this firing's.
    const loop = runPath([step('a', 'serviceTask', 0, 1), step('b', 'serviceTask', 0, 2), step('join', 'parallelGateway', 2, 3), step('b', 'serviceTask', 40, 41), step('join', 'parallelGateway', 41, null)], g);
    expect([...loop.flows].sort()).toEqual(['a_j', 'b_j']);
    const second = runPath([step('b', 'serviceTask', 40, 41), step('join', 'parallelGateway', 41, null)], g);
    expect([...second.flows]).toEqual(['b_j']);
  });

  it("draws one sender into a shared end that doesn't wait for its branches", () => {
    const g = {
      flows: [
        { id: 'split_a', source: 'split', target: 'decide_a' }, { id: 'split_b', source: 'split', target: 'decide_b' },
        { id: 'a_end_a', source: 'decide_a', target: 'end_a' }, { id: 'a_shared', source: 'decide_a', target: 'shared' },
        { id: 'b_shared', source: 'decide_b', target: 'shared' },
      ],
      boundaries: new Map<string, string>(),
      joins: new Set<string>(),
    };
    const path = runPath([step('split', 'parallelGateway', 0, 0), step('decide_a', 'exclusiveGateway', 0, 1), step('end_a', 'noneEndEvent', 1, 1), step('decide_b', 'exclusiveGateway', 0, 2), step('shared', 'noneEndEvent', 2, 2)], g);
    expect(path.flows.has('b_shared')).toBe(true);
    expect(path.flows.has('a_shared')).toBe(false);
    expect(path.flows.has('a_end_a')).toBe(true);
  });

  it("keeps a direct flow taken between two detours, which a later visit to the detour doesn't hide", () => {
    const g = {
      flows: [{ id: 'direct', source: 'gw', target: 'merge' }, { id: 'to_x', source: 'gw', target: 'x' }, { id: 'x_merge', source: 'x', target: 'merge' }],
      boundaries: new Map<string, string>(),
    };
    const path = runPath([
      step('gw', 'exclusiveGateway', 0, 0), step('x', 'serviceTask', 0, 1), step('merge', 'exclusiveGateway', 1, 1),
      step('gw', 'exclusiveGateway', 2, 2), step('merge', 'exclusiveGateway', 2, 2),
      step('gw', 'exclusiveGateway', 3, 3), step('x', 'serviceTask', 3, null),
    ], g);
    expect([...path.flows].sort()).toEqual(['direct', 'to_x', 'x_merge']);
  });

  it('reads which gateways wait for their branches', () => {
    const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="p">
      <bpmn:parallelGateway id="split" /><bpmn:parallelGateway id="join" /><bpmn:exclusiveGateway id="xor" />
      <bpmn:sequenceFlow id="a" sourceRef="split" targetRef="join" /><bpmn:sequenceFlow id="b" sourceRef="split" targetRef="join" />
      <bpmn:sequenceFlow id="c" sourceRef="join" targetRef="xor" /><bpmn:sequenceFlow id="d" sourceRef="split" targetRef="xor" />
    </bpmn:process></bpmn:definitions>`;
    expect([...graphOf(xml).joins!]).toEqual(['join']);
  });

  it("marks each entry of a step by its own end, not the step's latest", () => {
    const g = graphOf(NODI);
    const first = step('ask', 'userTask', 1, 16, true);
    const timer = step('ask_deadline', 'boundaryTimer', 16, 16);
    const second = step('ask', 'userTask', 40, 45, true);
    const steps = [first, timer, second];
    expect(stepMark(first, steps, g)).toBe('timer');
    expect(stepMark(second, steps, g)).toBe('canceled');
    expect(runPath(steps, g).marks.get('ask')).toBe('canceled');
  });

  it('counts a step entered more than once, and draws it by its latest entry', () => {
    const looped = [step('log', 'serviceTask', 0, 1), step('log', 'serviceTask', 2, null)];
    const path = runPath(looped, graphOf(NODI));
    expect(path.counts.get('log')).toBe(2);
    expect(path.marks.get('log')).toBe('current');
  });
});

describe('BpmnDiagram', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeAll(() => {
    const css = globalThis as { CSS?: { escape?: (s: string) => string } };
    css.CSS ??= {};
    css.CSS.escape ??= (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);
  });
  beforeEach(() => {
    Object.assign(viewer, { imported: [], markers: [], overlays: [], options: [], destroyed: 0, fail: null });
    layout.mockReset().mockResolvedValue({ xml: WITH_DI, diagram: 'added' });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  const draw = async (props: React.ComponentProps<typeof import('./BpmnDiagram').default>) => {
    const { default: BpmnDiagram } = await import('./BpmnDiagram');
    await act(async () => { root.render(<BpmnDiagram {...props} />); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  };

  it('draws a file with BPMNDI as it is, asking for no layout', async () => {
    await draw({ xml: WITH_DI, name: 'process.bpmn', file: true });
    expect(layout).not.toHaveBeenCalled();
    expect(viewer.imported).toEqual([WITH_DI]);
    expect(host.querySelector('.bpmnv')?.getAttribute('data-state')).toBe('ok');
    expect(host.textContent).not.toContain('Laid out by termag');
  });

  it('lays out a file without BPMNDI first, and says so', async () => {
    await draw({ xml: NODI, name: 'process.bpmn', file: true });
    expect(layout).toHaveBeenCalledWith(NODI);
    expect(viewer.imported).toEqual([WITH_DI]);
    expect(host.textContent).toContain('Laid out by termag: this file has no diagram of its own.');
  });

  it('puts the run path on the diagram as markers, a badge per repeated step and a legend', async () => {
    const path = runPath([...TIMED_OUT, step('log', 'serviceTask', 30, 31)], graphOf(WITH_DI));
    await draw({ xml: WITH_DI, path, source: false });
    expect(viewer.markers).toContainEqual(['ask', 'ap-mark-timer']);
    expect(viewer.markers).toContainEqual(['wait', 'ap-mark-current']);
    expect(viewer.markers).toContainEqual(['log', 'ap-mark-completed']);
    expect(viewer.markers).toContainEqual(['f4', 'ap-flow-taken']);
    expect(viewer.overlays).toEqual([['log', '2×']]);
    expect([...host.querySelectorAll('.bpmnv-legend li')].map(li => li.textContent)).toEqual(['Ran', 'Interrupted by a timer', 'Current']);
    // No View source on an instance's diagram.
    expect(host.querySelector('.bpmnv-bar')).toBeNull();
  });

  it("shows the source with bpmn-js's error when it can't draw the file", async () => {
    viewer.fail = new Error('unparsable content <x> detected');
    await draw({ xml: WITH_DI, name: 'process.bpmn', file: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('unparsable content');
    expect(host.querySelector('.cv')?.textContent).toContain('bpmn:definitions');
  });

  it("shows only a short error, never the XML, when a diagram that offers no source can't be drawn", async () => {
    viewer.fail = new Error('no diagram to display');
    await draw({ xml: WITH_DI, name: 'proposal.bpmn', source: false });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't draw this diagram: no diagram to display");
    expect(host.querySelector('.cv')).toBeNull();
    expect(host.textContent).not.toContain('bpmn:definitions');
  });

  it('draws again after an error, once the file changes', async () => {
    // Without act, React renders the retry on its own schedule, after the already-loaded bpmn-js import resolves: the canvas
    // is not back yet when the import resolves, as in a browser.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const { default: BpmnDiagram } = await import('./BpmnDiagram');
    const state = () => host.querySelector('.bpmnv')?.getAttribute('data-state');
    const until = async (want: string) => { for (let i = 0; i < 100 && state() !== want; i++) await new Promise(r => setTimeout(r, 10)); };
    viewer.fail = new Error('unparsable content <x> detected');
    await draw({ xml: WITH_DI, name: 'process.bpmn', file: true });
    expect(state()).toBe('error');
    viewer.fail = null;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      root.render(<BpmnDiagram xml={`${WITH_DI}\n`} name="process.bpmn" file />);
      await until('ok');
    } finally { env.IS_REACT_ACT_ENVIRONMENT = true; }
    expect(state()).toBe('ok');
    expect(host.textContent).not.toContain('Drawing diagram');
    expect(viewer.destroyed).toBeGreaterThan(0);
  });

  it("shows the server's refusal when the layout is refused", async () => {
    layout.mockRejectedValue({ response: { status: 422, data: { error: "Couldn't lay this definition out: layout needs exactly one process (found 0)" } } });
    await draw({ xml: NODI, file: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('exactly one process');
  });
});
