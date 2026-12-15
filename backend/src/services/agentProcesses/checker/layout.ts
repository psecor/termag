// Adds BPMN DI (shapes and edges) to a process definition that has none, so people can see it as a
// diagram. Ported from the T7 spike's tools/layout.mjs, which used elkjs. elkjs is EPL-2.0 (or
// GPL-3.0), outside the licences termag takes (Apache, MIT, BSD), so this lays out with
// @dagrejs/dagre (MIT), also a layered (Sugiyama) layout. The spike's note still holds:
// bpmn-auto-layout@1.3.0 draws no edges without <bpmn:incoming>/<bpmn:outgoing> and crashed on this
// graph's loops and boundary events.

import { Graph, layout as dagreLayout } from '@dagrejs/dagre';
import { createModdle } from './termagProperties';
import { children, type El } from './rules';

export interface LayoutOptions {
  /** Lay out again even when every element already has a shape. */
  force?: boolean;
  /**
   * Insert an explicit merge gateway wherever several flows enter a node that isn't a gateway, or an
   * exclusive gateway that also forks (bpmnlint's fake-join / no-gateway-join-fork). It changes the
   * graph a person approves, so it's off unless the caller asks.
   */
  insertMerges?: boolean;
}

export interface LayoutResult {
  xml: string;
  /** kept: the input already had a complete diagram and is returned unchanged. */
  diagram: 'kept' | 'added' | 'replaced';
  nodes: number;
  boundaries: number;
  flows: number;
  /** Ids of merge gateways `insertMerges` added. */
  inserted: string[];
}

const MARGIN = 40;
const size = (t: string): [number, number] => (/Task$/.test(t) ? [100, 80] : /Gateway$/.test(t) ? [50, 50] : [36, 36]);
type Pt = { x: number; y: number };

