/**
 * The message router: what a
 * new record does to its project's processes. Operaton holds the waits; termag
 * holds the records, one per fact per project, and offers each record to every
 * open process of the project:
 *
 *   start      every one with a message start named `<its slug>/<kind>`
 *              (model.ts startMessageName;
 *              `<bpmn:message name="sec-patches/alert" />`) gets a new instance,
 *              with the record's first key as its business key and each key's
 *              value as a variable named by its type (`sha:ab12` → `sha`).
 *   correlate  an instance of any of them waits on a message named
 *              `<kind>/<key>` (`<bpmn:message name="ci-result/sha:${sha}" />`,
 *              which the engine resolves when the wait opens): that wait ends.
 *   hold       neither: the delivery is `no-match`, and the record waits for
 *              the re-offer tick.
 *
 * A wait names the one key type it correlates on, and its value comes from the
 * instance's own variable, so a record ends a wait only by carrying that exact
 * key: no record field picks the variable a wait is matched on, and a record
 * with any other key (a decoy) ends nothing. A wait whose message name has no
 * key is never offered a record. Another project's instances are never offered
 * it: each correlation names one instance, after checking it is an instance of
 * one of this project's processes.
 *
 * Re-offer: Operaton drops a message nothing waits for, so an early record (CI
 * finished before the instance reached its CI wait) would be lost. The leader's
 * tick lists the open message waits, and for each one it hasn't seen hands it
 * the newest record of that instance's project with the kind and key, if that
 * record never reached that instance. The record is inserted before the router
 * lists the waits, so a wait that opens after that listing finds it on its
 * first tick. A wait already seen is looked at again when a record of its kind
 * and key came in since the last finished tick (held when routing failed), and
 * afresh once its process reopens after being closed.
 *
 * Nothing is offered to a process whose creator doesn't have
 * agent-processes-enabled, that is suspended, or has no deployed version. A
 * record held for that reason never starts an instance later (a message start
 * isn't re-offered), though a later wait still gets it.
 */
import { createModdle } from './checker/termagProperties';
import { OperatonError, type OperatonClient, type PlainValue } from './engine';
import { toEngineVariables } from './engine';
import { startMessageName } from './model';
import { parseKey, RECORD_KIND_RE, RECORD_RETENTION_DAYS, type DeliveryRow, type RecordRouter, type RecordStore, type StoredRecord } from './records';

export type RouterEngine = Pick<OperatonClient, 'listMessageSubscriptions' | 'correlateMessage' | 'getProcessDefinitionXml' | 'listProcessInstances' | 'listHistoricProcessInstances' | 'listHistoricVariableInstances'>;

export interface RoutingProcess {
  id: string;
  /** Its project (UserProject id): whose records it gets. */
  userProjectId: string;
  /** Unique in its project: the `<process>` of its message start names. */
  slug: string;
  engineKey: string;
  tenantId: string;
  createdById: string;
  suspendedAt: Date | null;
  /** The deployed version's engine definition id, or null before the first deploy. */
  deployedDefinitionId: string | null;
}

export interface RouterDeps {
  engine: () => RouterEngine | null;
  store: RecordStore;
  processesByEngineKey(engineKeys: string[]): Promise<RoutingProcess[]>;
  /** Every process of the project. */
  processesInProject(userProjectId: string): Promise<RoutingProcess[]>;
  /** agent-processes-enabled for the process's creator. */
  enabled(userId: string): Promise<boolean>;
  /** The tenants the re-offer tick lists waits in (the worker's: their owner has the flag on). */
  tenants(): Promise<string[]>;
  now?: () => Date;
  log?: (line: string) => void;
}

/** The message name a wait on `key` of `kind` resolves to. */
export function waitMessageName(kind: string, key: string): string {
  return `${kind}/${key}`;
}

/** A wait's resolved message name as its kind and key, or null when it doesn't name one. */
export function parseWaitMessageName(name: string): { kind: string; key: string } | null {
  const slash = name.indexOf('/');
  if (slash <= 0) return null;
  const kind = name.slice(0, slash);
  const key = name.slice(slash + 1);
  return RECORD_KIND_RE.test(kind) && parseKey(key) ? { kind, key } : null;
}

/** The variables a message start sets: the record's id, and each key type's first value. */
export function startVariables(record: Pick<StoredRecord, 'id' | 'keys'>): Record<string, PlainValue> {
  const vars: Record<string, PlainValue> = {};
  for (const k of record.keys) {
    const p = parseKey(k);
    if (p && !(p.type in vars)) vars[p.type] = p.value;
  }
  return { ...vars, termagRecordId: record.id };
}

