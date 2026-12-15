// termag's rules for a process definition. Each rule reads the parsed definition through a
// `RuleContext` and reports violations against element ids. They are whitelists: anything a rule
// doesn't know how to judge is a violation, not a pass, because the checker is the only thing between
// a model-written BPMN and a deploy apart from the person reading the diff (plan-v2, "Risks").
//
// Ported from the T7 spike's tools/check.mjs (wait-deadline, R-5, outcomes, gateway, no-code, R-9),
// plus plan-v2 Q3's topic, expression and timer rules, the BPMN subset, the session-key rule, and the
// deploy rule: what Operaton 2.2.2 refuses at deploy, each case backed by a testdata/deploy-fail-*.bpmn
// fixture whose header holds the engine's response.

import { checkExpressionsIn, isSingleExpression, outcomeTest } from './expressions';
import { parallelPairs, type ConcGraph, type ParallelFinding } from './concurrency';
import {
  NAMESPACE_PREFIXES, OUTCOME_RE, SESSION_KEY_RE, TERMAG_PREFIX, TERMAG_PROPERTIES, TOPIC_RE,
  genericAttr, operatonProperties, ownAttrs, type TermagAttributes,
} from './termagProperties';
import { parseStartMessageName, startMessageName } from '../model';

export type RuleId =
  | 'xml' // the document doesn't parse, or has duplicate ids or dangling references
  | 'namespace' // a namespace other than BPMN's and Operaton's, or one bound to another prefix
  | 'subset' // an element, event or root element outside the supported BPMN subset
  | 'no-code' // scripts, listeners, connectors, Java classes, delegates, expressions as steps
  | 'operaton-attr' // an Operaton attribute or extension element not allowed on this element
  | 'termag-property' // a termag.* property misplaced, malformed, unknown, unprefixed or set twice
  | 'topic' // an external task topic outside agent.*/op.*/check.*, or not known
  | 'expression' // an expression outside the whitelist
  | 'timer' // a timer with no (or a malformed) duration, date or cycle
  | 'wait-deadline' // a wait with no interrupting deadline
  | 'R-5' // a question without a tier-3 default and deadline or a tier-4 escalation
  | 'outcomes' // an agent step's declared outcomes and its gateway's flows disagree, or a one-outcome step doesn't flow straight on
  | 'gateway' // a forking gateway with an unconditional, non-default flow
  | 'R-9' // a done end event reachable other than through an outside check
  | 'deploy' // a shape Operaton's parser refuses when the definition is deployed
  | 'session-key' // two agent steps with the same session key can run in parallel
  | 'start-message'; // a message start not named <this process>/<record kind>

export interface Violation {
  rule: RuleId;
  /** The element the violation is about; `(definitions)` for document-level ones. */
  elementId: string;
  message: string;
}

// moddle elements, loosely typed: see termagProperties.ts.
export type El = any;

export interface RuleContext {
  defs: El;
  proc: El;
  /** Flow nodes (no sequence flows), in document order. */
  nodes: El[];
  flows: El[];
  out(n: El): El[];
  inc(n: El): El[];
  boundaries(n: El): El[];
  attrs(n: El): TermagAttributes;
  knownTopics: ReadonlySet<string>;
  /** The process's slug, when the caller knows it (CheckOptions.processName). */
  processName: string | null;
  err(rule: RuleId, id: string | undefined, message: string): void;
  note(message: string): void;
}

const idOf = (e: El): string => (typeof e?.id === 'string' && e.id ? e.id : '(no id)');
const isTimer = (b: El) => b.eventDefinitions?.some((d: El) => d.$type === 'bpmn:TimerEventDefinition');
const isInterrupting = (b: El) => b.cancelActivity !== false;
const defTypes = (e: El): string[] => (e.eventDefinitions ?? []).map((d: El) => d.$type);

// ---------------------------------------------------------------- namespaces

export function namespaceRule(c: RuleContext): void {
  const seen = new Set<El>();
  const walk = (e: El, owner: string) => {
    if (!e || typeof e !== 'object' || seen.has(e)) return;
    seen.add(e);
    const id = typeof e.id === 'string' ? e.id : owner;
    const prefix = typeof e.$type === 'string' ? e.$type.split(':')[0] : undefined;
    if (prefix && !(prefix in NAMESPACE_PREFIXES)) c.err('namespace', id, `element <${e.$type}> is in an unknown namespace`);
    for (const [k, v] of Object.entries(ownAttrs(e))) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        const p = k === 'xmlns' ? '' : k.slice(6);
        const want = p === '' ? NAMESPACE_PREFIXES.bpmn : NAMESPACE_PREFIXES[p];
        if (v !== want) {
          c.err('namespace', id, want
            ? `xmlns:${p} must be ${want} (got ${String(v)})`
            : p === 'termag'
              ? 'there is no termag namespace: termag settings are <operaton:property name="termag.*"> extension properties'
              : `namespace ${p ? `prefix "${p}"` : 'default'} (${String(v)}) is not allowed; use only ${Object.keys(NAMESPACE_PREFIXES).join(', ')}`);
        }
        continue;
      }
      const ap = k.includes(':') ? k.split(':')[0] : undefined;
      if (ap && !(ap in NAMESPACE_PREFIXES)) c.err('namespace', id, `attribute ${k} is in an unknown namespace`);
    }
    for (const child of children(e)) walk(child, id);
  };
  walk(c.defs, '(definitions)');
}

