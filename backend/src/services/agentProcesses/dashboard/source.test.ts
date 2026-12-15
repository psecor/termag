// One process's engine read for its dashboard views (source.ts), over a fake
// engine that sorts and pages as Operaton does: what it asks for, and that the
// rows it keeps are the ones the views need.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { HistoricActivityInstance, HistoricProcessInstance, Incident, ProcessDefinition, Task } from '../engine/types';
import { incidentMessage } from '../incidents';
import { projectViews } from './projection';
import { createSourceReader, type SourceEngine } from './source';
import type { SourceProcess } from './data';

const DEMO = readFileSync(join(__dirname, 'testdata/demo.bpmn'), 'utf8');
const DEF = 'ap_p1:1:aaaa';
const P: SourceProcess = { id: 'p1', slug: 'demo', label: 'procs:demo', engineKey: 'ap_p1', tenantId: 'up1', deployed: true, versions: { [DEF]: 2 } };

function page<T extends { id: string }>(rows: T[], key: (r: T) => string, order: 'asc' | 'desc' | undefined, q: { firstResult?: number; maxResults?: number }): T[] {
  const sorted = [...rows].sort((a, b) => key(a).localeCompare(key(b)) || a.id.localeCompare(b.id));
  if (order === 'desc') sorted.reverse();
  const from = q.firstResult ?? 0;
  return sorted.slice(from, q.maxResults === undefined ? undefined : from + q.maxResults);
}

class FakeEngine {
  definitions: ProcessDefinition[] = [{ id: DEF, key: 'ap_p1', name: null, version: 1, versionTag: null, deploymentId: 'd1', resource: 'process.bpmn', suspended: false, tenantId: 'up1', historyTimeToLive: 180 }];
  instances: HistoricProcessInstance[] = [];
  activities: HistoricActivityInstance[] = [];
  tasks: Task[] = [];
  incidents: Incident[] = [];
  xmlReads = 0;

  api(): SourceEngine {
    return {
      listProcessDefinitions: async () => this.definitions,
      getProcessDefinitionXml: async () => { this.xmlReads++; return DEMO; },
      listHistoricProcessInstances: async (q) => page(
        this.instances.filter((i) => (q.unfinished ? !i.endTime : !!i.endTime && (!q.finishedAfter || new Date(i.endTime) >= q.finishedAfter))),
        (i) => (q.byEndTime ? i.endTime ?? '' : i.startTime), q.order, q),
      listHistoricActivityInstances: async (q) => page(
        this.activities.filter((a) => a.processDefinitionId === q.processDefinitionId && (!q.activityType || a.activityType === q.activityType) && (!q.startedAfter || new Date(a.startTime) >= q.startedAfter)
          && (q.unfinished ? !a.endTime : !!a.endTime && (!q.finishedAfter || new Date(a.endTime) >= q.finishedAfter))),
        (a) => (q.byEndTime ? a.endTime ?? '' : a.startTime), q.order, q),
      listTasks: async (q) => page(this.tasks, (t) => t.created, q.sortOrder, q),
      listIncidents: async (q) => page(this.incidents, (i) => i.incidentTimestamp, q.sortOrder, q),
    } as SourceEngine;
  }

  start(id: string, at: Date, def = DEF) {
    this.instances.push({ id, businessKey: null, processDefinitionId: def, processDefinitionKey: 'ap_p1', processDefinitionVersion: 1, startTime: at.toISOString(), endTime: null, durationInMillis: null, startActivityId: 'start', deleteReason: null, tenantId: 'up1', state: 'ACTIVE' });
    this.activities.push({
      id: `${id}-log`, parentActivityInstanceId: null, activityId: 'log', activityName: null, activityType: 'serviceTask', processInstanceId: id, processDefinitionId: def,
      executionId: 'e', taskId: null, assignee: null, startTime: at.toISOString(), endTime: null, durationInMillis: null, canceled: false, completeScope: false, tenantId: 'up1',
    });
  }

  step(id: string, end: Date, def = DEF): HistoricActivityInstance {
    const e = end.toISOString();
    const a = { ...this.activities[0], id, activityId: 'log', processDefinitionId: def, startTime: e, endTime: e };
    this.activities.push(a);
    return a;
  }
}

const NOW = new Date('2026-12-08T15:00:00.000Z');
const ago = (s: number) => new Date(NOW.getTime() - s * 1_000);
let engine: FakeEngine;

beforeEach(() => { engine = new FakeEngine(); });

const read = () => createSourceReader({ engine: engine.api() })(P, NOW);

