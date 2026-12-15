// The dashboard views (projection.ts): what each view says about one process,
// and how several add up. The frontend's contract test draws these views in
// the sample file (frontend/src/chat/genui/dashboardContract.test.ts), from
// the fixture this file writes (testdata/sample.views.json).
import { describe, expect, it } from 'vitest';
import { DASHBOARD_MAX_ROWS, projectViews, when } from './projection';
import { act, at, base, inst, mixed, NOW } from './testdata/fixtures';

describe('projectViews', () => {
  it('counts a needs_person as waiting on a person, with its question, and only real failures as incidents', async () => {
    const v = projectViews([await mixed()], { now: NOW });
    expect(v.kpis).toMatchObject({ running: 4, waiting: 1, incidents: 1, done: 1, runningCaption: '1 suspended', waitingCaption: '1 question', incidentsTone: 'danger' });
    expect(v.attention.rows.map((r) => [r.kind, r.step, r.detail])).toEqual([
      ['needs a person', 'Log it', 'Which repo should this go to?'],
      ['incident', 'Check: done?', 'GitHub answered 502'],
    ]);
  });

  it('lists a lane per step, in definition order, then Done: each with its instances, a short time and a stable id', async () => {
    const v = projectViews([await mixed()], { now: NOW });
    expect(v.board.lanes.map((l) => [l.id, l.title, l.summary])).toEqual([
      ['p1.log', 'Log it', '1 instance'],
      ['p1.wait', 'Waiting (timer)', '2 instances'],
      ['p1.check', 'Check: done?', '1 instance'],
      ['done', 'Done', '1 instance'],
    ]);
    expect(v.board.lanes[0].rows).toEqual([{ id: '11111111-aaaa', instance: 'report-1 · 11111111', since: 'Dec 8, 14:31' }]);
    expect(when(at(29))).toBe('Dec 8, 14:31 UTC');
    // The same lanes and row ids when only the data moves.
    const moved = await mixed();
    moved.open = moved.open.map((a) => (a.id === 'a2' ? { ...a, id: 'a5', activityId: 'check', activityType: 'serviceTask' } : a));
    const w = projectViews([moved], { now: NOW });
    expect(w.board.lanes.map((l) => l.id)).toEqual(v.board.lanes.map((l) => l.id));
    expect(w.board.lanes[2].rows.map((r) => r.id)).toEqual(['44444444-dddd', '22222222-bbbb']);
  });

  it('puts an instance in a lane once, however many of its tokens stand at the step (Bugbot)', async () => {
    const s = { ...(await base()), instances: [inst('11111111-aaaa', 30)], open: [0, 1, 2].map((n) => act(`mi-${n}`, '11111111-aaaa', 'log', 'serviceTask', 29 - n, null)) };
    const lane = projectViews([s], { now: NOW }).board.lanes[0];
    expect(lane.summary).toBe('1 instance');
    expect(lane.rows).toEqual([{ id: '11111111-aaaa', instance: '11111111', since: 'Dec 8, 14:31' }]);
  });

  it('shows timers fired, outcomes taken and steps done on the timeline, newest first', async () => {
    const b = await mixed();
    const v = projectViews([{ ...b, recent: [...b.recent, act('g1', '55555555-eeee', 'gw', 'exclusiveGateway', 57, 57)] }], { now: NOW });
    expect(v.timeline.events.map((e) => e.title)).toEqual([
      'Log it: done',
      'Asked a person at Log it: Which repo should this go to?',
      'Incident at Check: done?: GitHub answered 502',
      'Ended: Done',
      'Check: done?: done',
      'Took the path to Check: done?',
      'Timer fired: Waiting (timer)',
      'Log it: done',
      'Started',
    ]);
    expect(v.timeline.count).toBe(9);
  });

  it('holds each table to the row cap, saying how many there are', async () => {
    const b = await base();
    const many = Array.from({ length: 70 }, (_, n) => inst(`${String(n).padStart(8, '0')}-x`, 100 - n));
    const src = { ...b, instances: many, open: many.map((i, n) => act(`o${n}`, i.id, 'wait', 'intermediateTimer', 100 - n, null)) };
    const v = projectViews([src], { now: NOW });
    const wait = v.board.lanes.find((l) => l.id === 'p1.wait')!;
    expect(wait.rows).toHaveLength(DASHBOARD_MAX_ROWS);
    expect(wait.summary).toBe('70 instances, the 50 waiting longest shown');
    expect(v.instances.rows).toHaveLength(DASHBOARD_MAX_ROWS);
    expect(v.instances.summary).toBe('70 instances, the 50 newest shown');
    expect(projectViews([src], { now: NOW, rowCap: 10 }).instances.rows).toHaveLength(10);
  });

  it('adds several processes up: KPIs summed, lanes per process named after it, lists merged', async () => {
    const one = await mixed('p1', 'demo');
    const two = await mixed('p2', 'other');
    two.instances = two.instances.map((i) => ({ ...i, id: `9${i.id.slice(1)}` }));
    two.open = two.open.map((a) => ({ ...a, id: `x${a.id}`, processInstanceId: `9${a.processInstanceId.slice(1)}` }));
    two.recent = [];
    two.ends = Object.fromEntries(Object.entries(two.ends).map(([pid, end]) => [`9${pid.slice(1)}`, end]));
    two.incidents = [];
    const v = projectViews([one, two], { now: NOW });
    expect(v.kpis).toMatchObject({ running: 8, waiting: 1, incidents: 1, done: 2 });
    expect(v.board.lanes.map((l) => l.title)).toEqual([
      'procs:demo · Log it', 'procs:demo · Waiting (timer)', 'procs:demo · Check: done?',
      'procs:other · Log it', 'procs:other · Waiting (timer)', 'procs:other · Check: done?',
      'Done',
    ]);
    expect(v.board.lanes.at(-1)!.summary).toBe('2 instances');
    expect(new Set(v.instances.rows.map((r) => r.process))).toEqual(new Set(['procs:demo', 'procs:other']));
    expect(v.attention.rows.every((r) => r.process === 'procs:demo')).toBe(true);
    expect(v.timeline.events[0].detail).toMatch(/^procs:demo · /);
  });

  it("counts as done only an instance that ended at a done state, not one that ended elsewhere (Devin)", async () => {
    const s = await mixed();
    s.instances.push(inst('66666666-ffff', 70, { endTime: at(45), state: 'COMPLETED' }));
    s.ends['66666666-ffff'] = 'end_not_done';
    s.instances.push(inst('77777777-0000', 80, { endTime: at(44), state: 'COMPLETED' })); // its end step wasn't read
    const v = projectViews([s], { now: NOW });
    expect(v.kpis.done).toBe(1);
    expect(v.board.lanes.at(-1)!.rows.map((r) => r.id)).toEqual(['55555555-eeee']);
    expect(v.instances.rows.filter((r) => r.status !== 'running' && r.status !== 'waiting' && r.status !== 'failed' && r.status !== 'suspended').map((r) => [r.id, r.status, r.step])).toEqual([
      ['77777777-0000', 'ended', ''],
      ['66666666-ffff', 'ended', 'Not done'],
      ['55555555-eeee', 'done', 'Done'],
    ]);
  });

  it('counts as done one that ended at a terminate done state, whether the engine reports it completed or internally terminated (Bugbot)', async () => {
    const s = await mixed();
    s.instances.push(inst('66666666-ffff', 70, { endTime: at(45), state: 'INTERNALLY_TERMINATED' }));
    s.ends['66666666-ffff'] = 'end_done';
    s.instances.push(inst('77777777-0000', 80, { endTime: at(44), state: 'EXTERNALLY_TERMINATED' })); // cancelled, at no end
    const v = projectViews([s], { now: NOW });
    expect(v.kpis.done).toBe(2);
    expect(v.board.lanes.at(-1)!.rows.map((r) => r.id).sort()).toEqual(['55555555-eeee', '66666666-ffff']);
    expect(v.instances.rows.find((r) => r.id === '66666666-ffff')).toMatchObject({ status: 'done', step: 'Done' });
    expect(v.instances.rows.find((r) => r.id === '77777777-0000')!.status).not.toBe('done');
  });

  it('keeps every timeline title within the 200 characters the Timeline draws, whatever the step is called (Devin)', async () => {
    const s = await mixed();
    const long = 'L'.repeat(200);
    s.definitions[0].nodes = s.definitions[0].nodes.map((n) => ({ ...n, label: n.id === 'log' || n.id === 'wait' || n.id === 'end_done' ? long : n.label }));
    s.recent.push({ ...s.recent[1], id: 'r7', canceled: true, endTime: at(58) });
    const titles = projectViews([s], { now: NOW }).timeline.events.map((e) => e.title);
    expect(titles.some((t) => t.startsWith('LLLL'))).toBe(true);
    for (const t of titles) expect(t.length).toBeLessThanOrEqual(200);
  });

  it("places an instance on an older version by that version's steps, though a newer one reuses the id for something else (Devin)", async () => {
    const s = await base();
    const v1 = s.definitions[0];
    // v2 makes `wait` a gateway: no instance stands at it there.
    s.definitions = [{ id: 'ap_p1:2:bbbb', version: 2, nodes: v1.nodes.map((n) => (n.id === 'wait' ? { ...n, label: 'wait?', type: 'exclusiveGateway', column: false } : n)) }, v1];
    s.instances = [inst('11111111-aaaa', 30)];
    s.open = [act('a1', '11111111-aaaa', 'wait', 'intermediateTimer', 29, null)];
    const v = projectViews([s], { now: NOW });
    expect(v.board.lanes.flatMap((l) => l.rows.map((r) => [l.title, r.id]))).toEqual([['Waiting (timer)', '11111111-aaaa']]);
    expect(v.instances.rows[0].step).toBe('Waiting (timer)');
  });

  it('with no process, says nothing is there', () => {
    const v = projectViews([], { now: NOW });
    expect(v.kpis).toMatchObject({ running: 0, waiting: 0, incidents: 0, done: 0, waitingCaption: 'nothing to answer' });
    expect(v.board.lanes).toEqual([{ id: 'done', title: 'Done', rows: [], summary: '0 instances' }]);
  });

  it('writes the fixture the frontend draws in the sample file (snapshot)', async () => {
    const v = projectViews([await mixed()], { now: NOW });
    await expect(`${JSON.stringify(v, null, 2)}\n`).toMatchFileSnapshot('testdata/sample.views.json');
  });
});