/** Contained (not referenced) child elements of a moddle element, generic ones included. */
export function children(e: El): El[] {
  const out: El[] = [];
  const props = e.$descriptor?.properties ?? [];
  for (const p of props) {
    if (p.isReference || p.isAttr) continue;
    const v = e[p.name];
    if (Array.isArray(v)) out.push(...v.filter((x) => x && typeof x === 'object' && x.$type));
    else if (v && typeof v === 'object' && v.$type) out.push(v);
  }
  for (const ch of e.$children ?? []) out.push(ch);
  return out;
}

// ---------------------------------------------------------------- the BPMN subset

const FLOW_NODE_TYPES = new Set([
  'bpmn:StartEvent', 'bpmn:EndEvent', 'bpmn:IntermediateCatchEvent', 'bpmn:IntermediateThrowEvent', 'bpmn:BoundaryEvent',
  'bpmn:ServiceTask', 'bpmn:UserTask', 'bpmn:ReceiveTask', 'bpmn:BusinessRuleTask',
  'bpmn:ExclusiveGateway', 'bpmn:ParallelGateway', 'bpmn:InclusiveGateway', 'bpmn:EventBasedGateway',
]);
const EVENT_DEFS: Record<string, string[]> = {
  'bpmn:StartEvent': ['bpmn:MessageEventDefinition', 'bpmn:TimerEventDefinition'],
  'bpmn:EndEvent': ['bpmn:TerminateEventDefinition'],
  'bpmn:IntermediateCatchEvent': ['bpmn:MessageEventDefinition', 'bpmn:TimerEventDefinition'],
  'bpmn:IntermediateThrowEvent': [],
  'bpmn:BoundaryEvent': ['bpmn:MessageEventDefinition', 'bpmn:TimerEventDefinition'],
};
const SCRIPTISH = new Set(['bpmn:ScriptTask', 'bpmn:Task', 'bpmn:SendTask', 'bpmn:ManualTask', 'bpmn:CallActivity']);
const ARTIFACTS = new Set(['bpmn:TextAnnotation', 'bpmn:Association', 'bpmn:Group']);

export function subsetRule(c: RuleContext): void {
  const procs = (c.defs.rootElements ?? []).filter((r: El) => r.$type === 'bpmn:Process');
  if (procs.length !== 1) c.err('subset', '(definitions)', `a definition has exactly one process (found ${procs.length})`);
  for (const r of c.defs.rootElements ?? []) {
    if (r.$type !== 'bpmn:Process' && r.$type !== 'bpmn:Message') {
      c.err('subset', idOf(r), `root element <${r.$type}> is not supported (only one process and its messages)`);
    }
  }
  if (c.proc && c.proc.isExecutable !== true) c.err('subset', idOf(c.proc), 'the process must be isExecutable="true"');
  for (const a of c.proc?.artifacts ?? []) if (!ARTIFACTS.has(a.$type)) c.err('subset', idOf(a), `<${a.$type}> is not supported`);
  for (const p of ['ioSpecification', 'properties', 'resources', 'correlationSubscriptions']) {
    const v = c.proc?.[p];
    if (v && (!Array.isArray(v) || v.length)) c.err('subset', idOf(c.proc), `process <${p}> is not supported`);
  }
  for (const n of c.nodes) {
    const t = n.$type;
    if (SCRIPTISH.has(t)) {
      c.err(t === 'bpmn:ScriptTask' ? 'no-code' : 'subset', idOf(n), t === 'bpmn:ScriptTask'
        ? 'script tasks are not allowed: model-written code never runs in the engine'
        : `<${t}> is not supported; use an external service task (op.*, check.* or agent.*)`);
      continue;
    }
    if (!FLOW_NODE_TYPES.has(t)) { c.err('subset', idOf(n), `<${t}> is not supported in v0 (sub-processes, data objects and event sub-processes included)`); continue; }
    if (n.loopCharacteristics) c.err('subset', idOf(n), 'loops and multi-instance markers are not supported in v0');
    if (n.isForCompensation) c.err('subset', idOf(n), 'compensation is not supported');
    const allowed = EVENT_DEFS[t];
    if (allowed) {
      const ds = n.eventDefinitions ?? [];
      if (ds.length > 1) c.err('subset', idOf(n), 'an event has at most one event definition');
      for (const d of ds) if (!allowed.includes(d.$type)) c.err('subset', idOf(n), `<${d.$type}> is not supported on <${t}>`);
      if (t === 'bpmn:IntermediateCatchEvent' && ds.length === 0) c.err('subset', idOf(n), 'a catch event needs a message or timer definition');
      if (t === 'bpmn:BoundaryEvent' && ds.length === 0) c.err('subset', idOf(n), 'a boundary event needs a message or timer definition');
      if (n.eventDefinitionRefs?.length) c.err('subset', idOf(n), 'eventDefinitionRef is not supported');
    }
    if (t === 'bpmn:BusinessRuleTask' && !n.$attrs?.['operaton:decisionRef']) {
      c.err('subset', idOf(n), 'a business rule task must call a DMN decision (operaton:decisionRef)');
    }
  }
  const flowNodes = new Set(c.nodes);
  for (const f of c.flows) {
    if (!f.sourceRef || !f.targetRef) { c.err('xml', idOf(f), 'sequence flow is missing its source or target'); continue; }
    for (const [end, ref] of [['source', f.sourceRef], ['target', f.targetRef]] as const) {
      if (!flowNodes.has(ref)) c.err('xml', idOf(f), `sequence flow ${end} ${idOf(ref)} is a <${ref.$type}>, not a flow node of the process`);
    }
  }
}