/** The names of a definition's message start events (static: the engine resolves no expression there). */
export async function startMessageNames(xml: string): Promise<Set<string>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { rootElement } = await createModdle().fromXML(xml) as { rootElement: any };
  const names = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const proc of (rootElement?.rootElements ?? []).filter((r: any) => r.$type === 'bpmn:Process')) {
    for (const el of proc.flowElements ?? []) {
      if (el.$type !== 'bpmn:StartEvent') continue;
      for (const d of el.eventDefinitions ?? []) if (d.$type === 'bpmn:MessageEventDefinition' && typeof d.messageRef?.name === 'string') names.add(d.messageRef.name);
    }
  }
  return names;
}

const definitionKeyOf = (definitionId: string) => definitionId.split(':')[0];
const SUBSCRIPTIONS_MAX = 1000;
const IDS_PER_QUERY = 100;
/** How far before the last tick the re-offer looks for new records (a record inserted while that tick ran). */
const RECENT_SLACK_MS = 60_000;
const RECENT_MAX = 2000;
/** A failed start is tried again up to this many times in all, within the window. */
const START_ATTEMPTS_MAX = 5;
const START_RETRY_WINDOW_MS = 10 * 60_000;
/** Starts sent again per tick, so the waits are never held up behind them; the tick reads this many refusals to find them. */
const START_RETRIES_PER_TICK = 20;
const START_RETRY_SCAN = 200;
/** An instance started this long before the record came in is not the record's. */
const START_HISTORY_SLACK_MS = 1000;
/** Instances of a process started since a record came in that are read, in one request, to find the record's own. */
const START_HISTORY_MAX = 500;
/** Instances whose `termagRecordId` one history request reads. */
const START_HISTORY_VARS_PER_QUERY = 100;

