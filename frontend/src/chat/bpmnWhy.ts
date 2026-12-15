// Why an instance went the way it did, from the engine's history alone ("The process and
// instance pages"): the values each step gave variables (/history/detail, which names the step), and for each pass
// through a gateway, the flow it took, that flow's condition from the definition, and the value each variable the
// condition reads had when the gateway was entered; and each pass as a sentence a person who doesn't read expressions
// can follow, the condition put into words. Pure, like bpmnPath.ts: the XML is read with DOMParser.
import { BPMN_NS, FIRED_WITHIN_MS, ms, parse, type PathStep } from './bpmnPath';

/** One value a variable was given, as the instance view sends it. */
export interface WhyUpdate {
  id: string;
  name: string;
  type: string;
  value: string;
  truncated: boolean;
  /** The step that set it, or the process instance's id for a value it started with. */
  activityInstanceId: string | null;
  at: string;
}

export interface WhyStep extends PathStep {
  id: string;
  activityName: string | null;
}

/**
 * Values by the step (activity instance id) that set them, in the order they were set; the values the instance
 * started with are under `instanceId`. The engine records a value written to the instance's own scope (an output
 * mapping, a script's `execution.setVariable`) under the instance's id even when a step wrote it, so such a value
 * set after the instance started goes under the step that ended within FIRED_WITHIN_MS before it (the latest),
 * since the engine writes an output mapping as its step ends, a millisecond or so after the step's end time and
 * often as the next step starts; failing that, under the step running then (the latest started, if several).
 */
const WRITERS = /Task$|^callActivity$|^subProcess$/;

export function setBySteps(updates: WhyUpdate[], steps: WhyStep[], instanceId: string): Map<string, WhyUpdate[]> {
  const ids = new Set(steps.map((s) => s.id));
  const began = steps.length ? Math.min(...steps.map((s) => ms(s.startedAt))) : Infinity;
  // Only what does work writes: tasks, call activities and subprocesses. Events and gateways never do, and
  // a timer's type (boundaryTimer, intermediateTimer) doesn't say Event.
  const tasks = steps.filter((s) => WRITERS.test(s.activityType));
  const owner = (u: WhyUpdate): string | null => {
    if (u.activityInstanceId && ids.has(u.activityInstanceId)) return u.activityInstanceId;
    if (u.activityInstanceId !== instanceId) return u.activityInstanceId;
    const t = ms(u.at);
    if (t <= began) return instanceId;
    // A value written to the instance's scope after it started is an output mapping, written as its step ends,
    // after the step's end time and often in the millisecond the next step starts: the step that just ended.
    let ended: WhyStep | null = null;
    for (const s of tasks) {
      if (s.endedAt === null) continue;
      const d = t - ms(s.endedAt);
      if (d >= 0 && d <= FIRED_WITHIN_MS && (!ended || ms(s.endedAt) >= ms(ended.endedAt!))) ended = s;
    }
    if (ended) return ended.id;
    let running: WhyStep | null = null;
    for (const s of tasks) {
      if (ms(s.startedAt) <= t && (s.endedAt === null || t <= ms(s.endedAt)) && (!running || ms(s.startedAt) >= ms(running.startedAt))) running = s;
    }
    return running ? running.id : instanceId;
  };
  const by = new Map<string, WhyUpdate[]>();
  for (const u of updates) {
    const key = owner(u);
    if (key) by.set(key, [...(by.get(key) ?? []), u]);
  }
  return by;
}

/** Words in a JUEL expression that aren't variables. */
const EL_WORDS = new Set(['and', 'or', 'not', 'in', 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'div', 'mod', 'empty', 'instanceof', 'true', 'false', 'null']);
/** Names the engine gives an expression that aren't process variables. */
const ENGINE_NAMES = new Set(['execution', 'task', 'connector', 'authenticatedUserId']);

/**
 * The variables a condition reads, in order of first use: names in its `${…}` or `#{…}` parts, leaving out string
 * literals, EL operators, properties and methods (`a.b`, `a.m()`: only `a`) and the engine's own names.
 */
