// What a version's element diff adds, removes or changes (the approve preview's `diff`, ids only), summarised for the
// Approve panel: per pool of a factory (Q24), how many steps, gateways, events and flows, with the ids kept for a
// toggle. A factory's pools (participants) count as pools; the diff's own entries for settings, `(process)`,
// `(process <pool>)` and `(collaboration)`, count as settings, a pool's under that pool. Each id is looked up in the definitions given (the proposal, then the deployed one for removed ids); a
// pool is the participant whose process holds the element. Pure, like bpmnPath.ts: the XML is read with DOMParser.
import { BPMN_NS, parse } from './bpmnPath';

export type DiffKind = 'step' | 'gateway' | 'event' | 'flow' | 'pool' | 'setting' | 'other';

export interface DiffGroup {
  /** The participant id (the pool of `<slug>.<pool>`); null for a process of one, and for what is in no pool. */
  pool: string | null;
  counts: Record<DiffKind, number>;
  ids: string[];
}

const KINDS: DiffKind[] = ['step', 'gateway', 'event', 'flow', 'pool', 'setting', 'other'];

function kindOf(localName: string): DiffKind {
  if (/Task$/.test(localName) || localName === 'subProcess' || localName === 'callActivity' || localName === 'transaction') return 'step';
  if (/Gateway$/.test(localName)) return 'gateway';
  if (/Event$/.test(localName)) return 'event';
  if (localName === 'sequenceFlow' || localName === 'messageFlow') return 'flow';
  if (localName === 'participant') return 'pool';
  return 'other';
}

interface Found { pool: string | null; kind: DiffKind }

function indexOf(xml: string | null): Map<string, Found> {
  const out = new Map<string, Found>();
  const doc = xml ? parse(xml) : null;
  if (!doc) return out;
  const poolOf = new Map<string, string>();
  for (const p of Array.from(doc.getElementsByTagNameNS(BPMN_NS, 'participant'))) {
    const ref = p.getAttribute('processRef'); const id = p.getAttribute('id');
    if (ref && id) poolOf.set(ref, id);
  }
  for (const el of Array.from(doc.getElementsByTagNameNS(BPMN_NS, '*'))) {
    const id = el.getAttribute('id');
    if (!id || out.has(id)) continue;
    let process: Element | null = el.parentElement;
    while (process && !(process.namespaceURI === BPMN_NS && process.localName === 'process')) process = process.parentElement;
    const pool = process ? poolOf.get(process.getAttribute('id') ?? '') ?? null : null;
    out.set(id, { pool, kind: el.localName === 'process' ? 'other' : kindOf(el.localName) });
  }
  return out;
}

/** The ids grouped by pool, in the order the pools first appear, with what isn't in a pool last. */
export function diffSummary(ids: string[], xmls: Array<string | null>): DiffGroup[] {
  const indexes = xmls.map(indexOf);
  const groups = new Map<string | null, DiffGroup>();
  for (const id of ids) {
    // The backend's names for a definition's own settings (processes.ts diffVersions): a pool's are `(process <pool>)`.
    const setting = /^\((?:process(?: (.+))?|collaboration)\)$/.exec(id);
    const found: Found = setting ? { pool: setting[1] ?? null, kind: 'setting' }
      : indexes.map((ix) => ix.get(id)).find(Boolean) ?? { pool: null, kind: 'other' };
    let g = groups.get(found.pool);
    if (!g) {
      g = { pool: found.pool, counts: { step: 0, gateway: 0, event: 0, flow: 0, pool: 0, setting: 0, other: 0 }, ids: [] };
      groups.set(found.pool, g);
    }
    g.counts[found.kind]++;
    g.ids.push(id);
  }
  const all = [...groups.values()];
  return [...all.filter((g) => g.pool !== null), ...all.filter((g) => g.pool === null)];
}

/** "4 steps, 1 gateway, 2 events, 3 flows". */
export function summaryText(g: DiffGroup): string {
  return KINDS.filter((k) => g.counts[k] > 0).map((k) => `${g.counts[k]} ${k}${g.counts[k] === 1 ? '' : 's'}`).join(', ');
}
