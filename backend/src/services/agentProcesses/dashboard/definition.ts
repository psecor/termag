/**
 * What the dashboard needs from a deployed definition's BPMN: its flow nodes
 * in document order, and which of them an instance can stand at (a kanban
 * column). Read once per engine definition id (definitions never change).
 */
import { createModdle } from '../checker/termagProperties';

export interface FlowNode {
  id: string;
  /** The element's name, or a fallback that says what it is ("Waiting (timer)"). */
  label: string;
  /** The BPMN type without its prefix: `serviceTask`, `intermediateCatchEvent`, … */
  type: string;
  /** An instance can stand here (a task, a catch event, an event-based gateway, a call activity). */
  column: boolean;
}

const COLUMN_TYPES = new Set([
  'task', 'serviceTask', 'userTask', 'scriptTask', 'sendTask', 'receiveTask', 'businessRuleTask', 'manualTask',
  'callActivity', 'intermediateCatchEvent', 'eventBasedGateway',
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;

function eventKind(el: El): string | null {
  const defs: El[] = el.eventDefinitions ?? [];
  const t = defs[0]?.$type as string | undefined;
  if (!t) return null;
  return ({ 'bpmn:TimerEventDefinition': 'timer', 'bpmn:MessageEventDefinition': 'message', 'bpmn:SignalEventDefinition': 'signal', 'bpmn:ConditionalEventDefinition': 'condition' } as Record<string, string>)[t] ?? null;
}

function labelOf(el: El, type: string): string {
  const name = typeof el.name === 'string' ? el.name.replace(/\s+/g, ' ').trim() : '';
  if (name) return name.slice(0, 200);
  if (type === 'intermediateCatchEvent') {
    const kind = eventKind(el);
    return kind ? `Waiting (${kind})` : 'Waiting';
  }
  if (type === 'eventBasedGateway') return 'Waiting (first event)';
  return el.id;
}

/** The flow nodes of the definition's first process, subprocesses' included, in document order. */
export async function flowNodesOf(xml: string): Promise<FlowNode[]> {
  const { rootElement: defs } = await createModdle().fromXML(xml);
  const proc = ((defs as El).rootElements ?? []).find((e: El) => e.$type === 'bpmn:Process');
  const out: FlowNode[] = [];
  const walk = (elements: El[]) => {
    for (const el of elements ?? []) {
      const t = String(el.$type ?? '');
      if (!t.startsWith('bpmn:') || t === 'bpmn:SequenceFlow' || typeof el.id !== 'string') continue;
      const type = t[5].toLowerCase() + t.slice(6);
      if (type === 'dataObject' || type === 'dataObjectReference' || type === 'dataStoreReference') continue;
      out.push({ id: el.id, label: labelOf(el, type), type, column: COLUMN_TYPES.has(type) });
      if (type === 'subProcess') walk(el.flowElements);
    }
  };
  walk(proc?.flowElements ?? []);
  return out;
}