describe('readSource', () => {
  it('reads running instances newest first, every page, so the newest never fall off', async () => {
    for (let n = 0; n < 600; n++) engine.start(`i${String(n).padStart(4, '0')}`, ago(600 - n));
    const s = await read();
    expect(s.instances).toHaveLength(600);
    expect(projectViews([s], { now: NOW }).instances.rows[0].id).toBe('i0599');
  });

  it('puts every listed running instance on the board, however many open steps there are', async () => {
    for (let n = 0; n < 2_100; n++) engine.start(`i${String(n).padStart(4, '0')}`, ago(2_100 - n));
    const v = projectViews([await read()], { now: NOW });
    expect(v.kpis.running).toBe(2_000);
    expect(v.board.lanes[0].summary).toBe('2000 instances, the 50 waiting longest shown');
  });

  it('puts the newest running instances on the board when there are more open steps than it reads (Bugbot)', async () => {
    // 12,000 running, more open steps than OPEN_MAX_PAGES pages: the listed ones are the newest 2,000.
    for (let n = 0; n < 12_000; n++) engine.start(`i${String(n).padStart(5, '0')}`, ago(12_000 - n));
    const v = projectViews([await read()], { now: NOW });
    expect(v.board.lanes[0].summary).toBe('2000 instances, the 50 waiting longest shown');
    expect(v.instances.rows.every((r) => r.step !== '')).toBe(true);
  });

  it('counts the instances that ended most recently as done, whenever they started', async () => {
    for (let n = 0; n < 2_001; n++) {
      engine.start(`i${String(n).padStart(4, '0')}`, ago(3_000 - n));
      const i = engine.instances.at(-1)!;
      i.endTime = new Date(NOW.getTime() - (2_001 - n) * 100).toISOString();
      i.state = 'COMPLETED';
    }
    engine.instances[0].endTime = new Date(NOW.getTime() - 10).toISOString();
    for (const a of engine.activities) a.endTime = a.startTime;
    // Each reached the done state, which is what counts it as done.
    for (const i of engine.instances) engine.activities.push({ ...engine.activities[0], id: `${i.id}-end`, activityId: 'end_done', activityType: 'noneEndEvent', processInstanceId: i.id, startTime: i.endTime!, endTime: i.endTime });
    const v = projectViews([await read()], { now: NOW });
    expect(v.board.lanes.at(-1)!.rows[0].id).toBe('i0000');
  });

  it("reads every listed instance's end, however many ends newer runs and branches reached (Bugbot)", async () => {
    engine.start('old', ago(5_000));
    const old = engine.instances.at(-1)!;
    old.endTime = ago(4_000).toISOString(); old.state = 'COMPLETED';
    engine.activities.at(-1)!.endTime = ago(4_500).toISOString();
    engine.activities.push({ ...engine.activities[0], id: 'old-end', activityId: 'end_done', activityType: 'noneEndEvent', processInstanceId: 'old', startTime: old.endTime, endTime: old.endTime });
    // 2,500 newer ends of running instances' parallel branches: past one list read's 2,000.
    for (let n = 0; n < 2_500; n++) engine.activities.push({ ...engine.activities[0], id: `b${n}`, activityId: 'end_branch', activityType: 'noneEndEvent', processInstanceId: `run${n % 5}`, startTime: ago(3_000 - n).toISOString(), endTime: ago(3_000 - n).toISOString() });
    // Ends from before the oldest listed instance ended aren't needed, and aren't read.
    for (let n = 0; n < 5; n++) engine.activities.push({ ...engine.activities[0], id: `x${n}`, activityId: 'end_done', activityType: 'noneEndEvent', processInstanceId: `gone${n}`, startTime: ago(6_000).toISOString(), endTime: ago(6_000).toISOString() });
    const s = await read();
    expect(s.ends).toEqual({ old: 'end_done' });
    expect(projectViews([s], { now: NOW }).kpis.done).toBe(1);
  });

  it('reads the end each instance reached, so one that ended at Not done is not done (Devin)', async () => {
    for (const [id, end] of [['i1', 'end_done'], ['i2', 'end_not_done']] as const) {
      engine.start(id, ago(100));
      const i = engine.instances.at(-1)!;
      i.endTime = ago(50).toISOString(); i.state = 'COMPLETED';
      engine.activities.at(-1)!.endTime = ago(90).toISOString();
      engine.activities.push({ ...engine.activities[0], id: `${id}-end`, activityId: end, activityType: 'noneEndEvent', processInstanceId: id, startTime: i.endTime, endTime: i.endTime });
    }
    const s = await read();
    expect(s.ends).toEqual({ i1: 'end_done', i2: 'end_not_done' });
    const v = projectViews([s], { now: NOW });
    expect(v.kpis.done).toBe(1);
    expect(v.instances.rows.map((r) => [r.id, r.status, r.step])).toEqual([['i1', 'done', 'Done'], ['i2', 'ended', 'Not done']]);
  });

  it('takes the end a run finished at when parallel branches reached several, of either kind (Devin)', async () => {
    const ends = { i1: [['end_skipped', 'noneEndEvent', 60], ['end_done', 'noneEndEvent', 50]], i2: [['end_done', 'noneEndEvent', 60], ['end_stopped', 'terminateEndEvent', 50]] } as const;
    for (const [id, reached] of Object.entries(ends)) {
      engine.start(id, ago(100));
      const i = engine.instances.at(-1)!;
      i.endTime = ago(50).toISOString(); i.state = 'COMPLETED';
      engine.activities.at(-1)!.endTime = ago(90).toISOString();
      for (const [end, activityType, at] of reached) engine.activities.push({ ...engine.activities[0], id: `${id}-${end}`, activityId: end, activityType, processInstanceId: id, startTime: ago(at).toISOString(), endTime: ago(at).toISOString() });
    }
    const s = await read();
    expect(s.ends).toEqual({ i1: 'end_done', i2: 'end_stopped' });
    expect(projectViews([s], { now: NOW }).kpis.done).toBe(1);
  });

  it('shows the newest steps on the timeline, however many ended this week, on every version', async () => {
    const DEF2 = 'ap_p1:2:bbbb';
    engine.definitions.push({ ...engine.definitions[0], id: DEF2, version: 2 });
    engine.start('old1', NOW);
    engine.start('new1', NOW, DEF2);
    for (let n = 0; n < 3_000; n++) engine.step(`s${n}`, ago(3_600 - n));
    engine.step('b0', NOW, DEF2);
    const v = projectViews([await read()], { now: NOW });
    expect(v.timeline.events.map((e) => e.id).slice(0, 3)).toEqual(['b0', 's2999', 's2998']);
  });

  it('counts every open question and failure, not the first 100', async () => {
    for (let n = 0; n < 150; n++) {
      const id = `i${String(n).padStart(4, '0')}`;
      engine.start(id, ago(150 - n));
      engine.incidents.push({
        id: `inc${n}`, incidentType: 'failedExternalTask', incidentTimestamp: ago(150 - n).toISOString(),
        incidentMessage: n % 2 ? incidentMessage('needs_person', `Question ${n}?`) : incidentMessage('failure', `Failure ${n}`),
        processInstanceId: id, processDefinitionId: DEF, executionId: 'e', activityId: 'log', configuration: null, tenantId: 'up1', annotation: null,
      });
    }
    for (let n = 0; n < 120; n++) {
      engine.tasks.push({
        id: `t${n}`, name: `Task ${n}`, taskDefinitionKey: 'review', processInstanceId: `i${String(n).padStart(4, '0')}`, processDefinitionId: DEF, executionId: 'e',
        assignee: null, created: ago(120 - n).toISOString(), due: null, followUp: null, priority: 50, description: null, formKey: null, tenantId: 'up1', suspended: false,
      });
    }
    const v = projectViews([await read()], { now: NOW });
    expect(v.kpis.incidents).toBe(75);
    expect(v.kpis.waitingCaption).toBe('75 questions, 120 tasks');
  });

  it("names each instance's version as termag numbers it, not as the engine does (demo)", async () => {
    const DEF2 = 'ap_p1:2:bbbb';
    engine.definitions.push({ ...engine.definitions[0], id: DEF2, version: 2 });
    engine.start('i1', ago(20));
    engine.start('i2', ago(10), DEF2);
    const rows = projectViews([await read()], { now: NOW }).instances.rows;
    // termag's version 2 is the engine's 1 (its version 1 failed the checker); the engine's 2 was never deployed through termag.
    expect(rows.map((r) => [r.id, r.version])).toEqual([['i2', ''], ['i1', 'v2']]);
  });

  it('reads each version\'s BPMN once, however often it is asked', async () => {
    engine.start('i1', NOW);
    const r = createSourceReader({ engine: engine.api() });
    await r(P, NOW);
    await r(P, NOW);
    expect(engine.xmlReads).toBe(1);
  });

  it('with nothing deployed in the engine, has no definitions and nothing else', async () => {
    engine.definitions = [];
    const s = await read();
    expect(s).toMatchObject({ definitions: [], instances: [], open: [], recent: [] });
  });
});