// ---------------------------------------------------------------- Operaton attributes and extension elements

const COMMON_OPERATON_ATTRS = ['asyncBefore', 'asyncAfter', 'exclusive'];
const OPERATON_ATTRS: Record<string, string[]> = {
  'bpmn:Process': ['historyTimeToLive', 'versionTag', 'isStartableInTasklist'],
  'bpmn:ServiceTask': ['type', 'topic', 'taskPriority'],
  'bpmn:UserTask': ['candidateGroups', 'dueDate', 'followUpDate', 'priority'],
  'bpmn:BusinessRuleTask': ['decisionRef', 'decisionRefBinding', 'decisionRefVersion', 'decisionRefVersionTag', 'mapDecisionResult', 'resultVariable'],
};
const CODE_ATTRS = new Set(['class', 'delegateExpression', 'expression', 'script', 'scriptFormat', 'resource']);
const CODE_ELEMENTS = new Set(['operaton:executionListener', 'operaton:taskListener', 'operaton:script', 'operaton:connector', 'operaton:field']);
// Allowed Operaton extension elements, and what each may contain.
const OPERATON_ELEMENTS: Record<string, string[]> = {
  'operaton:properties': ['operaton:property'],
  'operaton:property': [],
  'operaton:inputOutput': ['operaton:inputParameter', 'operaton:outputParameter'],
  'operaton:inputParameter': ['operaton:list', 'operaton:map'],
  'operaton:outputParameter': ['operaton:list', 'operaton:map'],
  'operaton:list': ['operaton:value'],
  'operaton:map': ['operaton:entry'],
  'operaton:entry': [],
  'operaton:value': [],
  'operaton:formData': ['operaton:formField'],
  'operaton:formField': ['operaton:value', 'operaton:validation', 'operaton:properties'],
  'operaton:validation': ['operaton:constraint'],
  'operaton:constraint': [],
};

export function operatonRule(c: RuleContext): void {
  const checkAttrs = (e: El) => {
    const allowed = new Set([...(OPERATON_ATTRS[e.$type] ?? []), ...(e.$type === 'bpmn:Process' || e.$type === 'bpmn:SequenceFlow' ? [] : COMMON_OPERATON_ATTRS)]);
    for (const k of Object.keys(e.$attrs ?? {})) {
      if (!k.startsWith('operaton:')) continue;
      const name = k.slice('operaton:'.length);
      if (CODE_ATTRS.has(name)) c.err('no-code', idOf(e), `operaton:${name} is not allowed: scripts, Java delegates and expressions-as-steps never run`);
      else if (!allowed.has(name)) c.err('operaton-attr', idOf(e), `operaton:${name} is not allowed on <${e.$type}>`);
    }
    const st = e.$attrs?.['operaton:type'];
    if (e.$type === 'bpmn:ServiceTask' && st !== 'external') c.err('no-code', idOf(e), 'a service task must be operaton:type="external"');
  };
  const checkExt = (e: El, owner: string, parent: string | undefined) => {
    const t = e.$type as string;
    if (CODE_ELEMENTS.has(t)) { c.err('no-code', owner, `<${t}> is not allowed: listeners, scripts, connectors and delegate fields never run`); return; }
    if (!t.startsWith('operaton:')) return; // other namespaces: the namespace rule
    if (!(t in OPERATON_ELEMENTS) || (parent && !OPERATON_ELEMENTS[parent].includes(t))) {
      c.err('operaton-attr', owner, `<${t}> is not allowed${parent ? ` inside <${parent}>` : ''}`);
      return;
    }
    for (const k of Object.keys(ownAttrs(e))) if (CODE_ATTRS.has(k.replace(/^operaton:/, ''))) c.err('no-code', owner, `${k}= on <${t}> is not allowed`);
    for (const ch of e.$children ?? []) checkExt(ch, owner, t);
  };
  const all = [c.defs, c.proc, ...c.nodes, ...c.flows, ...(c.defs.rootElements ?? []).filter((r: El) => r !== c.proc)];
  for (const e of all) {
    if (!e) continue;
    checkAttrs(e);
    for (const v of e.extensionElements?.values ?? []) checkExt(v, idOf(e), undefined);
    for (const d of e.eventDefinitions ?? []) {
      checkAttrs(d);
      for (const v of d.extensionElements?.values ?? []) checkExt(v, idOf(e), undefined);
    }
  }
}

// ---------------------------------------------------------------- termag properties and topics

