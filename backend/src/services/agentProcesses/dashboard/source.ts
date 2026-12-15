/**
 * One process's engine read for its dashboard views (projection.ts), done
 * when a dashboard is open (data.ts, which keeps it a few seconds for every
 * viewer). Reads are paged (PAGE a page, up to MAX_PAGES) and ordered so the
 * rows kept are the ones the views need:
 *   - running instances newest first, and the ones ended in the last 7 days
 *     by end time, so the latest to finish are kept whenever they started;
 *   - the open steps of every version a running instance is on, newest
 *     first and only those started since the oldest listed instance did,
 *     to the end (up to OPEN_MAX_PAGES): every listed instance needs its lane;
 *   - per version, the newest page of steps that ended in the window: the
 *     timeline shows the newest DASHBOARD_MAX_EVENTS of them, fewer than a page;
 *   - per version, the end events reached since just before the oldest
 *     listed ended instance ended, to the end (up to OPEN_MAX_PAGES), for
 *     the end each one finished at: only a done state counts as done;
 *   - open user tasks and incidents newest first.
 * Each version's BPMN (its steps, for the lanes) is read once.
 */
import type { OperatonClient } from '../engine/client';
import type { HistoricActivityInstance, HistoricProcessInstance } from '../engine/types';
import type { SourceProcess } from './data';
import { flowNodesOf, type FlowNode } from './definition';
import { DONE_WINDOW_MS, type DashboardActivity, type ProcessSource } from './projection';

export const PAGE = 500;
/** The most pages one list read takes (2,000 rows). */
export const MAX_PAGES = 4;
/** Open steps are read to the end, up to 10,000: the board needs the open step of every running instance listed. */
export const OPEN_MAX_PAGES = 20;

/** The end events the checker allows (checker/rules.ts), as the engine names their steps. */
const END_TYPES = ['noneEndEvent', 'terminateEndEvent'];
/** How much earlier than its instance's end time an end event's own end time may be. */
const END_SLACK_MS = 60_000;

export type SourceEngine = Pick<OperatonClient,
  'listProcessDefinitions' | 'getProcessDefinitionXml' | 'listHistoricProcessInstances' | 'listHistoricActivityInstances' | 'listTasks' | 'listIncidents'>;

