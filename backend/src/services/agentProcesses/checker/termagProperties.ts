// termag's settings on a process definition, and the one reader for them. They are Operaton extension
// properties named `termag.*` (decisions.md, 2026-12-08), so `fetchAndLock` with
// `includeExtensionProperties` hands them to the worker and nothing at run time parses deployed BPMN:
//
//   <bpmn:serviceTask id="build" operaton:type="external" operaton:topic="agent.builder">
//     <bpmn:extensionElements><operaton:properties>
//       <operaton:property name="termag.role" value="builder@2" />
//       <operaton:property name="termag.outcomes" value="built,cannot_build" />
//       <operaton:property name="termag.sessionKey" value="dev" />
//     </operaton:properties></bpmn:extensionElements>
//   </bpmn:serviceTask>
//
// `readTermag(element)` reads a parsed BPMN element (the checker, Q5's version API).
// `readTermagFromExtensionProperties(topic, props)` reads the same values from a fetched external
// task's `extensionProperties` (the worker, Q6/Q7). Both go through `parseTermag`, so the two agree.
// The topic is the engine's own `operaton:topic`, the attribute that makes a service task external.

import { BpmnModdle } from 'bpmn-moddle';

export const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
export const BPMNDI_NS = 'http://www.omg.org/spec/BPMN/20100524/DI';
export const DC_NS = 'http://www.omg.org/spec/DD/20100524/DC';
export const DI_NS = 'http://www.omg.org/spec/DD/20100524/DI';
export const XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance';
export const OPERATON_NS = 'http://operaton.org/schema/1.0/bpmn';

/** The prefix each namespace must be bound to. The checker rejects any other namespace or binding. */
export const NAMESPACE_PREFIXES: Readonly<Record<string, string>> = {
  bpmn: BPMN_NS,
  bpmndi: BPMNDI_NS,
  dc: DC_NS,
  di: DI_NS,
  xsi: XSI_NS,
  operaton: OPERATON_NS,
};

/** Topic families of external service tasks: `agent.<role>`, `op.<name>`, `check.<name>`. */
export const TOPIC_FAMILIES = ['agent', 'op', 'check'] as const;
export type TopicFamily = (typeof TOPIC_FAMILIES)[number];
export const TOPIC_RE = /^(agent|op|check)\.[a-z][a-z0-9-]{0,62}$/;
/** An outcome name, as an agent returns it and as `${outcome == '<name>'}` tests it. */
export const OUTCOME_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** A session key: steps with the same key run as turns of one termag session. */
export const SESSION_KEY_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** The prefix of every termag extension property. */
export const TERMAG_PREFIX = 'termag.';
/** termag's properties, without the prefix, and the element type each belongs on. */
export const TERMAG_PROPERTIES: Readonly<Record<string, 'bpmn:ServiceTask' | 'bpmn:UserTask'>> = {
  role: 'bpmn:ServiceTask', // agent.* only: the role prose the brief is built from, e.g. "upgrader@4"
  outcomes: 'bpmn:ServiceTask', // agent.* only: comma-separated outcome names
  sessionKey: 'bpmn:ServiceTask', // agent.* only: steps with the same key share one session
  outsideCheck: 'bpmn:ServiceTask', // check.* only: "true" when the check guards a done end event (R-9)
  tier: 'bpmn:UserTask', // "3": a default and a deadline; "4": blocks and escalates on a deadline (R-5)
};

/** A bpmn-moddle. Operaton's elements stay generic: see `ownAttrs`. */
export function createModdle(): BpmnModdle {
  return new BpmnModdle();
}

/** What termag reads off one flow element or fetched task. Absent values are undefined, never ''. */
export interface TermagAttributes {
  /** `operaton:topic` of an external service task. */
  topic?: string;
  family?: TopicFamily;
  role?: string;
  outcomes?: string[];
  sessionKey?: string;
  outsideCheck?: boolean;
  tier?: string;
  /** termag properties set more than once with different values; the first value is used. */
  conflicts: string[];
  /** `termag.*` properties that aren't termag properties (e.g. a typo). */
  unknown: string[];
}

