// What a BPMN diagram needs that bpmn-js doesn't say: whether a file has a
// diagram at all (agents write BPMN without BPMNDI, and the file view lays it
// out first through POST /api/agent-processes/layout, Q3's ensureDiagram), and an
// instance's run path from the engine's /history/activity-instance rows, as
// marks on the diagram ("The process and instance
// pages"). Pure, with no bpmn-js: the XML is read with DOMParser, so it runs
// in a test as in the page.

/** Is this a `.bpmn` file the file view draws as a diagram? */
export function isBpmnPath(path: string): boolean {
  return /\.bpmn$/i.test(path);
}

export const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
const BPMNDI_NS = 'http://www.omg.org/spec/BPMN/20100524/DI';

/** Children of a process that have an id but no shape of their own, so a diagram without one is still complete. */
const NOT_DRAWN = new Set([
  'documentation', 'extensionElements', 'laneSet', 'property', 'ioSpecification', 'auditing', 'monitoring',
  'resourceRole', 'performer', 'humanPerformer', 'potentialOwner', 'correlationSubscription', 'dataObject',
]);

export function parse(xml: string): Document | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? null : doc;
}

/**
 * True when the definition is one process and has no diagram for some flow
 * element of it: bpmn-js would draw nothing (or part of it), so it is laid out
 * first. XML that doesn't parse is left to bpmn-js, whose error is shown.
 */
export function needsLayout(xml: string): boolean {
  const doc = parse(xml);
  if (!doc) return false;
  const shaped = new Set<string>();
  for (const tag of ['BPMNShape', 'BPMNEdge']) {
    for (const el of Array.from(doc.getElementsByTagNameNS(BPMNDI_NS, tag))) {
      const ref = el.getAttribute('bpmnElement');
      if (ref) shaped.add(ref);
    }
  }
  // The layout lays out a file of one process; bpmn-js draws a file of several as it is.
  const processes = Array.from(doc.getElementsByTagNameNS(BPMN_NS, 'process'));
  if (processes.length !== 1) return false;
  return processes.some((p) => Array.from(p.children).some((el) => {
    const id = el.getAttribute('id');
    return el.namespaceURI === BPMN_NS && !!id && !NOT_DRAWN.has(el.localName) && !shaped.has(id);
  }));
}

/** The shape of the process the run path needs: sequence flows and what each boundary event is attached to. */
export interface ProcessGraph {
  flows: Array<{ id: string; source: string; target: string }>;
  /** boundary event id → the activity it is attached to */
  boundaries: Map<string, string>;
  /** parallel, inclusive and complex gateways with several incoming flows: the elements that wait for their branches */
  joins?: Set<string>;
}

const JOINING = new Set(['parallelGateway', 'inclusiveGateway', 'complexGateway']);

export function graphOf(xml: string): ProcessGraph {
  const doc = parse(xml);
  const graph: ProcessGraph = { flows: [], boundaries: new Map(), joins: new Set() };
  if (!doc) return graph;
  for (const f of Array.from(doc.getElementsByTagNameNS(BPMN_NS, 'sequenceFlow'))) {
    const id = f.getAttribute('id'); const source = f.getAttribute('sourceRef'); const target = f.getAttribute('targetRef');
    if (id && source && target) graph.flows.push({ id, source, target });
  }
  const incoming = new Map<string, number>();
  for (const f of graph.flows) incoming.set(f.target, (incoming.get(f.target) ?? 0) + 1);
  for (const kind of JOINING) {
    for (const g of Array.from(doc.getElementsByTagNameNS(BPMN_NS, kind))) {
      const id = g.getAttribute('id');
      if (id && (incoming.get(id) ?? 0) > 1) graph.joins!.add(id);
    }
  }
  for (const b of Array.from(doc.getElementsByTagNameNS(BPMN_NS, 'boundaryEvent'))) {
    const id = b.getAttribute('id'); const host = b.getAttribute('attachedToRef');
    if (id && host) graph.boundaries.set(id, host);
  }
  return graph;
}

/** One row of the engine's activity history, as the instance view sends it. */
export interface PathStep {
  activityId: string;
  activityType: string;
  startedAt: string;
  endedAt: string | null;
  canceled: boolean;
}

/**
 * How an element is drawn: `completed` (it ran: green), `timer` (a boundary
 * timer interrupted it: amber), `current` (the instance is there now: blue),
 * or `canceled` (ended some other way, e.g. the instance was cancelled: grey).
 */
export type StepMark = 'completed' | 'timer' | 'current' | 'canceled';

export const MARK_LABEL: Record<StepMark, string> = {
  completed: 'Ran',
  timer: 'Interrupted by a timer',
  current: 'Current',
  canceled: 'Cancelled',
};

