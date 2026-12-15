import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Incident, Task } from './engine';
import { needsYouFeed, type FeedProcess, type NeedsYouFeedDeps } from './needsYouFeed';

const task = (id: string, tenantId: string, key: string, over: Partial<Task> = {}): Task => ({
  id, name: 'Ship?', taskDefinitionKey: 'ask', processInstanceId: `pi-${id}`, executionId: `ex-${id}`, assignee: null,
  created: '2026-12-10T00:00:00.000+0000', due: null, followUp: null, priority: 50, description: null, formKey: null, suspended: false,
  processDefinitionId: `${key}:1:d`, tenantId, ...over,
} as Task);

const incident = (id: string, tenantId: string, key: string): Incident => ({
  id, incidentType: 'failedExternalTask', incidentTimestamp: '2026-12-10T00:00:00.000+0000', incidentMessage: 'termag:needs_person: which?',
  processInstanceId: `pi-${id}`, processDefinitionId: `${key}:1:d`, executionId: `ex-${id}`, activityId: 'step', configuration: `et-${id}`,
  tenantId, annotation: null,
} as Incident);

describe('the Needs-you feed', () => {
  let tasks: Task[];
  let routing: Array<{ id: string; value: string; tenantId: string; processInstanceId: string }>;
  let incidents: Incident[];
  let processes: FeedProcess[];
  let connected: Set<string>;
  let told: string[];
  let engineUp: boolean;
  let deps: NeedsYouFeedDeps;

  beforeEach(() => {
    tasks = [];
    routing = [];
    incidents = [];
    processes = [
      { id: 'proc1', engineKey: 'ap_1', tenantId: 'P1', spaceId: 'S1', suspended: false, creatorProblem: null },
      { id: 'proc2', engineKey: 'ap_2', tenantId: 'P2', spaceId: 'S2', suspended: false, creatorProblem: null },
    ];
    connected = new Set(['ed1', 'ed2', 'both']);
    told = [];
    engineUp = true;
    deps = {
      engine: () => ({
        async listTasks(q = {}) {
          if (!engineUp) throw new Error('operaton task.list: connect ECONNREFUSED');
          const found = tasks.filter((t) => !q.tenantIdIn || q.tenantIdIn.includes(t.tenantId!));
          const from = q.firstResult ?? 0;
          return found.slice(from, from + (q.maxResults ?? found.length));
        },
        async listVariableInstances(q = {}) {
          if (!engineUp) throw new Error('operaton variable.list: connect ECONNREFUSED');
          const found = routing.filter((v) => !q.tenantIdIn || q.tenantIdIn.includes(v.tenantId));
          const from = q.firstResult ?? 0;
          return found.slice(from, from + (q.maxResults ?? found.length)) as never;
        },
        async listIncidents(q = {}) {
          const found = incidents.filter((i) => (!q.tenantIdIn || q.tenantIdIn.includes(i.tenantId!))
            && (!q.processDefinitionKeyIn || q.processDefinitionKeyIn.includes(i.processDefinitionId.split(':')[0]!)));
          const from = q.firstResult ?? 0;
          return found.slice(from, from + (q.maxResults ?? found.length));
        },
      }),
      processes: async () => processes,
      peopleOf: async (ids) => new Map(ids.map((id) => [id, id === 'P1' ? ['ed1', 'both', 'away'] : ['ed2', 'both']])),
      connected: () => connected,
      notify: (userId) => told.push(userId),
      log: () => {},
    };
  });

  it('tells everyone connected on its first look (what closed before it can only be seen then), then the people of each project whose open items moved', async () => {
    tasks.push(task('t1', 'P1', 'ap_1'));
    const feed = needsYouFeed(deps);
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1', 'ed2']);
    told = [];
    await feed.look();
    expect(told).toEqual([]);
    // A question opens in P1: its editors and owners who are connected hear, once each; `away` isn't connected.
    tasks.push(task('t2', 'P1', 'ap_1'));
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
  });

  it('sees a deadline closing a question, an incident, a delegation, a new priority and a suspension', async () => {
    const t = task('t1', 'P2', 'ap_2');
    tasks.push(t);
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    const step = async (change: () => void) => { told = []; change(); await feed.look(); return told.sort(); };
    expect(await step(() => { tasks = []; })).toEqual(['both', 'ed2']);
    expect(await step(() => { incidents.push(incident('i1', 'P2', 'ap_2')); })).toEqual(['both', 'ed2']);
    expect(await step(() => { tasks.push({ ...t, assignee: 'ed2' }); })).toEqual(['both', 'ed2']);
    expect(await step(() => { tasks = [{ ...t, assignee: 'ed2', priority: 90 }]; })).toEqual(['both', 'ed2']);
    expect(await step(() => { processes[0]!.suspended = true; })).toEqual(['both', 'ed1']);
    expect(await step(() => {})).toEqual([]);
  });

  it("tells the owners when a suspended process's creator comes back, so Resume shows without a reload", async () => {
    processes[0] = { ...processes[0]!, suspended: true, creatorProblem: 'left_project' };
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    // creator_unavailable becomes suspended-with-Resume: still suspended, only the creator's state moved.
    processes[0] = { ...processes[0]!, creatorProblem: null };
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
    told = [];
    processes[0] = { ...processes[0]!, creatorProblem: 'flag_off' };
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
  });

  it("tells them on the next look when telling failed, rather than taking the change as delivered", async () => {
    let peopleDown = false;
    const feed = needsYouFeed({ ...deps, peopleOf: async (ids) => { if (peopleDown) throw new Error('database unavailable'); return deps.peopleOf(ids); } });
    await feed.look();
    told = [];
    tasks.push(task('t1', 'P1', 'ap_1'));
    peopleDown = true;
    await feed.look();
    expect(told).toEqual([]);
    peopleDown = false;
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
    told = [];
    await feed.look();
    expect(told).toEqual([]);
  });

  it("keeps a process's last known creator state while it can't be read, and tells no one for it", async () => {
    processes[0] = { ...processes[0]!, suspended: true, creatorProblem: 'flag_off' };
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    // The flag service can't answer: the state is unknown, not "creator fine" or "creator broken".
    processes[0] = { ...processes[0]!, creatorProblem: undefined };
    await feed.look();
    expect(told).toEqual([]);
    // A later answer that differs from the last known state is a change.
    processes[0] = { ...processes[0]!, creatorProblem: null };
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
  });

  it("treats a process whose creator state was never read as having no creator problem", async () => {
    processes[0] = { ...processes[0]!, creatorProblem: undefined };
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    processes[0] = { ...processes[0]!, creatorProblem: null };
    await feed.look();
    expect(told).toEqual([]);
  });

  it("sees a forward or an incident's delegation, which changes only the step's routing variable", async () => {
    tasks.push(task('t1', 'P1', 'ap_1'));
    routing.push({ id: 'v1', value: '{"forwards":[]}', tenantId: 'P1', processInstanceId: 'pi-t1' });
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    routing[0] = { id: 'v1', value: '{"forwards":[{"to":"ed1"}]}', tenantId: 'P1', processInstanceId: 'pi-t1' };
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
    told = [];
    await feed.look();
    expect(told).toEqual([]);
  });

  it("ignores a task or incident in a tenant its process isn't in, and one of a process termag doesn't have", async () => {
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    tasks.push(task('x1', 'P1', 'ap_2'), task('x2', 'P1', 'ap_other'));
    incidents.push(incident('x3', 'P2', 'ap_1'));
    await feed.look();
    expect(told).toEqual([]);
  });

  it("doesn't look while no one is connected, nor with no engine", async () => {
    const listTasks = vi.fn(async () => [] as Task[]);
    const feed = needsYouFeed({ ...deps, connected: () => new Set(), engine: () => ({ listTasks, listIncidents: async () => [] }) });
    await feed.look();
    expect(listTasks).not.toHaveBeenCalled();
    const none = needsYouFeed({ ...deps, engine: () => null });
    await none.look();
    expect(told).toEqual([]);
  });

  it('keeps the last good look while the engine is down, so the change shows once it is back', async () => {
    const feed = needsYouFeed(deps);
    await feed.look();
    told = [];
    engineUp = false;
    tasks.push(task('t1', 'P1', 'ap_1'));
    await feed.look();
    expect(told).toEqual([]);
    engineUp = true;
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
  });

  it('reads every page of a busy project', async () => {
    const feed = needsYouFeed(deps);
    for (let i = 0; i < 450; i++) tasks.push(task(`t${i}`, 'P1', 'ap_1'));
    await feed.look();
    told = [];
    tasks.pop();
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
  });

  it("tells a project's connected people at once when termag changed its items", async () => {
    const feed = needsYouFeed(deps);
    feed.changed('P2', 'S2');
    await vi.waitFor(() => expect(told.sort()).toEqual(['both', 'ed2']));
  });

  it("doesn't tell a member whose files-space read drops every process of the project, on a look or when termag changed it", async () => {
    const reads = vi.fn(async (userId: string, spaceId: string) => !(userId === 'both' && spaceId === 'S1'));
    const feed = needsYouFeed({ ...deps, reads });
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1', 'ed2']);
    told.length = 0;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told).toEqual(['ed1']));
    expect(reads).toHaveBeenCalledWith('both', 'S1');
    expect(reads).not.toHaveBeenCalledWith('away', 'S1');
  });

  it("still tells a member for another project when the read fails for one", async () => {
    const feed = needsYouFeed({ ...deps, reads: async (userId, spaceId) => !(userId === 'both' && spaceId === 'S1') });
    feed.changed('P2', 'S2');
    await vi.waitFor(() => expect(told.sort()).toEqual(['both', 'ed2']));
  });

  it("tells a member once when their last readable space goes, so the page they have open clears, and then no more", async () => {
    let can = true;
    const feed = needsYouFeed({ ...deps, reads: async (userId, spaceId) => !(userId === 'both' && spaceId === 'S1' && !can) });
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told.sort()).toEqual(['both', 'ed1']));
    told.length = 0;
    can = false;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told.sort()).toEqual(['both', 'ed1']));
    told.length = 0;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told).toEqual(['ed1']));
  });

  it("tells a member who read the list (not told by the feed before) when their last readable space goes", async () => {
    let can = true;
    const feed = needsYouFeed({ ...deps, reads: async (userId, spaceId) => !(userId === 'both' && spaceId === 'S1' && !can) });
    feed.saw('both', [{ projectId: 'P1', spaceId: 'S1' }]);
    can = false;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told.sort()).toEqual(['both', 'ed1']));
    told.length = 0;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told).toEqual(['ed1']));
  });

  it("settles each project's audience even when the person was already told for another project in the same look", async () => {
    let can = true;
    const feed = needsYouFeed({ ...deps, reads: async (userId, spaceId) => !(userId === 'both' && spaceId === 'S2' && !can) });
    await feed.look();
    told.length = 0;
    tasks.push(task('t1', 'P1', 'ap_1'), task('t2', 'P2', 'ap_2'));
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1', 'ed2']);
    told.length = 0;
    can = false;
    tasks.push(task('t3', 'P1', 'ap_1'), task('t4', 'P2', 'ap_2'));
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1', 'ed2']);
    told.length = 0;
    feed.changed('P2', 'S2');
    await vi.waitFor(() => expect(told).toEqual(['ed2']));
  });

  it("tells a member only for the spaces of a project they can read", async () => {
    // P1 has a second space S1b; `both` was taken off S1 and can read S1b only.
    processes.push({ id: 'proc3', engineKey: 'ap_3', tenantId: 'P1', spaceId: 'S1b', suspended: false, creatorProblem: null });
    const feed = needsYouFeed({ ...deps, reads: async (userId, spaceId) => !(userId === 'both' && spaceId === 'S1') });
    await feed.look();
    told.length = 0;
    tasks.push(task('t1', 'P1', 'ap_1'));
    await feed.look();
    expect(told.sort()).toEqual(['ed1']);
    told.length = 0;
    tasks.push(task('t2', 'P1', 'ap_3'));
    await feed.look();
    expect(told.sort()).toEqual(['both', 'ed1']);
    told.length = 0;
    feed.changed('P1', 'S1');
    await vi.waitFor(() => expect(told).toEqual(['ed1']));
  });

  it("clears a connected member's page on a look when a space they could read stops being readable, with no item moving, and learns spaces they gain", async () => {
    const readable = new Map<string, Set<string>>([['both', new Set(['S1', 'S2'])]]);
    const feed = needsYouFeed({
      ...deps,
      reads: async (userId, spaceId) => readable.get(userId)?.has(spaceId) ?? false,
      readable: async (userId) => [...(readable.get(userId) ?? [])].map((spaceId) => ({ projectId: spaceId === 'S1' ? 'P1' : 'P2', spaceId })),
    });
    await feed.look();
    told.length = 0;
    await feed.look();
    expect(told).toEqual([]);
    readable.get('both')!.delete('S2');
    await feed.look();
    expect(told).toEqual(['both']);
    told.length = 0;
    await feed.look();
    expect(told).toEqual([]);
    // A space gained later is known the next look, so losing it is cleared too.
    readable.get('both')!.add('S2');
    await feed.look();
    expect(told).toEqual([]);
    readable.get('both')!.delete('S2');
    await feed.look();
    expect(told).toEqual(['both']);
  });

  it("doesn't drop someone added to a space while their readable spaces were being read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let slow = false;
    const feed = needsYouFeed({
      ...deps,
      reads: async () => true,
      readable: async (userId) => { if (slow && userId === 'both') await gate; return []; },
    });
    await feed.look();
    told.length = 0;
    slow = true;
    const look = feed.look();
    await vi.waitFor(() => expect(slow).toBe(true));
    await new Promise((r) => setTimeout(r, 5));
    feed.saw('both', [{ projectId: 'P1', spaceId: 'S1' }]);
    release();
    await look;
    expect(told).toEqual([]);
  });

  it("clears a real access loss even while other people's lists are being served during the read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let slow = false;
    const feed = needsYouFeed({
      ...deps,
      reads: async () => true,
      readable: async (userId) => { if (slow && userId === 'both') { await gate; return []; } return userId === 'both' || userId === 'ed1' ? [{ projectId: 'P1', spaceId: 'S1' }] : []; },
    });
    feed.saw('both', [{ projectId: 'P1', spaceId: 'S1' }]);
    await feed.look();
    told.length = 0;
    slow = true;
    const look = feed.look();
    await new Promise((r) => setTimeout(r, 5));
    feed.saw('ed1', [{ projectId: 'P1', spaceId: 'S1' }]);
    feed.saw('both', [{ projectId: 'P1', spaceId: 'S1' }]);
    release();
    await look;
    expect(told).toEqual(['both']);
  });
});