export function conditionNames(condition: string): string[] {
  const names: string[] = [];
  for (const [, body] of condition.matchAll(/[$#]\{([^}]*)\}/g)) {
    const bare = body.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, ' ');
    for (const m of bare.matchAll(/(^|[^\w.])([A-Za-z_]\w*)/g)) {
      const name = m[2];
      if (!EL_WORDS.has(name) && !ENGINE_NAMES.has(name) && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

export interface WhyFlow {
  id: string;
  name: string | null;
  condition: string | null;
  isDefault: boolean;
  /** The flow's `<bpmn:documentation>`, trimmed; null when it has none. */
  documentation: string | null;
}

export interface GatewayDecision {
  /** The gateway's activity instance id. */
  stepId: string;
  gatewayId: string;
  gatewayName: string | null;
  /** The elements with a sequence flow into it: the agent step whose outcome it routes on is one of them. */
  sources: string[];
  /** The flows it took: one for an exclusive gateway, any number for an inclusive one. */
  taken: WhyFlow[];
  /** Its other ways out that have a condition: for a default flow, the conditions that didn't hold. */
  passedOver: WhyFlow[];
  /** Each variable the conditions read, with its value as the gateway was entered; null when no value was set before. */
  seen: Array<{ name: string; value: string | null; truncated: boolean }>;
}

const DECIDING = new Set(['exclusiveGateway', 'inclusiveGateway']);

/**
 * One entry per pass through an exclusive or inclusive gateway with more than one way out, oldest first. A flow is
 * taken by bpmnPath.ts's rule: its target was entered within FIRED_WITHIN_MS after the gateway ended. A target entry
 * counts for one pass only, the nearest before it; an exclusive pass takes the way out entered first. The conditions
 * read are the taken flows', or for a default flow, the ones it passed over; each value is the newest one set at or
 * before the gateway was entered.
 */
export function gatewayDecisions(xml: string, steps: WhyStep[], updates: WhyUpdate[]): GatewayDecision[] {
  const doc = parse(xml);
  if (!doc) return [];
  const gateways = new Map<string, { name: string | null; defaultFlow: string | null; out: WhyFlow[]; targets: Map<string, string>; sources: string[] }>();
  for (const tag of DECIDING) {
    for (const g of Array.from(doc.getElementsByTagNameNS(BPMN_NS, tag))) {
      const id = g.getAttribute('id');
      if (id) gateways.set(id, { name: g.getAttribute('name'), defaultFlow: g.getAttribute('default'), out: [], targets: new Map(), sources: [] });
    }
  }
  for (const f of Array.from(doc.getElementsByTagNameNS(BPMN_NS, 'sequenceFlow'))) {
    const into = gateways.get(f.getAttribute('targetRef') ?? '');
    const from = f.getAttribute('sourceRef');
    if (into && from && !into.sources.includes(from)) into.sources.push(from);
    const g = gateways.get(f.getAttribute('sourceRef') ?? '');
    const id = f.getAttribute('id');
    const target = f.getAttribute('targetRef');
    if (!g || !id || !target) continue;
    const cond = f.getElementsByTagNameNS(BPMN_NS, 'conditionExpression')[0]?.textContent?.trim() || null;
    const doc = Array.from(f.children).find((c) => c.namespaceURI === BPMN_NS && c.localName === 'documentation')?.textContent?.trim() || null;
    g.out.push({ id, name: f.getAttribute('name'), condition: cond, isDefault: g.defaultFlow === id, documentation: doc });
    g.targets.set(id, target);
  }

  const decisions: GatewayDecision[] = [];
  const ordered = [...steps].sort((a, b) => ms(a.startedAt) - ms(b.startedAt));
  const passes = ordered.filter((s) => {
    const g = gateways.get(s.activityId);
    return !!g && g.out.length >= 2 && DECIDING.has(s.activityType) && s.endedAt !== null && !s.canceled;
  });
  // The pass each target entry came from: of the passes with a way out to it that ended at most FIRED_WITHIN_MS
  // before it was entered, the one that ended last. So two passes within the window of each other, of one gateway
  // or two, never share an entry, and the later keeps its own.
  const fromPass = new Map<string, string>();
  for (const t of steps) {
    let best: WhyStep | null = null;
    for (const p of passes) {
      if (![...gateways.get(p.activityId)!.targets.values()].includes(t.activityId)) continue;
      const d = ms(t.startedAt) - ms(p.endedAt!);
      if (d >= 0 && d <= FIRED_WITHIN_MS && (!best || ms(p.endedAt!) >= ms(best.endedAt!))) best = p;
    }
    if (best) fromPass.set(t.id, best.id);
  }
  for (const s of passes) {
    const g = gateways.get(s.activityId)!;
    // Each way out's first entry that came from this pass.
    const reached: Array<{ flow: WhyFlow; entry: WhyStep }> = [];
    for (const flow of g.out) {
      let entry: WhyStep | null = null;
      for (const t of steps) {
        if (t.activityId !== g.targets.get(flow.id) || fromPass.get(t.id) !== s.id) continue;
        if (!entry || ms(t.startedAt) < ms(entry.startedAt)) entry = t;
      }
      if (entry) reached.push({ flow, entry });
    }
    // An exclusive gateway takes one way out: the one entered first. An inclusive one takes each it entered.
    const chosen = s.activityType === 'exclusiveGateway' && reached.length > 1
      ? [reached.reduce((a, b) => (ms(b.entry.startedAt) < ms(a.entry.startedAt) ? b : a))]
      : reached;
    const taken = chosen.map((c) => c.flow);
    const passedOver = g.out.filter((f) => !taken.includes(f) && f.condition !== null);
    const read = taken.some((f) => f.condition !== null) ? taken : [...taken, ...passedOver];
    const names: string[] = [];
    for (const f of read) for (const n of conditionNames(f.condition ?? '')) if (!names.includes(n)) names.push(n);
    const entered = ms(s.startedAt);
    const seen = names.map((name) => {
      let last: WhyUpdate | null = null;
      for (const u of updates) if (u.name === name && ms(u.at) <= entered && (!last || ms(u.at) >= ms(last.at))) last = u;
      return { name, value: last ? last.value : null, truncated: last?.truncated ?? false };
    });
    decisions.push({ stepId: s.id, gatewayId: s.activityId, gatewayName: g.name, sources: g.sources, taken, passedOver, seen });
  }
  return decisions;
}

// ── A condition, and a gateway pass, in words ──

/** A piece of a sentence: plain text, or a gateway's name, a flow's name or a value the page sets apart. */
export interface WhySeg { kind: 'text' | 'gateway' | 'flow' | 'value'; text: string }

export const segText = (segs: WhySeg[]): string => segs.map((s) => s.text).join('');

type Tok = { t: 'name' | 'str' | 'num' | 'op' | 'punct'; v: string };
type Lit = { k: 'lit'; v: string | number | boolean | null };
type Node =
  | Lit
  | { k: 'name'; v: string }
  | { k: 'list'; items: Lit[] }
  | { k: 'not'; e: Node }
  | { k: 'empty'; e: Node }
  | { k: 'cmp'; op: string; l: Node; r: Node }
  | { k: 'in'; e: Node; list: Lit[] }
  | { k: 'bool'; op: 'and' | 'or'; items: Node[] };

const WORD_OPS: Record<string, string> = { eq: '==', ne: '!=', lt: '<', gt: '>', le: '<=', ge: '>=', and: '&&', or: '||', not: '!' };

function tokenize(src: string): Tok[] | null {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1; let v = '';
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; v += src[j] ?? ''; j++; }
      if (j >= src.length) return null;
      out.push({ t: 'str', v }); i = j + 1; continue;
    }
    const num = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: num[0] }); i += num[0].length; continue; }
    const word = /^[A-Za-z_]\w*/.exec(src.slice(i));
    if (word) {
      const w = word[0];
      out.push(WORD_OPS[w] ? { t: 'op', v: WORD_OPS[w] } : { t: 'name', v: w });
      i += w.length; continue;
    }
    const op = /^(==|!=|<=|>=|&&|\|\||<|>|!)/.exec(src.slice(i));
    if (op) { out.push({ t: 'op', v: op[0] }); i += op[0].length; continue; }
    if ('()[],.'.includes(c)) { out.push({ t: 'punct', v: c }); i++; continue; }
    return null; // + - * / ? : and the rest: not put into words
  }
  return out;
}