/** Every page of a list query, up to `maxPages`. */
async function paged<T>(read: (page: { firstResult: number; maxResults: number }) => Promise<T[]>, maxPages = MAX_PAGES): Promise<T[]> {
  const out: T[] = [];
  for (let n = 0; n < maxPages; n++) {
    const rows = await read({ firstResult: n * PAGE, maxResults: PAGE });
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

const toActivity = (a: HistoricActivityInstance): DashboardActivity => ({
  id: a.id, activityId: a.activityId, activityName: a.activityName, activityType: a.activityType,
  processInstanceId: a.processInstanceId, startTime: a.startTime, endTime: a.endTime, canceled: a.canceled,
});

/** A reader for `ProcessSource`s, keeping each version's steps once read (definitions never change). */
export function createSourceReader(deps: { engine: SourceEngine }) {
  const { engine } = deps;
  const nodes = new Map<string, FlowNode[]>();

  async function nodesOf(definitionId: string): Promise<FlowNode[]> {
    const known = nodes.get(definitionId);
    if (known) return known;
    const xml = await engine.getProcessDefinitionXml({ id: definitionId });
    const read = xml ? await flowNodesOf(xml) : [];
    nodes.set(definitionId, read);
    return read;
  }

  return async function readSource(p: SourceProcess, at: Date): Promise<ProcessSource> {
    const tenantIdIn = [p.tenantId];
    const process = { id: p.id, slug: p.slug, label: p.label };
    const defs = (await engine.listProcessDefinitions({ key: p.engineKey, tenantIdIn })).sort((a, b) => b.version - a.version);
    if (!defs.length) return { process, definitions: [], instances: [], open: [], recent: [], ends: {}, userTasks: [], incidents: [] };
    const windowStart = new Date(at.getTime() - DONE_WINDOW_MS);
    const [unfinished, ended, userTasks, incidents] = await Promise.all([
      paged((page) => engine.listHistoricProcessInstances({ processDefinitionKey: p.engineKey, tenantIdIn, unfinished: true, order: 'desc', ...page })),
      paged((page) => engine.listHistoricProcessInstances({ processDefinitionKey: p.engineKey, tenantIdIn, finishedAfter: windowStart, byEndTime: true, order: 'desc', ...page })),
      paged((page) => engine.listTasks({ processDefinitionKey: p.engineKey, tenantIdIn, sortBy: 'created', sortOrder: 'desc', ...page })),
      paged((page) => engine.listIncidents({ processDefinitionKeyIn: [p.engineKey], tenantIdIn, sortBy: 'incidentTimestamp', sortOrder: 'desc', ...page })),
    ]);
    const instances = new Map<string, HistoricProcessInstance>();
    for (const i of [...unfinished, ...ended]) instances.set(i.id, i);
    // Per version a running instance is on, the start of the oldest one listed: none of the listed
    // instances' open steps started before it, so the read skips the open steps of unlisted ones.
    const liveSince = new Map<string, number>();
    for (const i of unfinished) {
      const t = new Date(i.startTime).getTime();
      liveSince.set(i.processDefinitionId, Math.min(liveSince.get(i.processDefinitionId) ?? t, t));
    }
    const liveDefs = [...liveSince.keys()].sort();
    const usedDefs = [...new Set([defs[0].id, ...[...instances.values()].map((i) => i.processDefinitionId)])].sort();

    // The end each listed instance that ended reached (done only at a done state), of the end kinds the checker allows:
    // per version, from just before the oldest listed one ended, to the end (up to OPEN_MAX_PAGES), since running
    // instances' branches reach ends too. The run's last end is at its end time; END_SLACK_MS allows for the clock.
    const endedSince = new Map<string, number>();
    for (const i of ended) {
      const t = new Date(i.endTime ?? at).getTime();
      endedSince.set(i.processDefinitionId, Math.min(endedSince.get(i.processDefinitionId) ?? t, t));
    }
    const endsRead = [...endedSince.keys()].sort().flatMap((id) => END_TYPES.map((activityType) => paged((page) => engine.listHistoricActivityInstances({
      processDefinitionId: id, activityType, finishedAfter: new Date(endedSince.get(id)! - END_SLACK_MS), byEndTime: true, order: 'desc', ...page,
    }), OPEN_MAX_PAGES)));
    const [open, recent, endRows] = await Promise.all([
      Promise.all(liveDefs.map((id) => paged((page) => engine.listHistoricActivityInstances({
        processDefinitionId: id, unfinished: true, startedAfter: new Date(liveSince.get(id)! - 1), order: 'desc', ...page,
      }), OPEN_MAX_PAGES))).then((r) => r.flat()),
      Promise.all(usedDefs.map((id) => engine.listHistoricActivityInstances({ processDefinitionId: id, finishedAfter: windowStart, byEndTime: true, order: 'desc', firstResult: 0, maxResults: PAGE }))).then((r) => r.flat()),
      Promise.all(endsRead).then((r) => r.flat()),
    ]);
    // Parallel branches can reach several ends: the run finished at the last one, of either kind.
    const ends: Record<string, string> = {};
    const endedAt: Record<string, number> = {};
    for (const a of endRows) {
      const t = a.endTime ? new Date(a.endTime).getTime() : 0;
      if (!instances.has(a.processInstanceId) || t < (endedAt[a.processInstanceId] ?? -1)) continue;
      ends[a.processInstanceId] = a.activityId;
      endedAt[a.processInstanceId] = t;
    }
    const definitions = await Promise.all(defs.filter((d) => usedDefs.includes(d.id)).map(async (d) => ({ id: d.id, version: p.versions[d.id] ?? null, nodes: await nodesOf(d.id) })));
    return {
      process,
      definitions,
      instances: [...instances.values()].map((i) => ({ id: i.id, businessKey: i.businessKey, definitionId: i.processDefinitionId, startTime: i.startTime, endTime: i.endTime, state: i.state })),
      open: open.map(toActivity),
      recent: recent.filter((a) => a.endTime).map(toActivity),
      ends,
      userTasks: userTasks.map((u) => ({ id: u.id, name: u.name, taskDefinitionKey: u.taskDefinitionKey, processInstanceId: u.processInstanceId, created: u.created })),
      incidents: incidents.map((i) => ({ id: i.id, processInstanceId: i.processInstanceId, activityId: i.activityId, incidentTimestamp: i.incidentTimestamp, incidentMessage: i.incidentMessage })),
    };
  };
}