// A moddle element, loosely: moddle's own typings don't cover Operaton's generic elements.
type Element = any;

const TYPED_PREFIXES = new Set(['bpmn', 'bpmndi', 'dc', 'di']);

/**
 * Every XML attribute on an element. A typed (BPMN, DI) element keeps the ones moddle has no property
 * for in `$attrs`; a generic one (anything Operaton's) has all of them as its own keys.
 */
export function ownAttrs(e: Element): Record<string, unknown> {
  if (!e || typeof e !== 'object') return {};
  const prefix = typeof e.$type === 'string' ? e.$type.split(':')[0] : '';
  if (TYPED_PREFIXES.has(prefix)) return { ...(e.$attrs ?? {}) };
  const out: Record<string, unknown> = { ...(e.$attrs ?? {}) };
  for (const [k, v] of Object.entries(e)) if (!k.startsWith('$')) out[k] = v;
  return out;
}

/** One attribute of an element, typed or generic, when it's a string. */
export function genericAttr(e: Element, name: string): string | undefined {
  const v = ownAttrs(e)[name];
  return typeof v === 'string' ? v : undefined;
}

/** Every `<operaton:property>` of an element, in document order, duplicates kept. */
export function operatonProperties(el: Element): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const v of el?.extensionElements?.values ?? []) {
    if (v.$type !== 'operaton:properties') continue;
    for (const p of v.$children ?? []) {
      if (p.$type !== 'operaton:property') continue;
      const name = genericAttr(p, 'name');
      if (name !== undefined) out.push({ name, value: genericAttr(p, 'value') ?? '' });
    }
  }
  return out;
}

export function splitOutcomes(s: string): string[] {
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

/** The shared parse: a topic and (name, value) pairs in, termag's settings out. */
export function parseTermag(topic: string | undefined, props: Iterable<readonly [string, string]>): TermagAttributes {
  const values = new Map<string, string>();
  const conflicts = new Set<string>(), unknown: string[] = [];
  for (const [name, value] of props) {
    if (!name.startsWith(TERMAG_PREFIX)) continue;
    const key = name.slice(TERMAG_PREFIX.length);
    if (!(key in TERMAG_PROPERTIES)) { unknown.push(name); continue; }
    const prev = values.get(key);
    if (prev === undefined) values.set(key, value);
    else if (prev !== value) conflicts.add(key);
  }
  const get = (k: string) => { const v = values.get(k); return v === undefined || v === '' ? undefined : v; };
  const t = topic === '' ? undefined : topic;
  const family = t ? (TOPIC_FAMILIES as readonly string[]).find((f) => t.startsWith(f + '.')) : undefined;
  const outcomes = get('outcomes');
  const oc = get('outsideCheck');
  return {
    topic: t,
    family: family as TopicFamily | undefined,
    role: get('role'),
    outcomes: outcomes === undefined ? undefined : splitOutcomes(outcomes),
    sessionKey: get('sessionKey'),
    outsideCheck: oc === undefined ? undefined : oc === 'true',
    tier: get('tier'),
    conflicts: [...conflicts],
    unknown,
  };
}

/** termag's settings on a parsed BPMN element. */
export function readTermag(el: Element): TermagAttributes {
  const topic = el?.$type === 'bpmn:ServiceTask' ? genericAttr(el, 'operaton:topic') : undefined;
  return parseTermag(topic, operatonProperties(el).map((p) => [p.name, p.value] as const));
}

/**
 * termag's settings on a fetched external task: `topicName` and `extensionProperties` from
 * `POST /external-task/fetchAndLock` with `includeExtensionProperties: true`. Pure.
 */
export function readTermagFromExtensionProperties(
  topicName: string | undefined,
  extensionProperties: Readonly<Record<string, string>> | null | undefined,
): TermagAttributes {
  return parseTermag(topicName, Object.entries(extensionProperties ?? {}));
}