function parseExpr(src: string): Node | null {
  const toks = tokenize(src);
  if (!toks) return null;
  let p = 0;
  const peek = (v?: string) => (toks[p] && (v === undefined || toks[p].v === v) ? toks[p] : null);
  const take = (v: string) => (peek(v) && toks[p].t !== 'str' ? (p++, true) : false);
  const fail = (): never => { throw new Error('unsupported'); };
  const lit = (): Lit | null => {
    const t = toks[p];
    if (!t) return null;
    if (t.t === 'str') { p++; return { k: 'lit', v: t.v }; }
    if (t.t === 'num') { p++; return { k: 'lit', v: Number(t.v) }; }
    if (t.t === 'name' && ['true', 'false', 'null'].includes(t.v)) { p++; return { k: 'lit', v: t.v === 'null' ? null : t.v === 'true' }; }
    return null;
  };
  const list = (close: string): Lit[] => {
    const items: Lit[] = [];
    do { items.push(lit() ?? fail()); } while (take(','));
    if (!take(close)) fail();
    return items;
  };
  const primary = (): Node => {
    const l = lit();
    if (l) return l;
    if (take('[')) {
      const items = list(']');
      // ['a', 'b'].contains(name)
      if (take('.')) {
        if (!(peek('contains') && toks[p].t === 'name')) fail();
        p++;
        if (!take('(')) fail();
        const e = primary();
        if (!take(')')) fail();
        return { k: 'in', e, list: items };
      }
      return { k: 'list', items };
    }
    if (take('(')) { const e = or(); if (!take(')')) fail(); return e; }
    const t = toks[p];
    if (t?.t === 'name') {
      p++;
      if (t.v === 'empty') return { k: 'empty', e: primary() };
      if (peek('.') || peek('(')) fail(); // properties and methods
      return { k: 'name', v: t.v };
    }
    return fail();
  };
  const cmp = (): Node => {
    const l = primary();
    const t = toks[p];
    if (t?.t === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(t.v)) { p++; return { k: 'cmp', op: t.v, l, r: primary() }; }
    if (t?.t === 'name' && t.v === 'in') {
      p++;
      if (take('[')) return { k: 'in', e: l, list: list(']') };
      if (take('(')) return { k: 'in', e: l, list: list(')') };
      fail();
    }
    return l;
  };
  const not = (): Node => (take('!') ? { k: 'not', e: not() } : cmp());
  const and = (): Node => { const items = [not()]; while (take('&&')) items.push(not()); return items.length === 1 ? items[0] : { k: 'bool', op: 'and', items }; };
  const or = (): Node => { const items = [and()]; while (take('||')) items.push(and()); return items.length === 1 ? items[0] : { k: 'bool', op: 'or', items }; };
  try {
    const e = or();
    return p === toks.length ? e : null;
  } catch {
    return null;
  }
}