export function termagRule(c: RuleContext): void {
  const all = [c.defs, c.proc, ...c.nodes, ...c.flows, ...(c.defs.rootElements ?? []).filter((r: El) => r !== c.proc)].filter(Boolean);
  for (const e of all) {
    for (const { name } of operatonProperties(e)) {
      if (name in TERMAG_PROPERTIES) {
        // The spike's unprefixed form, which the worker would never see as termag's.
        c.err('termag-property', idOf(e), `property "${name}" must be named "${TERMAG_PREFIX}${name}"`);
        continue;
      }
      if (!name.startsWith(TERMAG_PREFIX)) continue;
      const key = name.slice(TERMAG_PREFIX.length);
      const where = TERMAG_PROPERTIES[key];
      if (!where) c.err('termag-property', idOf(e), `${name} is not a termag property (${Object.keys(TERMAG_PROPERTIES).map((k) => TERMAG_PREFIX + k).join(', ')})`);
      else if (where !== e.$type) c.err('termag-property', idOf(e), `${name} belongs on ${where}, not <${e.$type}>`);
    }
  }
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:ServiceTask' && n.$type !== 'bpmn:UserTask') continue;
    const a = c.attrs(n);
    for (const key of a.conflicts) c.err('termag-property', idOf(n), `${TERMAG_PREFIX}${key} is set twice, to different values`);
    if (n.$type === 'bpmn:UserTask') continue;
    const fam = a.family;
    if (a.sessionKey !== undefined) {
      if (fam !== 'agent') c.err('termag-property', idOf(n), 'termag.sessionKey is only for agent.* service tasks');
      else if (!SESSION_KEY_RE.test(a.sessionKey)) c.err('termag-property', idOf(n), `session key "${a.sessionKey}" must match ${SESSION_KEY_RE}`);
    }
    if (a.role !== undefined && fam !== 'agent') c.err('termag-property', idOf(n), 'termag.role is only for agent.* service tasks');
    if (a.outcomes !== undefined) {
      if (fam !== 'agent') c.err('termag-property', idOf(n), 'termag.outcomes is only for agent.* service tasks in v0');
      const bad = a.outcomes.filter((o) => !OUTCOME_RE.test(o));
      if (bad.length) c.err('termag-property', idOf(n), `outcome names must match ${OUTCOME_RE}: ${bad.join(', ')}`);
      const dup = a.outcomes.filter((o, i) => a.outcomes!.indexOf(o) !== i);
      if (dup.length) c.err('termag-property', idOf(n), `outcome declared twice: ${[...new Set(dup)].join(', ')}`);
    }
    if (a.outsideCheck !== undefined) {
      if (fam !== 'check') c.err('termag-property', idOf(n), 'termag.outsideCheck is only for check.* service tasks');
      const raw = operatonProperties(n).find((p) => p.name === `${TERMAG_PREFIX}outsideCheck`)?.value;
      if (raw !== 'true' && raw !== 'false') c.err('termag-property', idOf(n), `termag.outsideCheck must be "true" or "false" (got "${raw}")`);
    }
  }
}

export function topicRule(c: RuleContext): void {
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:ServiceTask') continue;
    const { topic } = c.attrs(n);
    if (!topic) { c.err('topic', idOf(n), 'an external service task needs an operaton:topic'); continue; }
    if (!TOPIC_RE.test(topic)) { c.err('topic', idOf(n), `topic "${topic}" must be agent.<role>, op.<name> or check.<name> (${TOPIC_RE})`); continue; }
    if (!c.knownTopics.has(topic)) c.err('topic', idOf(n), `topic "${topic}" is not a known ${topic.split('.')[0]} topic`);
  }
}

// ---------------------------------------------------------------- expressions

export function expressionRule(c: RuleContext): void {
  const seen = new Set<El>();
  const scan = (text: string, id: string, where: string) => {
    const r = checkExpressionsIn(text);
    if (!r.ok) c.err('expression', id, `${where}: ${r.reason} in ${JSON.stringify(text.length > 120 ? text.slice(0, 117) + '...' : text)}`);
  };
  const walk = (e: El, owner: string) => {
    if (!e || typeof e !== 'object' || seen.has(e)) return;
    seen.add(e);
    if (e.$type?.startsWith('bpmndi:')) return;
    const id = typeof e.id === 'string' && e.id ? e.id : owner;
    // A condition or timer with a language is a script, not an expression. Without xsi:type moddle reads
    // a plain bpmn:Expression and keeps language as an unknown attribute (also an xml violation), which
    // Operaton still runs as a script.
    const language = e.$type === 'bpmn:FormalExpression' ? e.language : e.$type === 'bpmn:Expression' ? e.$attrs?.language : undefined;
    if (language) c.err('no-code', id, `an expression with language="${language}" is a script; scripts never run`);
    for (const p of e.$descriptor?.properties ?? []) {
      if (p.isReference || p.name === 'documentation') continue;
      const v = e[p.name];
      if (typeof v === 'string') scan(v, id, p.name);
    }
    for (const [k, v] of Object.entries(ownAttrs(e))) if (typeof v === 'string' && !k.startsWith('xmlns')) scan(v, id, k);
    if (typeof e.$body === 'string') scan(e.$body, id, e.$type);
    for (const ch of children(e)) {
      // <documentation> is prose for people and agents, never evaluated.
      if (ch.$type === 'bpmn:Documentation') continue;
      walk(ch, id);
    }
  };
  walk(c.defs, '(definitions)');
}

// ---------------------------------------------------------------- timers

const DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const isDuration = (s: string) => DURATION.test(s) && !/T$/.test(s);
const isDate = (s: string) => DATE.test(s) && !Number.isNaN(Date.parse(s));
const isCycle = (s: string) => {
  const parts = s.split('/');
  if (!/^R\d*$/.test(parts[0])) return false;
  if (parts.length === 2) return isDuration(parts[1]);
  if (parts.length === 3) return (isDate(parts[1]) && isDuration(parts[2])) || (isDuration(parts[1]) && isDate(parts[2]));
  return false;
};

