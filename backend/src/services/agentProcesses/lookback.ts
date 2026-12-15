/**
 * Lookback: the records of a
 * project (whichever process they came in through) about the same things, by key or entity, since a time. Two readers:
 *
 *   op.lookback   a deterministic step that puts lookback's answer into plain
 *                 process variables, so a DMN decision (a business rule task
 *                 after it) can take them as inputs:
 *
 *                   <bpmn:serviceTask id="seen" operaton:type="external" operaton:topic="op.lookback">
 *                     <bpmn:extensionElements><operaton:properties>
 *                       <operaton:property name="keys" value="ghsa,repo" />   key types; values from those variables
 *                       <operaton:property name="kinds" value="alert" />      optional: only these kinds
 *                       <operaton:property name="since" value="P30D" />       optional (default P30D, at most P180D)
 *                       <operaton:property name="out" value="seen" />        optional variable prefix (default lookback)
 *                     </operaton:properties></bpmn:extensionElements>
 *                   </bpmn:serviceTask>
 *
 *                 sets `<out>Count` (records found, the step's own record
 *                 excluded), `<out>Kinds` (their kinds, sorted, comma-joined)
 *                 and `<out>Newest` (the newest one's time, ISO, or null).
 *   show          an agent step's `termag process show` lists the records
 *                 lookback finds for the keys of the instance's own records.
 */
import type { PlainValue } from './engine';
import { fromEngineVariables, type OperatonClient } from './engine';
import { INSTANCE_RECORD_VARS, parseKey, RECORD_KIND_RE, RECORD_RETENTION_DAYS, type RecordStore, type StoredRecord } from './records';
import type { TopicHandler } from './topics';
import { TaskFailure } from './worker/failure';

export const LOOKBACK_MAX = 200;
export const LOOKBACK_DEFAULT_DAYS = 30;

export interface LookbackQuery {
  keys?: readonly string[];
  entities?: readonly string[];
  kinds?: readonly string[];
  since: Date;
  limit?: number;
  /** Records left out before the limit applies (an instance's own). */
  excludeIds?: readonly string[];
}

/** The project's records with any of `keys` (or `entities`) since `since`, newest first. No keys and no entities: none. */
export async function lookback(store: Pick<RecordStore, 'lookback'>, userProjectId: string, q: LookbackQuery): Promise<StoredRecord[]> {
  const keys = [...new Set(q.keys ?? [])].filter((k) => parseKey(k));
  const entities = [...new Set(q.entities ?? [])].filter((k) => parseKey(k));
  if (keys.length === 0 && entities.length === 0) return [];
  const kinds = q.kinds?.length ? [...q.kinds] : undefined;
  return store.lookback(userProjectId, { keys, entities, kinds, since: q.since, limit: Math.min(q.limit ?? LOOKBACK_MAX, LOOKBACK_MAX), excludeIds: q.excludeIds?.length ? [...q.excludeIds] : undefined });
}

/** `P<n>D`, `PT<n>H` or `P<n>DT<n>H` as milliseconds, at most RECORD_RETENTION_DAYS; null when it isn't one. */
export function parseSince(raw: string): number | null {
  const m = /^P(?:(\d{1,3})D)?(?:T(\d{1,4})H)?$/.exec(raw);
  if (!m || (!m[1] && !m[2])) return null;
  const ms = (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3_600_000;
  return ms > 0 && ms <= RECORD_RETENTION_DAYS * 86_400_000 ? ms : null;
}

const list = (raw: string | undefined) => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const VAR_PREFIX_RE = /^[a-z][A-Za-z0-9_]{0,31}$/;

export interface LookbackTopicDeps {
  store: Pick<RecordStore, 'lookback'>;
  engine: Pick<OperatonClient, 'getProcessInstanceVariables'>;
  /** The project (UserProject id) of the termag process an engine definition key is. */
  projectOf(engineKey: string): Promise<string | null>;
  now?: () => Date;
}

let topicDeps: LookbackTopicDeps | null = null;
/** The production deps, set by the worker's wiring (worker/index.ts); tests pass their own to `lookbackTopic`. */
export function setLookbackTopicDeps(d: LookbackTopicDeps | null): void { topicDeps = d; }

/** The `op.lookback` step. Its configuration errors are incidents at once; a missing variable counts as no key. */
export function lookbackTopic(deps: () => LookbackTopicDeps | null = () => topicDeps): TopicHandler {
  return {
    topic: 'op.lookback',
    async run({ task, properties }) {
      const d = deps();
      if (!d) throw new TaskFailure('op.lookback: records are not wired on this orchestrator', true);
      const types = list(properties.keys);
      const entityTypes = list(properties.entities);
      if (types.length === 0 && entityTypes.length === 0) throw new TaskFailure('op.lookback needs a `keys` or `entities` property (key types, comma-separated)', false);
      const kinds = list(properties.kinds);
      const badKind = kinds.find((k) => !RECORD_KIND_RE.test(k));
      if (badKind !== undefined) throw new TaskFailure(`op.lookback: ${JSON.stringify(badKind).slice(0, 60)} is not a record kind`, false);
      const sinceMs = properties.since === undefined ? LOOKBACK_DEFAULT_DAYS * 86_400_000 : parseSince(properties.since);
      if (sinceMs === null) throw new TaskFailure(`op.lookback: since must be like P30D or PT6H, at most P${RECORD_RETENTION_DAYS}D`, false);
      const out = properties.out ?? 'lookback';
      if (!VAR_PREFIX_RE.test(out) || out.startsWith('termag')) throw new TaskFailure('op.lookback: `out` must be a variable name prefix', false);

      const userProjectId = await d.projectOf(task.processDefinitionKey);
      if (!userProjectId) throw new TaskFailure(`op.lookback: ${task.processDefinitionKey} is not a termag process`, false);
      const vars = fromEngineVariables((await d.engine.getProcessInstanceVariables(task.processInstanceId)) ?? {});
      const keyed = (ts: string[]) => ts.flatMap((t) => {
        const v = vars[t];
        return typeof v === 'string' || typeof v === 'number' ? [`${t}:${v}`] : [];
      });
      const now = (d.now ?? (() => new Date()))();
      const own = new Set(INSTANCE_RECORD_VARS.map((v) => vars[v]).filter((x): x is string => typeof x === 'string'));
      const found = await lookback(d.store, userProjectId, { keys: keyed(types), entities: keyed(entityTypes), kinds, since: new Date(now.getTime() - sinceMs), excludeIds: [...own] });
      const variables: Record<string, PlainValue> = {
        [`${out}Count`]: found.length,
        [`${out}Kinds`]: [...new Set(found.map((r) => r.kind))].sort().join(','),
        [`${out}Newest`]: found[0]?.receivedAt.toISOString() ?? null,
      };
      return { variables };
    },
  };
}
