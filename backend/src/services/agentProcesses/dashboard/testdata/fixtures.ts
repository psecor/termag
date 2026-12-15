// Fixtures for the dashboard tests: one process with instances at each step, a question, a failure and one done.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { incidentMessage } from '../../incidents';
import { flowNodesOf } from '../definition';
import type { DashboardActivity, DashboardInstance, ProcessSource } from '../projection';

const DEMO = readFileSync(join(__dirname, 'demo.bpmn'), 'utf8');
export const NOW = new Date('2026-12-08T15:00:00.000Z');
export const at = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
export const DEF = 'ap_p1:1:aaaa';

export const inst = (id: string, startMin: number, over: Partial<DashboardInstance> = {}): DashboardInstance => ({
  id, businessKey: null, definitionId: DEF, startTime: at(startMin), endTime: null, state: 'ACTIVE', ...over,
});
export const act = (id: string, pid: string, activityId: string, activityType: string, startMin: number, endMin: number | null, over: Partial<DashboardActivity> = {}): DashboardActivity => ({
  id, activityId, activityName: null, activityType, processInstanceId: pid, startTime: at(startMin), endTime: endMin === null ? null : at(endMin), canceled: false, ...over,
});

export async function base(id = 'p1', slug = 'demo'): Promise<ProcessSource> {
  return {
    process: { id, slug, label: `procs:${slug}` },
    definitions: [{ id: DEF, version: 1, nodes: await flowNodesOf(DEMO) }],
    instances: [], open: [], recent: [], ends: {}, userTasks: [], incidents: [],
  };
}

/** Five instances: at the log step (with a question), waiting on the timer (two), at the check (failed), and one done. */
export async function mixed(id = 'p1', slug = 'demo'): Promise<ProcessSource> {
  const b = await base(id, slug);
  return {
    ...b,
    instances: [
      inst('11111111-aaaa', 30, { businessKey: 'report-1' }),
      inst('22222222-bbbb', 20),
      inst('33333333-cccc', 10, { state: 'SUSPENDED' }),
      inst('44444444-dddd', 40),
      inst('55555555-eeee', 60, { endTime: at(50), state: 'COMPLETED' }),
    ],
    open: [
      act('a1', '11111111-aaaa', 'log', 'serviceTask', 29, null),
      act('a2', '22222222-bbbb', 'wait', 'intermediateTimer', 18, null),
      act('a3', '33333333-cccc', 'wait', 'intermediateTimer', 9, null),
      act('a4', '44444444-dddd', 'check', 'serviceTask', 35, null),
    ],
    recent: [
      act('r1', '55555555-eeee', 'start', 'startEvent', 60, 60),
      act('r2', '55555555-eeee', 'log', 'serviceTask', 60, 59),
      act('r3', '55555555-eeee', 'wait', 'intermediateTimer', 59, 57),
      act('r4', '55555555-eeee', 'check', 'serviceTask', 57, 50),
      act('r5', '55555555-eeee', 'end_done', 'noneEndEvent', 50, 50),
      act('r6', '22222222-bbbb', 'log', 'serviceTask', 20, 18),
    ],
    ends: { '55555555-eeee': 'end_done' },
    incidents: [
      { id: 'i1', processInstanceId: '11111111-aaaa', activityId: 'log', incidentTimestamp: at(25), incidentMessage: incidentMessage('needs_person', 'Which repo should this go to?') },
      { id: 'i2', processInstanceId: '44444444-dddd', activityId: 'check', incidentTimestamp: at(32), incidentMessage: incidentMessage('failure', 'GitHub answered 502') },
    ],
  };
}