export function timerRule(c: RuleContext): void {
  for (const n of c.nodes) {
    for (const d of n.eventDefinitions ?? []) {
      if (d.$type !== 'bpmn:TimerEventDefinition') continue;
      const set = (['timeDuration', 'timeDate', 'timeCycle'] as const).filter((k) => d[k]);
      if (set.length !== 1) { c.err('timer', idOf(n), `a timer has exactly one of timeDuration, timeDate or timeCycle (found ${set.length})`); continue; }
      const kind = set[0];
      const body = String(d[kind].body ?? '').trim();
      if (!body) { c.err('timer', idOf(n), `${kind} is empty`); continue; }
      if (kind === 'timeCycle') {
        const ok = n.$type === 'bpmn:StartEvent' || (n.$type === 'bpmn:BoundaryEvent' && n.cancelActivity === false);
        if (!ok) c.err('timer', idOf(n), 'a timeCycle is only allowed on a timer start event or a non-interrupting boundary event');
      }
      if (isSingleExpression(body)) continue; // the expression rule checks its contents
      const valid = kind === 'timeDuration' ? isDuration(body) : kind === 'timeDate' ? isDate(body) : isCycle(body);
      if (!valid) c.err('timer', idOf(n), `${kind} "${body}" is not an ISO 8601 ${kind === 'timeDuration' ? 'duration' : kind === 'timeDate' ? 'date-time' : 'repeating interval'} or a single expression`);
    }
  }
}

// ---------------------------------------------------------------- waits and questions (spike)

export function waitRule(c: RuleContext): void {
  for (const n of c.nodes) {
    const t = n.$type;
    if (t === 'bpmn:ReceiveTask') {
      if (!c.boundaries(n).some((b) => isTimer(b) && isInterrupting(b))) c.err('wait-deadline', idOf(n), 'wait has no interrupting deadline timer');
    }
    if (t === 'bpmn:IntermediateCatchEvent' && !defTypes(n).includes('bpmn:TimerEventDefinition')) {
      // A catch event can't carry a boundary timer, so its deadline is a timer on the same event-based gateway.
      // A second incoming flow is the deploy rule's.
      const raced = c.inc(n).some((g) => g.sourceRef?.$type === 'bpmn:EventBasedGateway' && c.out(g.sourceRef).some(
        (f) => f.targetRef?.$type === 'bpmn:IntermediateCatchEvent' && defTypes(f.targetRef).includes('bpmn:TimerEventDefinition')));
      if (!raced) c.err('wait-deadline', idOf(n), 'a message catch must be a branch of an event-based gateway that also has a timer branch');
    }
    if (t === 'bpmn:EventBasedGateway') {
      const timer = c.out(n).some((f) => f.targetRef?.$type === 'bpmn:IntermediateCatchEvent' && defTypes(f.targetRef).includes('bpmn:TimerEventDefinition'));
      if (!timer) c.err('wait-deadline', idOf(n), 'an event-based gateway needs a timer branch, its deadline');
    }
  }
}

/**
 * The default answer a tier-3 deadline path sets: the text of the outputParameter
 * `answer` on the element after the timer. undefined: none is set; null: it is
 * set by an expression, so its value isn't known here.
 */
export function defaultAnswerOf(next: El | undefined): string | null | undefined {
  for (const v of next?.extensionElements?.values ?? []) {
    if (v.$type !== 'operaton:inputOutput') continue;
    for (const p of v.$children ?? []) {
      if (p.$type !== 'operaton:outputParameter' || genericAttr(p, 'name') !== 'answer') continue;
      const body = typeof p.$body === 'string' ? p.$body.trim() : '';
      return body.includes('${') || body.includes('#{') ? null : body;
    }
  }
  return undefined;
}

/**
 * A user task's answers: the value ids of its enum form field `answer`
 * (`<operaton:formField id="answer" type="enum"><operaton:value id="merge" …/>`),
 * in order. null: the task has no such field.
 */
export function answerChoicesOf(task: El): string[] | null {
  for (const v of task?.extensionElements?.values ?? []) {
    if (v.$type !== 'operaton:formData') continue;
    for (const f of v.$children ?? []) {
      if (f.$type !== 'operaton:formField' || genericAttr(f, 'id') !== 'answer' || genericAttr(f, 'type') !== 'enum') continue;
      const ids = (f.$children ?? []).filter((x: El) => x.$type === 'operaton:value').map((x: El) => genericAttr(x, 'id')).filter((x: unknown): x is string => typeof x === 'string' && x !== '');
      return [...new Set<string>(ids)];
    }
  }
  return null;
}

export function questionRule(c: RuleContext): void {
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:UserTask') continue;
    const { tier } = c.attrs(n);
    const timers = c.boundaries(n).filter(isTimer);
    const choices = answerChoicesOf(n);
    if (!choices?.length) c.err('R-5', idOf(n), 'user task declares no answers (an operaton:formField id="answer" type="enum" with its values)');
    if (tier === '3') {
      // Whichever interrupting timer fires first cancels the question, so every one of them takes the
      // default-answer path.
      const deadlines = timers.filter(isInterrupting);
      if (!deadlines.length) { c.err('R-5', idOf(n), 'tier-3 question has no interrupting deadline'); continue; }
      for (const intr of deadlines) {
        const deadlineFlows = c.out(intr);
        if (deadlineFlows.length !== 1 || deadlineFlows[0].conditionExpression) {
          c.err('R-5', idOf(n), `deadline ${idOf(intr)} has exactly one outgoing flow, with no condition, so the default answer is always set`);
          continue;
        }
        const fallback = defaultAnswerOf(deadlineFlows[0].targetRef);
        if (fallback === undefined) c.err('R-5', idOf(n), `deadline ${idOf(intr)}'s path does not set the default answer (an outputParameter "answer" on the next element)`);
        else if (choices?.length && fallback !== null && !choices.includes(fallback)) c.err('R-5', idOf(n), `default answer "${fallback}" is not one of its answers (${choices.join(', ')})`);
      }
    } else if (tier === '4') {
      if (!timers.some((b) => !isInterrupting(b))) c.err('R-5', idOf(n), 'tier-4 block has no escalation timer');
    } else {
      c.err('R-5', idOf(n), `user task without tier 3|4 (got ${tier ?? 'none'})`);
    }
  }
}