export function messageRouter(deps: RouterDeps): RecordRouter & {
  reoffer(): Promise<{ waits: number; delivered: number }>;
} {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const { store } = deps;
  // A deployed definition never changes, so its start messages are read once.
  const starts = new Map<string, Promise<Set<string>>>();
  function startsOf(engine: RouterEngine, definitionId: string): Promise<Set<string>> {
    let hit = starts.get(definitionId);
    if (!hit) {
      hit = engine.getProcessDefinitionXml({ id: definitionId }).then((xml) => (xml ? startMessageNames(xml) : new Set<string>()));
      hit.catch(() => starts.delete(definitionId));
      starts.set(definitionId, hit);
    }
    return hit;
  }

  /** Why nothing is offered for this process now, or null. */
  async function closed(p: RoutingProcess | null): Promise<string | null> {
    if (!p) return 'no such process';
    if (!p.deployedDefinitionId) return 'not deployed';
    if (p.suspendedAt) return 'suspended';
    if (!(await deps.enabled(p.createdById))) return 'agent processes are off for its creator';
    return null;
  }

  // One delivery at a time per instance in this process, so a record the route and the re-offer tick both offer
  // ends one wait, not that wait and the next one its instance opens under the same name.
  const instanceTurns = new Map<string, Promise<unknown>>();
  function oneAtATime<T>(processInstanceId: string, fn: () => Promise<T>): Promise<T> {
    const turn = (instanceTurns.get(processInstanceId) ?? Promise.resolve()).catch(() => {}).then(fn);
    instanceTurns.set(processInstanceId, turn);
    void turn.catch(() => {}).finally(() => { if (instanceTurns.get(processInstanceId) === turn) instanceTurns.delete(processInstanceId); });
    return turn;
  }

  /** Deliver to one instance's wait; null when the wait was gone by then, or the record already ended one of that name there. */
  function correlateTo(engine: RouterEngine, record: StoredRecord, messageName: string, processInstanceId: string, extra: Record<string, unknown> = {}): Promise<DeliveryRow | null> {
    return oneAtATime(processInstanceId, async () => {
      const had = await store.deliveries(record.id);
      if (had.some((d) => d.processInstanceId === processInstanceId && d.messageName === messageName && d.result === 'correlated')) return null;
      return correlateOnce(engine, record, messageName, processInstanceId, extra);
    });
  }

  async function correlateOnce(engine: RouterEngine, record: StoredRecord, messageName: string, processInstanceId: string, extra: Record<string, unknown>): Promise<DeliveryRow | null> {
    const input = { messageName, processInstanceId, processVariables: toEngineVariables({ termagLastRecordId: record.id }) };
    let r = await engine.correlateMessage(input);
    // Two waits on one name in one instance (parallel branches): both get it.
    if (r.kind === 'ambiguous') r = await engine.correlateMessage({ ...input, all: true });
    if (r.kind !== 'correlated') return null;
    const d: DeliveryRow = { recordId: record.id, messageName, correlation: { processInstanceId, ...extra }, result: 'correlated', processInstanceId };
    await store.addDelivery(d);
    log(`record ${record.id} (${record.kind}) ended the wait ${messageName} of instance ${processInstanceId}`);
    return d;
  }

  /**
   * Whether the engine ran this record's start: an instance of the process started since the record came in whose
   * `termagRecordId` is the record's (history, so finished ones too). `unknown` when the engine can't say, or
   * more than START_HISTORY_MAX instances started since.
   */
  async function startRunOf(engine: RouterEngine, q: RoutingProcess, record: StoredRecord): Promise<{ answer: 'yes'; processInstanceId: string } | { answer: 'no' | 'unknown' }> {
    try {
      const since = new Date(record.receivedAt.getTime() - START_HISTORY_SLACK_MS);
      // One read, so a start that commits meanwhile can't shift the rows between pages.
      const instances = await engine.listHistoricProcessInstances({ processDefinitionKey: q.engineKey, tenantIdIn: [q.tenantId], businessKey: record.keys[0], startedAfter: since, maxResults: START_HISTORY_MAX + 1 });
      // The oldest are read; with more than that, a record's instance not among them can't be ruled out.
      const read = instances.slice(0, START_HISTORY_MAX);
      for (let i = 0; i < read.length; i += START_HISTORY_VARS_PER_QUERY) {
        const ids = read.slice(i, i + START_HISTORY_VARS_PER_QUERY).map((x) => x.id);
        const vars = await engine.listHistoricVariableInstances({ processInstanceIdIn: ids, variableName: 'termagRecordId' });
        const own = vars.find((v) => v.value === record.id);
        if (own) return { answer: 'yes', processInstanceId: own.processInstanceId };
      }
      return { answer: instances.length > START_HISTORY_MAX ? 'unknown' : 'no' };
    } catch { return { answer: 'unknown' }; }
  }

  /**
   * Offer the record to one process's message start. A refused start is stored with whether the tick may send it again
   * (`retry`: the engine failed or never answered, so the start may not have run; until `deadline`, the first try's
   * time and START_RETRY_WINDOW_MS, up to START_ATTEMPTS_MAX tries). A try's own row replaces the earlier open ones.
   */
  async function startOne(engine: RouterEngine, record: StoredRecord, q: RoutingProcess, attempt: number, deadline = now().getTime() + START_RETRY_WINDOW_MS): Promise<DeliveryRow[]> {
    const messageName = startMessageName(q.slug, record.kind);
    const businessKey = record.keys[0];
    const settle = async (d: DeliveryRow) => {
      await store.addDelivery(d);
      if (attempt > 1) await store.supersedeRefusedStarts(record.id, q.id, attempt);
    };
    let r: Awaited<ReturnType<RouterEngine['correlateMessage']>>;
    try {
      // The checker names no wait like a start (start-message rule), so this can only start an instance.
      r = await engine.correlateMessage({
        messageName, tenantId: q.tenantId, businessKey,
        processVariables: toEngineVariables(startVariables(record)),
      });
    } catch (err) {
      // This process's start failed (say, its first steps read a variable the record doesn't set); the others still start.
      const error = (err as Error).message.slice(0, 300);
      const retry = attempt < START_ATTEMPTS_MAX && now().getTime() < deadline && err instanceof OperatonError && (err.status === 0 || err.status >= 500);
      const d: DeliveryRow = { recordId: record.id, messageName, correlation: { process: q.id, error, attempt, ...(retry ? { retry: true, deadline } : {}) }, result: 'refused', processInstanceId: null };
      await settle(d);
      log(`record ${record.id} (${record.kind}) could not start ${q.engineKey} (try ${attempt}): ${error}`);
      return [d];
    }
    if (r.kind !== 'correlated') return [];
    const out: DeliveryRow[] = [];
    for (const res of r.results) {
      const pi = res.processInstance?.id ?? res.execution?.processInstanceId ?? null;
      const d: DeliveryRow = {
        recordId: record.id, messageName, correlation: { businessKey: businessKey ?? null, process: q.id, attempt },
        result: res.resultType === 'ProcessDefinition' ? 'started' : 'correlated', processInstanceId: pi,
      };
      await settle(d);
      out.push(d);
      log(`record ${record.id} (${record.kind}) ${d.result} instance ${pi} of ${q.engineKey}`);
    }
    return out;
  }

  /**
   * Sends again the refused starts open to a retry (a few a tick, after the waits). Each is first checked against the
   * engine's history: one the engine ran is recorded as started, and one it can't say anything about waits for the next tick.
   */
  async function retryStarts(engine: RouterEngine): Promise<void> {
    let sent = 0;
    for (const { record, delivery } of await store.refusedStarts(now(), START_RETRY_SCAN)) {
      if (sent >= START_RETRIES_PER_TICK) break;
      const process = String(delivery.correlation.process ?? '');
      const attempt = Number(delivery.correlation.attempt ?? 1);
      try {
        const q = (await deps.processesInProject(record.userProjectId)).find((x) => x.id === process);
        if (!q || !(await startsOf(engine, q.deployedDefinitionId ?? '')).has(startMessageName(q.slug, record.kind))) {
          await store.supersedeRefusedStarts(record.id, process, attempt + 1); // nothing to send it to
          continue;
        }
        if (await closed(q)) continue; // looked at again once it reopens; no try is spent
        const ran = await startRunOf(engine, q, record);
        if (ran.answer === 'unknown') continue;
        if (ran.answer === 'yes') {
          sent++;
          const d: DeliveryRow = { recordId: record.id, messageName: delivery.messageName, correlation: { businessKey: record.keys[0] ?? null, process, attempt, found: true }, result: 'started', processInstanceId: ran.processInstanceId };
          await store.addDelivery(d);
          await store.supersedeRefusedStarts(record.id, process, attempt + 1);
          log(`record ${record.id} (${record.kind}) had started instance ${ran.processInstanceId} of ${q.engineKey}`);
          continue;
        }
        if (now().getTime() >= Number(delivery.correlation.deadline)) continue; // it ran out while the history was read; a start the history shows is recorded above, deadline or not
        sent++;
        await startOne(engine, record, q, attempt + 1, Number(delivery.correlation.deadline));
      } catch (err) {
        log(`record ${record.id}: trying its start again failed: ${(err as Error).message}`);
      }
    }
  }

  async function route(record: StoredRecord): Promise<DeliveryRow[]> {
    const engine = deps.engine();
    const held = async (why: string): Promise<DeliveryRow[]> => {
      const d: DeliveryRow = { recordId: record.id, messageName: record.kind, correlation: { held: why }, result: 'no-match', processInstanceId: null };
      await store.addDelivery(d);
      return [d];
    };
    if (!engine) return held('no engine');
    const open: RoutingProcess[] = [];
    for (const q of await deps.processesInProject(record.userProjectId)) if (!(await closed(q))) open.push(q);
    if (open.length === 0) return held('no open process in the project');
    const byKey = new Map(open.map((q) => [q.engineKey, q]));
    const tenants = [...new Set(open.map((q) => q.tenantId))];
    const out: DeliveryRow[] = [];

    // Waits: each key the record carries, as a message name an instance of one of the project's processes may wait on.
    // All are listed before any is ended, so the record ends the waits open when it came in, never one its own
    // delivery opened (whatever the order of its keys).
    const targets: Array<{ messageName: string; pi: string; q: RoutingProcess }> = [];
    for (const key of record.keys) {
      const messageName = waitMessageName(record.kind, key);
      const subs = await engine.listMessageSubscriptions({ eventName: messageName, tenantIdIn: tenants, maxResults: SUBSCRIPTIONS_MAX });
      const waiting = [...new Set(subs.map((s) => s.processInstanceId).filter((id): id is string => !!id))];
      for (let i = 0; i < waiting.length; i += IDS_PER_QUERY) {
        for (const r of await engine.listProcessInstances({ processInstanceIds: waiting.slice(i, i + IDS_PER_QUERY), tenantIdIn: tenants })) {
          const q = byKey.get(r.definitionKey ?? definitionKeyOf(r.definitionId));
          if (q && q.tenantId === r.tenantId) targets.push({ messageName, pi: r.id, q });
        }
      }
    }
    for (const t of targets) {
      try {
        const d = await correlateTo(engine, record, t.messageName, t.pi, { process: t.q.id });
        if (d) out.push(d);
        else {
          // The re-offer tick ended this wait with the record first: that delivery is the answer, not a miss.
          const had = (await store.deliveries(record.id)).find((x) => x.result === 'correlated' && x.processInstanceId === t.pi && x.messageName === t.messageName);
          if (had) out.push(had);
        }
      } catch (err) {
        // Not delivered to this instance, so the re-offer tick offers it again while the wait is open.
        log(`record ${record.id} (${record.kind}): the wait ${t.messageName} of instance ${t.pi} failed: ${(err as Error).message}`);
      }
    }

    // Starts: every one whose message start is `<its slug>/<kind>`.
    // (Operaton's definition query ignores a message-name filter, so each deployed XML says.)
    for (const q of open) {
      if (!(await startsOf(engine, q.deployedDefinitionId!)).has(startMessageName(q.slug, record.kind))) continue;
      out.push(...await startOne(engine, record, q, 1));
    }

    if (out.length === 0) {
      const d: DeliveryRow = { recordId: record.id, messageName: record.kind, correlation: { keys: record.keys }, result: 'no-match', processInstanceId: null };
      await store.addDelivery(d);
      out.push(d);
    }
    return out;
  }

  // Waits the tick has already offered records to (subscription id → its process's engine key, '' when it isn't one
  // of termag's), pruned to the ones still open. A seen wait is looked at again when a record it could take came in
  // since the last finished tick (one held because routing failed), and forgotten while its process is closed, so it
  // is looked at afresh once the process reopens: it never misses a record held after its first look.
  const seen = new Map<string, string>();
  let lastTick: Date | null = null;

  async function reofferWaits(): Promise<{ waits: number; delivered: number }> {
    const out = { waits: 0, delivered: 0 };
    const engine = deps.engine();
    if (!engine) return out;
    const tenants = await deps.tenants();
    if (tenants.length === 0) { seen.clear(); return out; }
    const tick = now();
    // The wait names records received since just before the last tick could end (null: too many to list, look at all).
    const recent = lastTick ? await store.recentWaitNames(new Date(lastTick.getTime() - RECENT_SLACK_MS), RECENT_MAX) : new Set<string>();
    const subs = await engine.listMessageSubscriptions({ tenantIdIn: tenants, maxResults: SUBSCRIPTIONS_MAX });
    const open = new Set(subs.map((s) => s.id));
    for (const id of seen.keys()) if (!open.has(id)) seen.delete(id);
    const seenKeys = [...new Set([...seen.values()].filter(Boolean))];
    if (seenKeys.length) {
      const closedKeys = new Set<string>();
      for (const p of await deps.processesByEngineKey(seenKeys)) if (await closed(p)) closedKeys.add(p.engineKey);
      for (const [id, k] of seen) if (closedKeys.has(k)) seen.delete(id);
    }
    const fresh = subs.filter((s) => (!seen.has(s.id) || !recent || recent.has(s.eventName)) && s.processInstanceId && parseWaitMessageName(s.eventName));
    if (fresh.length === 0) { lastTick = tick; return out; }

    // Which process each waiting instance is an instance of.
    const keyOf = new Map<string, string>();
    const ids = [...new Set(fresh.map((s) => s.processInstanceId))];
    for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
      for (const r of await engine.listProcessInstances({ processInstanceIds: ids.slice(i, i + IDS_PER_QUERY) })) keyOf.set(r.id, r.definitionKey ?? definitionKeyOf(r.definitionId));
    }
    const processes = new Map((await deps.processesByEngineKey([...new Set(keyOf.values())])).map((p) => [p.engineKey, p]));
    const isOpen = new Map<string, boolean>();
    const since = new Date(now().getTime() - RECORD_RETENTION_DAYS * 86_400_000);

    for (const s of fresh) {
      out.waits++;
      const engineKey = keyOf.get(s.processInstanceId);
      const p = engineKey ? processes.get(engineKey) : undefined;
      if (!p) { if (engineKey) seen.set(s.id, ''); continue; } // not one of termag's processes, or the instance just ended
      if (!isOpen.has(p.id)) isOpen.set(p.id, !(await closed(p)));
      if (!isOpen.get(p.id)) continue; // suspended or off: look again once it's open
      const wait = parseWaitMessageName(s.eventName)!;
      try {
        const record = await store.heldFor(p.userProjectId, wait.kind, wait.key, s.processInstanceId, since);
        if (record && await correlateTo(engine, record, s.eventName, s.processInstanceId, { reoffered: true, subscriptionId: s.id })) out.delivered++;
        seen.set(s.id, p.engineKey);
      } catch (err) {
        log(`re-offer to ${s.eventName} of instance ${s.processInstanceId} failed: ${(err as Error).message}`);
      }
    }
    lastTick = tick;
    return out;
  }

  async function reoffer(): Promise<{ waits: number; delivered: number }> {
    const out = await reofferWaits();
    const engine = deps.engine();
    if (engine && (await deps.tenants()).length > 0) await retryStarts(engine).catch((err) => log(`start retries failed: ${(err as Error).message}`));
    return out;
  }

  return { route, reoffer };
}