export interface RunPath {
  /** element id → how it is drawn, by its latest entry */
  marks: Map<string, StepMark>;
  /** element id → times entered, for those entered more than once */
  counts: Map<string, number>;
  /** sequence flows the instance took */
  flows: Set<string>;
}

/** The engine's timestamps ("2026-12-09T10:00:00.000+0000") as milliseconds. */
export function ms(t: string): number {
  return Date.parse(t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
}

/** A timer that fired within this window of a step's end ended it; a step entered within it of another's end came from it. */
export const FIRED_WITHIN_MS = 2000;

function isTimerBoundary(s: PathStep): boolean {
  return s.activityType === 'boundaryTimer';
}

/** The mark for one entry: open is `current`; a cancelled entry is `timer` when a boundary timer attached to it fired as it ended. */
export function stepMark(step: PathStep, steps: PathStep[], graph: ProcessGraph): StepMark {
  if (step.endedAt === null) return 'current';
  if (!step.canceled) return 'completed';
  const end = ms(step.endedAt);
  const byTimer = steps.some((t) => isTimerBoundary(t) && graph.boundaries.get(t.activityId) === step.activityId && Math.abs(ms(t.startedAt) - end) <= FIRED_WITHIN_MS);
  return byTimer ? 'timer' : 'canceled';
}

/**
 * The run path. An element is drawn by its latest entry (`current` while any entry is open). A flow is taken
 * when its source ran to completion and its target was entered as the source ended, not before: the engine moves on in
 * the same transaction, so a target entered later came by another route. When more than one source ended just before
 *  a target's entry, a source whose token went on through a later one of them didn't send it, and an element that
 * doesn't wait for its branches was entered by the one that ended last.
 */
export function runPath(steps: PathStep[], graph: ProcessGraph): RunPath {
  const byElement = new Map<string, PathStep[]>();
  for (const s of steps) byElement.set(s.activityId, [...(byElement.get(s.activityId) ?? []), s]);
  const marks = new Map<string, StepMark>();
  const counts = new Map<string, number>();
  for (const [id, list] of byElement) {
    const ordered = [...list].sort((a, b) => ms(a.startedAt) - ms(b.startedAt));
    if (ordered.length > 1) counts.set(id, ordered.length);
    const latest = ordered[ordered.length - 1];
    marks.set(id, ordered.some((s) => s.endedAt === null) ? 'current' : stepMark(latest, steps, graph));
  }
  const flows = new Set<string>();
  const into = new Map<string, Array<{ id: string; source: string }>>();
  const out = new Map<string, string[]>();
  for (const f of graph.flows) {
    into.set(f.target, [...(into.get(f.target) ?? []), { id: f.id, source: f.source }]);
    out.set(f.source, [...(out.get(f.source) ?? []), f.target]);
  }
  /** Can a token go from `from` to `to` along sequence flows, without passing through `via`? */
  const leadsTo = (from: string, to: string, via: string): boolean => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length) {
      for (const next of out.get(queue.shift()!) ?? []) {
        if (next === to) return true;
        if (next !== via && !seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return false;
  };
  for (const [target, incoming] of into) {
    for (const entered of byElement.get(target) ?? []) {
      const enteredAt = ms(entered.startedAt);
      const isJoin = graph.joins?.has(target) === true;
      const previousEntry = Math.max(-Infinity, ...(byElement.get(target) ?? []).map((e) => ms(e.startedAt)).filter((t) => t < enteredAt));
      // Each visit to a source that ended at or just before this entry may have sent it.
      const sent: Array<{ id: string; source: string; started: number; ended: number }> = [];
      for (const f of incoming) {
        for (const s of byElement.get(f.source) ?? []) {
          if (s.endedAt === null || s.canceled) continue;
          const ended = ms(s.endedAt);
          const d = enteredAt - ended;
          // A join waits for its branches, so a branch that finished any time since its previous firing arrived with this one.
          const reached = isJoin ? ended <= enteredAt && ended > previousEntry : d >= 0 && d <= FIRED_WITHIN_MS;
          if (reached) sent.push({ id: f.id, source: f.source, started: ms(s.startedAt), ended });
        }
      }
      // A visit whose token went on through a later visit among them (a gateway's direct flow beside a detour that
      // ran) didn't send this entry.
      const sendable = sent.filter((c) => !sent.some((d) => d.source !== c.source && d.started >= c.ended && leadsTo(c.source, d.source, target)));
      // A join waits for its branches, so each of them arrived. Any other element is entered once per token: the one that came last.
      const arrived = isJoin ? sendable : sendable.filter((c) => c.ended === Math.max(...sendable.map((x) => x.ended)));
      for (const c of arrived) flows.add(c.id);
    }
  }
  return { marks, counts, flows };
}