// ---------------------------------------------------------------- agent outcomes and gateways (spike)

export function outcomeRule(c: RuleContext): void {
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:ServiceTask') continue;
    const a = c.attrs(n);
    if (a.family !== 'agent') continue;
    const outcomes = a.outcomes ?? [];
    if (!outcomes.length) c.err('outcomes', idOf(n), 'agent step declares no outcomes');
    const outs = c.out(n);
    if (outcomes.length === 1) {
      // Nothing to choose between: an outcome gateway would have one conditioned flow, which Operaton
      // refuses on an exclusive gateway. The worker still checks that the agent reported this outcome.
      const next = outs[0]?.targetRef;
      const isGateway = next?.$type === 'bpmn:ExclusiveGateway' || next?.$type === 'bpmn:InclusiveGateway';
      const outcomeGateway = isGateway && c.out(next).some((f) => outcomeTest(f.conditionExpression?.body) !== undefined);
      if (outs.length !== 1 || outs[0].conditionExpression || outcomeGateway) {
        c.err('outcomes', idOf(n), 'an agent step with one outcome flows straight on: one unconditional flow, not an outcome gateway');
      }
      continue;
    }
    const gw = outs[0]?.targetRef;
    if (outs.length !== 1 || outs[0].conditionExpression || gw?.$type !== 'bpmn:ExclusiveGateway') {
      c.err('outcomes', idOf(n), 'agent step must flow into one exclusive gateway, on one unconditional flow');
      continue;
    }
    if (gw.default) c.err('outcomes', idOf(gw), 'outcome gateway must not have a default flow');
    if (c.inc(gw).length !== 1) c.err('outcomes', idOf(gw), 'outcome gateway must be entered only from its agent step');
    const conds = c.out(gw).map((f) => outcomeTest(f.conditionExpression?.body));
    if (conds.includes(undefined)) c.err('outcomes', idOf(gw), "every outcome flow must be ${outcome == 'x'}");
    const want = [...outcomes].sort().join(','), got = (conds.filter(Boolean) as string[]).sort().join(',');
    if (want !== got) c.err('outcomes', idOf(gw), `flows [${got}] != declared outcomes [${want}]`);
  }
}

export function gatewayRule(c: RuleContext): void {
  // Operaton evaluates a condition's text as one expression; literal text isn't a Boolean.
  for (const f of c.flows) {
    const body = f.conditionExpression?.body;
    if (!f.conditionExpression || f.conditionExpression.language || f.conditionExpression.$attrs?.language) continue;
    if (typeof body !== 'string' || !isSingleExpression(body.trim())) {
      c.err('expression', idOf(f), `a condition is one \${...} expression (got ${JSON.stringify(String(body ?? '').trim())})`);
    }
  }
  for (const n of c.nodes) {
    const outs = c.out(n);
    if ((n.$type === 'bpmn:ExclusiveGateway' || n.$type === 'bpmn:InclusiveGateway') && outs.length > 1) {
      for (const f of outs) {
        if (!f.conditionExpression && n.default !== f) c.err('gateway', idOf(f), `unconditional flow out of forking gateway ${idOf(n)}`);
      }
    }
    if ((n.$type === 'bpmn:ParallelGateway' || n.$type === 'bpmn:EventBasedGateway') && outs.some((f) => f.conditionExpression)) {
      c.err('gateway', idOf(n), `conditions on the flows of a ${n.$type === 'bpmn:ParallelGateway' ? 'parallel' : 'event-based'} gateway are ignored by the engine`);
    }
    if (n.default && !outs.includes(n.default)) c.err('gateway', idOf(n), 'default flow is not one of the gateway\'s outgoing flows');
  }
}

// ---------------------------------------------------------------- what Operaton refuses at deploy

const GATEWAYS = new Set(['bpmn:ExclusiveGateway', 'bpmn:ParallelGateway', 'bpmn:InclusiveGateway', 'bpmn:EventBasedGateway', 'bpmn:ComplexGateway']);
const NO_MAPPINGS = new Set([...GATEWAYS, 'bpmn:StartEvent', 'bpmn:BoundaryEvent']);
const REFUSED = 'Operaton refuses to deploy it';