/** Returns the definition with a diagram. Throws when the XML doesn't parse or has no process. */
export async function ensureDiagram(xml: string, opts: LayoutOptions = {}): Promise<LayoutResult> {
  const moddle = createModdle();
  const { rootElement: defs } = await moddle.fromXML(xml);
  const procs = ((defs as El).rootElements ?? []).filter((e: El) => e.$type === 'bpmn:Process');
  if (procs.length !== 1) throw new Error(`layout needs exactly one process (found ${procs.length})`);
  const proc = procs[0];
  const d = defs as El;

  const existing = (d.diagrams ?? []).find((x: El) => x.plane?.bpmnElement === proc);
  const shaped = new Set((existing?.plane?.planeElement ?? []).map((p: El) => p.bpmnElement));
  const complete = !!existing && (proc.flowElements ?? []).every((e: El) => shaped.has(e));
  const count = () => {
    const els: El[] = proc.flowElements ?? [];
    return {
      nodes: els.filter((e) => e.$type !== 'bpmn:SequenceFlow' && e.$type !== 'bpmn:BoundaryEvent').length,
      boundaries: els.filter((e) => e.$type === 'bpmn:BoundaryEvent').length,
      flows: els.filter((e) => e.$type === 'bpmn:SequenceFlow').length,
    };
  };
  if (complete && !opts.force && !opts.insertMerges) return { xml, diagram: 'kept', ...count(), inserted: [] };

  const inserted = opts.insertMerges ? insertMergeGateways(moddle, proc) : [];
  // Diagram ids are document ids too, so each must be one no model element already has.
  const taken = modelIds(d);
  const fresh = (base: string) => {
    let id = base;
    for (let i = 2; taken.has(id); i++) id = `${base}_${i}`;
    taken.add(id);
    return id;
  };
  const els: El[] = proc.flowElements ?? [];
  const nodes = els.filter((e) => e.$type !== 'bpmn:SequenceFlow' && e.$type !== 'bpmn:BoundaryEvent');
  const boundaries = els.filter((e) => e.$type === 'bpmn:BoundaryEvent');
  const flows = els.filter((e) => e.$type === 'bpmn:SequenceFlow' && e.sourceRef && e.targetRef);

  // Model-written BPMN usually omits <bpmn:incoming>/<bpmn:outgoing>. Engines don't need them, but
  // bpmnlint and bpmn-js tooling do.
  for (const f of flows) {
    if (!(f.sourceRef.outgoing ||= []).includes(f)) f.sourceRef.outgoing.push(f);
    if (!(f.targetRef.incoming ||= []).includes(f)) f.targetRef.incoming.push(f);
  }

  // A boundary event is drawn on its host's bottom edge; its flows are laid out as leaving the host.
  const hostOf = (e: El): El => (e.$type === 'bpmn:BoundaryEvent' && e.attachedToRef ? e.attachedToRef : e);
  const g = new Graph({ multigraph: true });
  g.setGraph({ rankdir: 'LR', nodesep: 50, ranksep: 70, edgesep: 20, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) {
    const [width, height] = size(n.$type);
    g.setNode(n.id, { width, height });
  }
  for (const f of flows) {
    const s = hostOf(f.sourceRef), t = hostOf(f.targetRef);
    if (g.hasNode(s.id) && g.hasNode(t.id)) g.setEdge(s.id, t.id, {}, f.id);
  }
  dagreLayout(g);

  // dagre gives centres; BPMN wants top-left corners. Shift everything so the top-left is at MARGIN.
  const pos = new Map<string, { x: number; y: number; width: number; height: number }>();
  for (const n of nodes) {
    const p = g.node(n.id);
    pos.set(n.id, { x: p.x - p.width / 2, y: p.y - p.height / 2, width: p.width, height: p.height });
  }
  const edgePts = new Map<string, Pt[]>();
  for (const f of flows) {
    const s = hostOf(f.sourceRef), t = hostOf(f.targetRef);
    const e = g.hasNode(s.id) && g.hasNode(t.id) ? g.edge({ v: s.id, w: t.id, name: f.id }) : undefined;
    edgePts.set(f.id, (e?.points ?? []).map((p: Pt) => ({ x: p.x, y: p.y })));
  }
  const all: Pt[] = [...pos.values(), ...[...edgePts.values()].flat()];
  const dx = MARGIN - Math.min(MARGIN, ...all.map((p) => p.x));
  const dy = MARGIN - Math.min(MARGIN, ...all.map((p) => p.y));
  for (const p of pos.values()) { p.x += dx; p.y += dy; }
  for (const pts of edgePts.values()) for (const p of pts) { p.x += dx; p.y += dy; }

  const shapes: El[] = [];
  const bounds = (x: number, y: number, width: number, height: number) =>
    moddle.create('dc:Bounds', { x: Math.round(x), y: Math.round(y), width, height });
  for (const n of nodes) {
    const p = pos.get(n.id)!;
    const s = moddle.create('bpmndi:BPMNShape', { id: fresh(`${n.id}_di`), bpmnElement: n, bounds: bounds(p.x, p.y, p.width, p.height) });
    if (n.$type === 'bpmn:ExclusiveGateway') (s as El).isMarkerVisible = true;
    shapes.push(s);
  }
  const bottomOf = new Map<string, Pt>();
  for (const host of nodes) {
    const bs = boundaries.filter((b) => b.attachedToRef === host);
    const p = pos.get(host.id)!;
    bs.forEach((b, i) => {
      const cx = p.x + (p.width * (i + 1)) / (bs.length + 1), cy = p.y + p.height;
      shapes.push(moddle.create('bpmndi:BPMNShape', { id: fresh(`${b.id}_di`), bpmnElement: b, bounds: bounds(cx - 18, cy - 18, 36, 36) }));
      bottomOf.set(b.id, { x: cx, y: cy + 18 });
    });
  }

  const edges: El[] = [];
  for (const f of flows) {
    let pts = edgePts.get(f.id) ?? [];
    const from = bottomOf.get(f.sourceRef.id);
    if (from && pts.length) {
      // Start at the boundary event and go down, then across.
      pts = [from, { x: from.x, y: pts[1]?.y ?? pts[pts.length - 1].y }, ...pts.slice(1)];
    }
    edges.push(moddle.create('bpmndi:BPMNEdge', {
      id: fresh(`${f.id}_di`),
      bpmnElement: f,
      waypoint: orthogonal(pts).map((p) => moddle.create('dc:Point', { x: Math.round(p.x), y: Math.round(p.y) })),
    }));
  }

  d.diagrams = [moddle.create('bpmndi:BPMNDiagram', {
    id: fresh('diagram'),
    plane: moddle.create('bpmndi:BPMNPlane', { id: fresh('plane'), bpmnElement: proc, planeElement: [...shapes, ...edges] }),
  })];
  const out = await moddle.toXML(d, { format: true });
  return { xml: out.xml, diagram: existing ? 'replaced' : 'added', nodes: nodes.length, boundaries: boundaries.length, flows: flows.length, inserted };
}

/** The ids of every element in the document except its diagrams, which the layout replaces. */
function modelIds(defs: El): Set<string> {
  const ids = new Set<string>();
  const seen = new Set<El>();
  const walk = (e: El) => {
    if (!e || typeof e !== 'object' || seen.has(e)) return;
    seen.add(e);
    if (typeof e.id === 'string') ids.add(e.id);
    for (const ch of children(e)) if (ch.$type !== 'bpmndi:BPMNDiagram') walk(ch);
  };
  walk(defs);
  return ids;
}

/** Turns a polyline into horizontal and vertical segments (across, down, across). */
function orthogonal(pts: Pt[]): Pt[] {
  if (pts.length < 2) return pts;
  const out: Pt[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const p = out[out.length - 1], q = pts[i];
    if (Math.round(p.x) !== Math.round(q.x) && Math.round(p.y) !== Math.round(q.y)) {
      const mx = (p.x + q.x) / 2;
      out.push({ x: mx, y: p.y }, { x: mx, y: q.y });
    }
    out.push(q);
  }
  return out;
}

/**
 * Where several flows enter a node that isn't a gateway, or an exclusive gateway that also forks,
 * route them through a new exclusive merge gateway `join_<id>`. Exclusive merges only: inserting one
 * before a parallel or inclusive gateway would stop it from waiting for its branches (the spike's
 * layout.mjs did that to a joining-and-forking gateway of any kind). Returns the inserted ids.
 */
export function insertMergeGateways(moddle: ReturnType<typeof createModdle>, proc: El): string[] {
  const fl: El[] = proc.flowElements;
  const seqs = fl.filter((e) => e.$type === 'bpmn:SequenceFlow');
  const added: string[] = [];
  const ids = new Set(fl.map((e) => e.id));
  for (const node of fl.filter((e) => e.$type !== 'bpmn:SequenceFlow')) {
    const inc = seqs.filter((f) => f.targetRef === node);
    if (inc.length < 2) continue;
    const isGw = /Gateway$/.test(node.$type);
    const forks = seqs.filter((f) => f.sourceRef === node).length > 1;
    if (isGw && !(node.$type === 'bpmn:ExclusiveGateway' && forks)) continue;
    let id = `join_${node.id}`;
    while (ids.has(id)) id += '_';
    ids.add(id);
    const join = moddle.create('bpmn:ExclusiveGateway', { id }) as El;
    fl.splice(fl.indexOf(node), 0, join);
    for (const f of inc) {
      f.targetRef = join;
      if (node.incoming) node.incoming = node.incoming.filter((x: El) => x !== f);
    }
    const flow = moddle.create('bpmn:SequenceFlow', { id: `f_${id}`, sourceRef: join, targetRef: node }) as El;
    fl.push(flow);
    added.push(id);
  }
  return added;
}
