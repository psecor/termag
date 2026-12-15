/**
 * What a deployed definition says about its questions (user tasks) and their
 * deadlines, read from the definition's XML once per definition id
 * (a deployed definition never changes). Pure apart from the cache.
 *
 * A question:
 *   - its answers are the value ids of its enum form field `answer`
 *     (`<operaton:formField id="answer" type="enum">`); the chosen one becomes
 *     the process variable `answer`, which the gateway after it routes on;
 *   - tier 3 has an interrupting deadline whose path sets a default `answer`
 *     (checker rule R-5), which Needs-you shows as the recommendation;
 *   - its `<bpmn:documentation>` is the question's evidence, as the engine's
 *     task description.
 */
import { answerChoicesOf, defaultAnswerOf } from './checker/rules';
import { createModdle, genericAttr, readTermag } from './checker/termagProperties';

export interface QuestionFacts {
  activityId: string;
  name: string | null;
  /** The answers, in order; null: the task has no `answer` enum (the checker refuses that). */
  choices: string[] | null;
  /** The answer each value id is shown as (its `name`), when it has one. */
  labels: Record<string, string>;
  tier: string | null;
  /** The tier-3 deadline's answer; null for tier 4, or one set by an expression. */
  defaultAnswer: string | null;
}

export interface DefinitionFacts {
  questions: Map<string, QuestionFacts>;
  /** Each step's interrupting boundary timers (its deadlines), by the step's id. */
  deadlines: Map<string, string[]>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;

export async function definitionFacts(xml: string): Promise<DefinitionFacts> {
  const { rootElement: defs } = await createModdle().fromXML(xml);
  const proc = ((defs as El).rootElements ?? []).find((e: El) => e.$type === 'bpmn:Process');
  const questions = new Map<string, QuestionFacts>();
  const all: El[] = [];
  const collect = (els: El[]) => { for (const el of els ?? []) { all.push(el); if (el.$type === 'bpmn:SubProcess') collect(el.flowElements); } };
  collect(proc?.flowElements ?? []);
  const flows = all.filter((el) => el.$type === 'bpmn:SequenceFlow');
  const deadlines = new Map<string, string[]>();
  for (const b of all) {
    if (b.$type !== 'bpmn:BoundaryEvent' || b.cancelActivity === false || !b.attachedToRef?.id) continue;
    if (!(b.eventDefinitions ?? []).some((d: El) => d.$type === 'bpmn:TimerEventDefinition')) continue;
    deadlines.set(b.attachedToRef.id, [...(deadlines.get(b.attachedToRef.id) ?? []), b.id]);
  }
  for (const el of all) {
    if (el.$type !== 'bpmn:UserTask') continue;
    const tier = readTermag(el).tier ?? null;
    let defaultAnswer: string | null = null;
    if (tier === '3') {
      const timer = all.find((b) => b.$type === 'bpmn:BoundaryEvent' && b.attachedToRef?.id === el.id && b.cancelActivity !== false
        && (b.eventDefinitions ?? []).some((d: El) => d.$type === 'bpmn:TimerEventDefinition'));
      const next = timer ? flows.find((f) => f.sourceRef?.id === timer.id)?.targetRef : undefined;
      defaultAnswer = defaultAnswerOf(next) ?? null;
    }
    questions.set(el.id, { activityId: el.id, name: el.name ?? null, choices: answerChoicesOf(el), labels: labelsOf(el), tier, defaultAnswer });
  }
  return { questions, deadlines };
}

function labelsOf(task: El): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of task?.extensionElements?.values ?? []) {
    if (v.$type !== 'operaton:formData') continue;
    for (const f of v.$children ?? []) {
      if (f.$type !== 'operaton:formField' || genericAttr(f, 'id') !== 'answer') continue;
      for (const x of f.$children ?? []) {
        const id = genericAttr(x, 'id'), name = genericAttr(x, 'name');
        if (x.$type === 'operaton:value' && id && name) out[id] = name;
      }
    }
  }
  return out;
}

/** The facts of definitions by id, each read once. A failed read is retried on the next call. */
export function definitionCache(xmlOf: (definitionId: string) => Promise<string | null>, max = 200) {
  const cache = new Map<string, Promise<DefinitionFacts | null>>();
  return async (definitionId: string): Promise<DefinitionFacts | null> => {
    let p = cache.get(definitionId);
    if (!p) {
      p = xmlOf(definitionId).then((xml) => (xml ? definitionFacts(xml) : null));
      p.catch(() => cache.delete(definitionId));
      if (cache.size >= max) cache.delete(cache.keys().next().value!);
      cache.set(definitionId, p);
    }
    const facts = await p;
    if (!facts) cache.delete(definitionId);
    return facts;
  };
}