export function deployRule(c: RuleContext): void {
  // Exclusive gateways: at least one outgoing flow; a lone flow has no condition; the default flow has none.
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:ExclusiveGateway') continue;
    const outs = c.out(n);
    if (!outs.length) c.err('deploy', idOf(n), `an exclusive gateway needs an outgoing flow: ${REFUSED}`);
    else if (outs.length === 1 && outs[0].conditionExpression) {
      c.err('deploy', idOf(n), `exclusive gateway ${idOf(n)} has one outgoing flow (${idOf(outs[0])}), which Operaton refuses to give a condition: drop the condition, or the gateway`);
    }
    if (n.default?.conditionExpression) c.err('deploy', idOf(n.default), `${idOf(n.default)} is the default flow of ${idOf(n)}, so it has no condition: ${REFUSED}`);
  }

  // Start events: at most one none or timer start event. Each message start event starts its own instance.
  const starts = c.nodes.filter((n) => n.$type === 'bpmn:StartEvent' && !defTypes(n).includes('bpmn:MessageEventDefinition'));
  for (const n of starts.slice(1)) c.err('deploy', idOf(n), `a process has at most one none or timer start event (also ${idOf(starts[0])}): ${REFUSED}`);

  // Messages: every message event names a message, every message it names has a name, and within one
  // scope (the process's start events, one event-based gateway's branches, one activity and its boundary
  // events) a message is caught once. Message start event names are plain text.
  const caught = new Map<string, { name: string; by: string }[]>();
  const subscribe = (n: El, msg: El, scope: string) => {
    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    if (!name) { c.err('deploy', idOf(n), `message ${idOf(msg)} has no name: ${REFUSED}`); return; }
    const seen = caught.get(scope) ?? [];
    const prev = seen.find((s) => s.name === name);
    if (prev) c.err('deploy', idOf(n), `message "${name}" is already caught by ${prev.by} in the same scope: ${REFUSED}`);
    else caught.set(scope, [...seen, { name, by: idOf(n) }]);
  };
  for (const n of c.nodes) {
    if (n.$type === 'bpmn:ReceiveTask' && n.messageRef) subscribe(n, n.messageRef, `activity ${idOf(n)}`);
    for (const d of n.eventDefinitions ?? []) {
      if (d.$type !== 'bpmn:MessageEventDefinition') continue;
      if (!d.messageRef) { c.err('deploy', idOf(n), `a message event needs a messageRef: ${REFUSED}`); continue; }
      if (n.$type === 'bpmn:StartEvent' && typeof d.messageRef.name === 'string' && /[$#]\{/.test(d.messageRef.name)) {
        c.err('deploy', idOf(n), `a message start event's message name can't contain an expression ("${d.messageRef.name}"): ${REFUSED}`);
      }
      const race = c.inc(n).find((f) => f.sourceRef?.$type === 'bpmn:EventBasedGateway')?.sourceRef;
      const scope = n.$type === 'bpmn:StartEvent' ? 'process'
        : n.$type === 'bpmn:BoundaryEvent' && n.attachedToRef ? `activity ${idOf(n.attachedToRef)}`
          : race ? `gateway ${idOf(race)}` : `event ${idOf(n)}`;
      subscribe(n, d.messageRef, scope);
    }
  }

  // Event-based gateways lead only to intermediate catch events, and each is entered only from the gateway.
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:EventBasedGateway') continue;
    for (const f of c.out(n)) {
      const t = f.targetRef;
      if (!t) continue;
      if (t.$type !== 'bpmn:IntermediateCatchEvent') {
        c.err('deploy', idOf(n), `an event-based gateway leads only to intermediate catch events (${idOf(f)} goes to <${t.$type}> ${idOf(t)}): ${REFUSED}`);
      } else if (c.inc(t).length > 1) {
        c.err('deploy', idOf(t), `${idOf(t)} follows event-based gateway ${idOf(n)}, so ${idOf(n)} is its only incoming flow: ${REFUSED}`);
      }
    }
  }

  // Input/output mappings: none on gateways, start events or boundary events; no outputs on an end event.
  for (const n of c.nodes) {
    const io = (n.extensionElements?.values ?? []).filter((v: El) => v.$type === 'operaton:inputOutput');
    if (!io.length) continue;
    if (NO_MAPPINGS.has(n.$type)) {
      c.err('deploy', idOf(n), `Operaton refuses input/output mappings on a <${n.$type}>: put them on the next task or a throw event`);
    } else if (n.$type === 'bpmn:EndEvent' && io.some((v: El) => (v.$children ?? []).some((p: El) => p.$type === 'operaton:outputParameter'))) {
      c.err('deploy', idOf(n), `an end event takes input parameters only, no output parameters: ${REFUSED}`);
    }
  }
}

// ---------------------------------------------------------------- R-9 (spike)

export function doneRule(c: RuleContext): void {
  // "Done" is an end event whose id starts with end_done. Walk back through gateways to the steps before
  // it, noting whether the path passed a gateway's conditioned, non-default flow: without one, done
  // follows the step whatever its result.
  const before = (n: El, guarded = false, seen = new Set<string>()): { step: El; guarded: boolean }[] => c.inc(n).flatMap((f) => {
    const s = f.sourceRef;
    const g = guarded || (/Gateway$/.test(s?.$type ?? '') && !!f.conditionExpression && s.default !== f);
    const key = `${idOf(s)}\u0000${g}`;
    if (!s || seen.has(key)) return [];
    seen.add(key);
    return /Gateway$/.test(s.$type) ? before(s, g, seen) : [{ step: s, guarded: g }];
  });
  const dones = c.nodes.filter((e) => e.$type === 'bpmn:EndEvent' && String(e.id).startsWith('end_done'));
  if (!dones.length) c.note('no done state (allowed: a queue-style process)');
  for (const d of dones) {
    for (const { step: p, guarded } of before(d)) {
      const a = p.$type === 'bpmn:ServiceTask' ? c.attrs(p) : undefined;
      if (!(a?.family === 'check' && a.outsideCheck === true)) c.err('R-9', idOf(d), `done is reachable from ${idOf(p)}, which is not an outside check`);
      else if (!guarded) c.err('R-9', idOf(d), `done follows outside check ${idOf(p)} on an unconditional or default flow, whatever its result; route it through a gateway's condition on the check's result`);
    }
  }
}

