// The process-definition checker (plan-v2 Q3): parses a BPMN document with bpmn-moddle and runs
// termag's rules (rules.ts). Pure: no I/O, no engine, no flag. Its callers (Q5's version API, the
// authoring loop) decide what a failure means; nothing deploys with a violation.
//
//   const r = await checkBpmn(xml, { knownTopics: new Set(['agent.upgrader', 'check.alert-fixed']) });
//   if (!r.ok) for (const v of r.violations) console.log(v.elementId, v.rule, v.message);

import { createModdle, readTermag, type TermagAttributes } from './termagProperties';
import { RULES, type El, type RuleContext, type RuleId, type Violation } from './rules';

export type { RuleId, Violation } from './rules';

export interface CheckOptions {
  /**
   * Every external-task topic the orchestrator can run: `agent.<role>` for each role in the role
   * library, and the `op.*` and `check.*` names in the worker's registry. A topic not listed is a
   * violation. Required: there is no default list, so a caller can't pass a definition by omission.
   */
  knownTopics: Iterable<string>;
  /**
   * The process's slug, the `<process>` of its message start names (`<process>/<record kind>`).
   * Without it, a message start is checked for the form only.
   */
  processName?: string;
}

export interface CheckResult {
  ok: boolean;
  violations: Violation[];
  /** Observations that aren't violations (e.g. "no done state"). */
  notes: string[];
  /** The process's id, when there is exactly one. */
  processId?: string;
  stats: { questions: number; waits: number; agentSteps: number; doneStates: number; hasDiagram: boolean };
}

/** Parse failures throw in moddle; this returns them as an `xml` violation instead. */
export async function checkBpmn(xml: string, opts: CheckOptions): Promise<CheckResult> {
  const violations: Violation[] = [];
  const notes: string[] = [];
  const err = (rule: RuleId, id: string | undefined, message: string) => {
    violations.push({ rule, elementId: id || '(definitions)', message });
  };
  const empty = { questions: 0, waits: 0, agentSteps: 0, doneStates: 0, hasDiagram: false };

  let defs: El;
  try {
    const parsed = await createModdle().fromXML(xml);
    defs = parsed.rootElement;
    for (const w of parsed.warnings as El[]) {
      err('xml', w.element?.id, String(w.message).split('\n')[0]);
    }
  } catch (e) {
    err('xml', '(definitions)', String((e as Error).message).split('\n')[0]);
    return { ok: false, violations, notes, stats: empty };
  }
  if (defs?.$type !== 'bpmn:Definitions') {
    err('xml', '(definitions)', 'the document is not <bpmn:definitions>');
    return { ok: false, violations, notes, stats: empty };
  }

  const procs = (defs.rootElements ?? []).filter((r: El) => r.$type === 'bpmn:Process');
  const proc = procs[0];
  const els: El[] = proc?.flowElements ?? [];
  const flows = els.filter((e) => e.$type === 'bpmn:SequenceFlow');
  const nodes = els.filter((e) => e.$type !== 'bpmn:SequenceFlow');
  const outMap = new Map<El, El[]>(), incMap = new Map<El, El[]>(), bMap = new Map<El, El[]>();
  const push = (m: Map<El, El[]>, k: El, v: El) => { if (!k) return; const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  for (const f of flows) { push(outMap, f.sourceRef, f); push(incMap, f.targetRef, f); }
  for (const n of nodes) if (n.$type === 'bpmn:BoundaryEvent') push(bMap, n.attachedToRef, n);
  const attrCache = new Map<El, TermagAttributes>();

  const ctx: RuleContext = {
    defs,
    proc,
    nodes,
    flows,
    out: (n) => outMap.get(n) ?? [],
    inc: (n) => incMap.get(n) ?? [],
    boundaries: (n) => bMap.get(n) ?? [],
    attrs: (n) => { let a = attrCache.get(n); if (!a) { a = readTermag(n); attrCache.set(n, a); } return a; },
    knownTopics: new Set(opts.knownTopics),
    processName: opts.processName ?? null,
    err,
    note: (m) => notes.push(m),
  };
  if (proc) for (const rule of RULES) rule(ctx);
  else err('subset', '(definitions)', 'the definition has no process');

  const plane = (defs.diagrams ?? []).find((d: El) => d.plane?.bpmnElement === proc)?.plane;
  const shaped = new Set((plane?.planeElement ?? []).map((p: El) => p.bpmnElement));
  return {
    ok: violations.length === 0,
    violations,
    notes,
    processId: procs.length === 1 ? proc.id : undefined,
    stats: {
      questions: nodes.filter((e) => e.$type === 'bpmn:UserTask').length,
      waits: nodes.filter((e) => e.$type === 'bpmn:ReceiveTask').length,
      agentSteps: nodes.filter((e) => e.$type === 'bpmn:ServiceTask' && ctx.attrs(e).family === 'agent').length,
      doneStates: nodes.filter((e) => e.$type === 'bpmn:EndEvent' && String(e.id).startsWith('end_done')).length,
      hasDiagram: !!plane && els.every((e) => shaped.has(e)),
    },
  };
}

/** One line per violation, as the spike's check.mjs printed them. For the CLI and demos. */
export function formatViolations(r: CheckResult, label = 'definition'): string {
  if (r.ok) {
    const s = r.stats;
    return `${label}: OK (${s.questions} questions, ${s.waits} waits, ${s.agentSteps} agent steps, ${s.doneStates} done state(s))`
      + r.notes.map((n) => `\n  note: ${n}`).join('');
  }
  const w = Math.max(...r.violations.map((v) => v.elementId.length), 8);
  const rw = Math.max(...r.violations.map((v) => v.rule.length), 4);
  return `${label}: ${r.violations.length} violation(s)\n`
    + r.violations.map((v) => `  ${v.elementId.padEnd(w)}  ${v.rule.padEnd(rw)}  ${v.message}`).join('\n');
}