const text = (t: string): WhySeg => ({ kind: 'text', text: t });
const value = (t: string): WhySeg => ({ kind: 'value', text: t });
const litText = (l: Lit): string => (l.v === null ? 'null' : String(l.v));

/** "a, b or c", each a value. */
function choices(items: Lit[]): WhySeg[] {
  const out: WhySeg[] = [];
  items.forEach((l, n) => {
    if (n > 0) out.push(text(n === items.length - 1 ? ' or ' : ', '));
    out.push(value(litText(l)));
  });
  return out;
}

const CMP_WORDS: Record<string, string> = { '==': 'is', '!=': 'is not', '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least' };
const FLIP: Record<string, string> = { '==': '==', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

function words(n: Node): WhySeg[] | null {
  switch (n.k) {
    case 'name': return [text(`${n.v} is `), value('true')];
    case 'not':
      if (n.e.k === 'name') return [text(`${n.e.v} is `), value('false')];
      if (n.e.k === 'empty' && n.e.e.k === 'name') return [text(`${n.e.e.v} is set`)];
      return null;
    case 'empty': return n.e.k === 'name' ? [text(`${n.e.v} is empty`)] : null;
    case 'in': return n.e.k === 'name' ? [text(`${n.e.v} is `), ...choices(n.list)] : null;
    case 'cmp': {
      let { l, r, op } = n;
      if (l.k === 'lit' && r.k === 'name') { [l, r] = [r, l]; op = FLIP[op]; }
      if (l.k !== 'name' || r.k !== 'lit') return null;
      if (r.v === null) return op === '==' ? [text(`${l.v} is not set`)] : op === '!=' ? [text(`${l.v} is set`)] : null;
      if (typeof r.v !== 'number' && !['==', '!='].includes(op)) return null;
      return [text(`${l.v} ${CMP_WORDS[op]} `), value(litText(r))];
    }
    case 'bool': {
      // a == 'x' || a == 'y': "a is x or y".
      if (n.op === 'or' && n.items.every((c) => c.k === 'cmp' && c.op === '==')) {
        const pairs = n.items.map((c) => {
          const { l, r } = c as Extract<Node, { k: 'cmp' }>;
          return l.k === 'name' && r.k === 'lit' ? { name: l.v, lit: r } : r.k === 'name' && l.k === 'lit' ? { name: r.v, lit: l } : null;
        });
        if (pairs.every((x) => x && x.lit.v !== null && x.name === pairs[0]!.name)) return [text(`${pairs[0]!.name} is `), ...choices(pairs.map((x) => x!.lit))];
      }
      const out: WhySeg[] = [];
      for (const [i, c] of n.items.entries()) {
        const w = words(c);
        if (!w) return null;
        if (i > 0) out.push(text(` ${n.op} `));
        if (c.k === 'bool') out.push(text('('), ...w, text(')'));
        else out.push(...w);
      }
      return out;
    }
    default: return null;
  }
}

/** A condition (`${…}`, one expression and nothing around it) in words; null when it can't be put into words. */
export function describeCondition(condition: string): WhySeg[] | null {
  const m = /^\s*[$#]\{([^}]*)\}\s*$/.exec(condition);
  const tree = m ? parseExpr(m[1]) : null;
  return tree ? words(tree) : null;
}

/** The sentence for one gateway pass, and the conditions it couldn't put into words (shown apart, raw). */
export interface WhyExplanation { segments: WhySeg[]; raw: string[] }

const flowName = (f: WhyFlow): string => f.name || f.id;
const rule = (doc: string): string => doc.replace(/[.\s]+$/, '');

function join(parts: WhySeg[][], sep: string, last = sep): WhySeg[] {
  const out: WhySeg[] = [];
  parts.forEach((p, n) => { if (n > 0) out.push(text(n === parts.length - 1 ? last : sep)); out.push(...p); });
  return out;
}

/**
 * "**Urgent?** → *expedite*, because severity is **high** (this way is taken when severity is critical or high)";
 * for a default flow, "because none of the other ways matched: severity is **high** (expedite is taken only when
 * severity is critical)". A flow's documentation, when it has one, is the rule instead. A condition that can't be
 * put into words is left out of the sentence and listed in `raw`.
 */
export function explainDecision(d: GatewayDecision): WhyExplanation {
  const gateway: WhySeg = { kind: 'gateway', text: d.gatewayName || d.gatewayId };
  if (d.taken.length === 0) return { segments: [gateway, text(': no way out was taken')], raw: [] };
  const raw: string[] = [];
  const out: WhySeg[] = [gateway, text(' → '), ...join(d.taken.map((f) => [{ kind: 'flow', text: flowName(f) } as WhySeg]), ', ', ' and ')];
  const conditional = d.taken.filter((f) => f.condition !== null);
  const byDefault = conditional.length === 0;
  const values = d.seen.map((v) => v.value === null ? [text(`${v.name} was not set`)]
    : [text(`${v.name} is `), value(v.value.length > INLINE_CHARS || v.truncated ? `${v.value.slice(0, INLINE_CHARS)}…` : v.value)]);
  if (byDefault && d.passedOver.length > 0) out.push(text(', because none of the other ways matched'), ...(values.length ? [text(': '), ...join(values, ' and ')] : []));
  else if (values.length) out.push(text(', because '), ...join(values, ' and '));
  const rules: WhySeg[][] = [];
  for (const f of byDefault ? d.passedOver : conditional) {
    const said = f.documentation ? [text(rule(f.documentation))] : describeCondition(f.condition ?? '');
    if (!said) { raw.push(f.condition ?? ''); continue; }
    if (f.documentation) rules.push(said);
    else if (byDefault) rules.push([text(`${flowName(f)} is taken only when `), ...said]);
    else if (conditional.length === 1) rules.push([text('this way is taken when '), ...said]);
    else rules.push([text(`${flowName(f)} is taken when `), ...said]);
  }
  if (rules.length) out.push(text(' ('), ...join(rules, '; '), text(')'));
  return { segments: out, raw };
}

/** A value a sentence shows is cut here; the Variables tab has the whole of it. */
const INLINE_CHARS = 80;

// ── What an agent step said ──

/** One agent attempt as the instance view sends it: what the Why card needs of it. */
export interface WhyAttempt {
  id: string;
  activityId: string;
  role: string;
  state: string;
  outcome: string | null;
  /** The agent's own reason for its outcome (`termag process result --why`): untrusted plain text. */
  why: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The session it ran in, sent only to someone who could open it. */
  session: { projectId: string; workstream: string; archived: boolean } | null;
}

/** An agent step's reason, beside the step (activity instance) it ended. */
export interface AgentReason { stepId: string; attempt: WhyAttempt }

/**
 * Each agent step's reason: for every completed attempt that gave one, the entry of its step it ran in (same
 * activity, the entry started by the time the attempt did and not ended before it began, give or take
 * FIRED_WITHIN_MS: the attempt's times are termag's, the step's the engine's). Of several entries (a loop), the one
 * started nearest the attempt's start; of entries as near, the latest. Keyed by the step's activity instance id.
 */
export function agentReasons(steps: WhyStep[], attempts: WhyAttempt[]): Map<string, AgentReason> {
  const out = new Map<string, AgentReason>();
  for (const a of attempts) {
    if (a.state !== 'completed' || !a.why) continue;
    const began = ms(a.startedAt);
    let entry: WhyStep | null = null;
    let entryOff = Infinity;
    for (const s of steps) {
      if (s.activityId !== a.activityId || ms(s.startedAt) > began + FIRED_WITHIN_MS) continue;
      if (s.endedAt !== null && ms(s.endedAt) < began - FIRED_WITHIN_MS) continue;
      // An attempt starts soon after the engine hands its step out, so the entry started nearest to it is its own;
      // a clock a little off moves the attempt and the entries about alike. A tie goes to the later entry.
      const off = Math.abs(ms(s.startedAt) - began);
      if (off < entryOff || (off === entryOff && entry && ms(s.startedAt) >= ms(entry.startedAt))) { entry = s; entryOff = off; }
    }
    if (!entry) continue;
    // A retried step's later attempt, which is the one that ended it, wins.
    const had = out.get(entry.id);
    if (!had || ms(a.startedAt) >= ms(had.attempt.startedAt)) out.set(entry.id, { stepId: entry.id, attempt: a });
  }
  return out;
}

/**
 * The reason behind a gateway pass: that of an agent step with a flow into the gateway (the step whose outcome it
 * routes on) that ended within FIRED_WITHIN_MS before the gateway was entered, the latest of them; null when no such
 * step gave one. A gateway after another gateway never takes the reason of the step before the first.
 */
export function reasonForDecision(d: GatewayDecision, steps: WhyStep[], reasons: Map<string, AgentReason>): AgentReason | null {
  const gateway = steps.find((s) => s.id === d.stepId);
  if (!gateway) return null;
  const entered = ms(gateway.startedAt);
  let best: { r: AgentReason; ended: number } | null = null;
  for (const s of steps) {
    const r = reasons.get(s.id);
    if (!r || s.endedAt === null || !d.sources.includes(s.activityId)) continue;
    const ended = ms(s.endedAt);
    const d2 = entered - ended;
    if (d2 >= 0 && d2 <= FIRED_WITHIN_MS && (!best || ended >= best.ended)) best = { r, ended };
  }
  return best?.r ?? null;
}

/** One line of the Why card: a gateway pass (with the reason it routed on, if any), or an agent step's reason alone. */
export type WhyLine =
  | { kind: 'decision'; at: number; decision: GatewayDecision; reason: AgentReason | null }
  | { kind: 'reason'; at: number; reason: AgentReason; step: WhyStep };

/**
 * The card's lines, oldest first: each gateway pass, with the reason of the agent step it routed on; and each
 * other agent step's reason (a step with one way on, or one whose gateway isn't drawn) as a line of its own.
 */
export function whyLines(decisions: GatewayDecision[], steps: WhyStep[], attempts: WhyAttempt[]): WhyLine[] {
  const reasons = agentReasons(steps, attempts);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const used = new Set<string>();
  const lines: WhyLine[] = decisions.map((d) => {
    const reason = reasonForDecision(d, steps, reasons);
    if (reason) used.add(reason.stepId);
    return { kind: 'decision', at: ms(byId.get(d.stepId)?.startedAt ?? ''), decision: d, reason };
  });
  for (const r of reasons.values()) {
    if (used.has(r.stepId)) continue;
    const step = byId.get(r.stepId)!;
    lines.push({ kind: 'reason', at: ms(step.endedAt ?? step.startedAt), reason: r, step });
  }
  return lines.sort((a, b) => a.at - b.at);
}