// ---------------------------------------------------------------- session keys

export function sessionKeyRule(c: RuleContext): void {
  const keyOf = new Map<string, string>();
  for (const n of c.nodes) {
    if (n.$type !== 'bpmn:ServiceTask') continue;
    const a = c.attrs(n);
    if (a.family === 'agent' && a.sessionKey) keyOf.set(idOf(n), a.sessionKey);
  }
  if (keyOf.size === 0) return;
  const graph: ConcGraph = {
    nodes: c.nodes.map((n) => ({
      id: idOf(n),
      type: n.$type,
      attachedTo: n.attachedToRef ? idOf(n.attachedToRef) : undefined,
      cancelActivity: n.$type === 'bpmn:BoundaryEvent' ? n.cancelActivity !== false : undefined,
      repeats: n.$type === 'bpmn:BoundaryEvent'
        ? (n.eventDefinitions ?? []).some((d: El) => d.$type === 'bpmn:MessageEventDefinition' || (d.$type === 'bpmn:TimerEventDefinition' && d.timeCycle))
        : undefined,
    })),
    flows: c.flows.filter((f) => f.sourceRef && f.targetRef)
      .map((f) => ({ source: idOf(f.sourceRef), target: idOf(f.targetRef), conditional: !!f.conditionExpression, isDefault: f.sourceRef.default === f })),
  };
  for (const p of parallelPairs(graph, new Set(keyOf.keys()))) {
    const key = keyOf.get(p.a)!;
    if (keyOf.get(p.b) !== key) continue;
    c.err('session-key', p.a, sessionMessage(p, key));
  }
}

function sessionMessage(p: ParallelFinding, key: string): string {
  const pair = p.a === p.b ? `${p.a} can run alongside itself` : `${p.a} and ${p.b} share it`;
  let why: string;
  if (p.proof === 'joined') {
    why = `on different branches of ${p.forkKind} ${p.fork} before they meet at ${p.join}, so they can run in parallel`;
  } else if (p.forkKind === 'non-interrupting boundary event') {
    why = `through non-interrupting boundary event ${p.fork}, whose path runs while its host is still active`;
  } else {
    why = `after ${p.forkKind} ${p.fork}, which has no matching join the checker can prove, so they may run in parallel`;
  }
  return `session key "${key}": ${pair} (${why}); a session takes one turn at a time`;
}

/** In order: structure first, so later rules can rely on it. */
// ---------------------------------------------------------------- message starts

/**
 * A message start is named `<process>/<record kind>` (model.ts startMessageName): the router starts it on a record
 * of that kind, and the prefix keeps two processes of one project (one engine tenant, where a start name is unique)
 * apart. `<process>` is this process's slug; a caller that doesn't know it gets the form checked only.
 * No wait is named in that form: the engine's message correlation can't be held to start events, so a record would
 * end such a wait (this process's or another's in the project) instead of starting an instance.
 */
export function startMessageRule(c: RuleContext): void {
  for (const n of c.nodes) {
    const catches = n.$type === 'bpmn:IntermediateCatchEvent' || n.$type === 'bpmn:BoundaryEvent';
    const waitsOn = n.$type === 'bpmn:StartEvent' ? [] : [
      ...(n.$type === 'bpmn:ReceiveTask' && n.messageRef ? [n.messageRef] : []),
      ...(catches ? (n.eventDefinitions ?? []).filter((d: El) => d.$type === 'bpmn:MessageEventDefinition' && d.messageRef).map((d: El) => d.messageRef) : []),
    ];
    for (const m of waitsOn) {
      if (typeof m.name === 'string' && parseStartMessageName(m.name.trim())) {
        c.err('start-message', idOf(n), `a wait can't be named like a message start, <process>/<record kind> (got ${JSON.stringify(m.name).slice(0, 120)}); wait on <record kind>/<key type>:\${variable}`);
      }
    }
    if (n.$type !== 'bpmn:StartEvent') continue;
    for (const d of n.eventDefinitions ?? []) {
      if (d.$type !== 'bpmn:MessageEventDefinition') continue;
      const name: unknown = d.messageRef?.name;
      if (typeof name !== 'string') { c.err('start-message', idOf(n), 'a message start needs a message with a name'); continue; }
      const parsed = parseStartMessageName(name);
      const want = c.processName ? startMessageName(c.processName, '<record kind>') : '<process>/<record kind>';
      if (!parsed || (c.processName && parsed.process !== c.processName)) {
        c.err('start-message', idOf(n), `a message start is named "${want}" (got ${JSON.stringify(name).slice(0, 120)})`);
      }
    }
  }
}

export const RULES: ((c: RuleContext) => void)[] = [
  namespaceRule, subsetRule, operatonRule, termagRule, topicRule, expressionRule, timerRule,
  waitRule, questionRule, outcomeRule, gatewayRule, deployRule, doneRule, sessionKeyRule, startMessageRule,
];
