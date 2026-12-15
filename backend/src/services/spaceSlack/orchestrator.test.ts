import { describe, expect, it } from 'vitest';
import { ensureOrchestratorProject, orchestratorCreateInput, orchestratorProjectName, orchestratorProjectNames, type OrchestratorDeps, type OrchestratorProject } from './orchestrator';
import type { SpaceEventInput } from '../spaces/spaceStore';

const RUNNER = 'u-runner';
const SPACE = { id: 'sp1', name: 'payments' };
const ref = (over: Partial<{ projectId: string | null; instanceId: string | null }> = {}) => ({
  id: 'ss1', spaceId: SPACE.id, runnerUserId: RUNNER, projectId: null, instanceId: 'box1', ...over,
});

function fake(opts: { links?: Record<string, string>; projects?: OrchestratorProject[]; role?: 'viewer' | 'editor' | 'owner' | null; granted?: string[]; createStatus?: number; boxOwner?: string; boxStatus?: string; setupEnabled?: boolean } = {}) {
  const projects = new Map((opts.projects ?? []).map(p => [p.id, { ...p }]));
  const granted = new Set(opts.granted ?? []);
  const events: SpaceEventInput[] = [];
  const creates: unknown[] = [];
  let linked: string | null = null;
  const deps: OrchestratorDeps = {
    async project(id) { return projects.get(id) ?? null; },
    async projectByName(userId, instanceId, name) { return [...projects.values()].find(p => p.userId === userId && p.instanceId === instanceId && p.name === name) ?? null; },
    async box(id) { return id === 'box1' ? { id, userId: opts.boxOwner ?? RUNNER, status: opts.boxStatus ?? 'ready', name: 'box-one', setupEnabled: opts.setupEnabled ?? true } : null; },
    async createProject(userId, input) {
      creates.push({ userId, ...orchestratorCreateInput(input) });
      if (opts.createStatus && opts.createStatus !== 201) return { status: opts.createStatus, body: { error: 'nope' } };
      const archived = [...projects.values()].find(p => p.name === input.name && p.archived);
      if (archived) { archived.archived = false; return { status: 200, body: { id: archived.id } }; }
      const p = { id: `p${projects.size + 1}`, name: input.name, userId, instanceId: input.instanceId, kind: 'space-orchestrator', archived: false };
      projects.set(p.id, p);
      return { status: 201, body: { id: p.id } };
    },
    async runnerAccess() {
      const role = opts.role === undefined ? 'owner' : opts.role;
      return role ? { role, memberRole: role, readOnly: false } : null;
    },
    async grantedBoxIds() { return new Set(granted); },
    async addGrant(_s, instanceId) { granted.add(instanceId); },
    async recordEvent(e) { events.push(e); },
    async fixMainChatSpace() {},
    async linkedSpaceOf(projectId) { return opts.links?.[projectId] ?? null; },
    async linkProject(_id, projectId) { if (linked && linked !== projectId) return false; linked = projectId; return true; },
  };
  return { deps, projects, granted, events, creates, linked: () => linked };
}

describe('ensureOrchestratorProject', () => {
  it('makes space-<name> as the runner: chat runner, trusted, orchestrator prompt, the space-orchestrator kind, the chat fixed to the space', async () => {
    const f = fake();
    const r = await ensureOrchestratorProject(ref(), SPACE, f.deps);
    expect(r).toMatchObject({ ok: true, created: true, granted: true, project: { name: 'space-payments', kind: 'space-orchestrator' } });
    expect(f.creates).toEqual([{
      userId: RUNNER, name: 'space-payments', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude-chat' },
      // Never trusted: every turn's mode comes from the driver (security review 4498861414).
      chatTrusted: false, chatOrchestrator: false, kind: 'space-orchestrator', chatSpace: 'payments',
    }]);
    expect([...f.granted]).toEqual(['box1']);
    expect(f.events).toEqual([{ spaceId: 'sp1', actorUserId: RUNNER, action: 'box.add', path: 'box-one', surface: 'slack' }]);
    expect(f.linked()).toBe('p1');
  });

  it('does not skip the usual repository and initial commit: it goes through createProjectFor (gotcha project-initial-commit)', () => {
    // No initRepo: false, no repoUrl: createProjectFor seeds and commits as for any new project.
    expect(orchestratorCreateInput({ name: 'space-x', instanceId: 'b', chatSpace: 'x' })).not.toHaveProperty('initRepo');
    expect(orchestratorCreateInput({ name: 'space-x', instanceId: 'b', chatSpace: 'x' })).not.toHaveProperty('repoUrl');
  });

  it('is idempotent: a second call adopts the project and grants nothing twice', async () => {
    const f = fake();
    const first = await ensureOrchestratorProject(ref(), SPACE, f.deps);
    const again = await ensureOrchestratorProject(ref({ projectId: first.ok ? first.project.id : null }), SPACE, f.deps);
    expect(again).toMatchObject({ ok: true, created: false, granted: false });
    expect(f.creates).toHaveLength(1);
    expect(f.events).toHaveLength(1);
  });

  it('adopts a project another enable made meanwhile (409 from the unique name)', async () => {
    const f = fake({ projects: [{ id: 'pX', name: 'space-payments', userId: RUNNER, instanceId: 'box1', kind: 'space-orchestrator', archived: false }] });
    const r = await ensureOrchestratorProject(ref(), SPACE, f.deps);
    expect(r).toMatchObject({ ok: true, created: false, project: { id: 'pX' } });
    expect(f.creates).toHaveLength(0);
  });

  it('un-archives its own archived project rather than making a second', async () => {
    const f = fake({ projects: [{ id: 'pA', name: 'space-payments', userId: RUNNER, instanceId: 'box1', kind: 'space-orchestrator', archived: true }] });
    const r = await ensureOrchestratorProject(ref({ projectId: 'pA' }), SPACE, f.deps);
    expect(r).toMatchObject({ ok: true, created: false, project: { id: 'pA', archived: false } });
  });

  it('refuses a same-named project of another kind', async () => {
    const f = fake({ projects: [{ id: 'pN', name: 'space-payments', userId: RUNNER, instanceId: 'box1', kind: 'normal', archived: false }] });
    expect(await ensureOrchestratorProject(ref(), SPACE, f.deps)).toMatchObject({ ok: false, code: 'name_taken' });
  });

  it('needs a box, the runner\'s, and live', async () => {
    expect(await ensureOrchestratorProject(ref({ instanceId: null }), SPACE, fake().deps)).toMatchObject({ ok: false, code: 'no_box' });
    expect(await ensureOrchestratorProject(ref({ instanceId: 'nope' }), SPACE, fake().deps)).toMatchObject({ ok: false, code: 'box_gone' });
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ boxStatus: 'terminated' }).deps)).toMatchObject({ ok: false, code: 'box_gone' });
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ boxOwner: 'u-other' }).deps)).toMatchObject({ ok: false, code: 'box_not_runners' });
  });

  it('needs the runner to be able to add a box now (editor or above)', async () => {
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ role: 'viewer' }).deps)).toMatchObject({ ok: false, code: 'not_editor' });
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ role: null }).deps)).toMatchObject({ ok: false, code: 'not_editor' });
  });

  it('a 409 with no project of that name is the box\'s own refusal, said as it is, not a name race (review 4497440290)', async () => {
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ createStatus: 409 }).deps)).toMatchObject({ ok: false, code: 'create_failed', error: expect.stringContaining('nope') });
  });

  it('refuses a box with termag setup off, before anything is made (review 4498955218)', async () => {
    const f = fake({ setupEnabled: false });
    expect(await ensureOrchestratorProject(ref(), SPACE, f.deps)).toMatchObject({ ok: false, code: 'box_setup_off' });
    expect(f.creates).toEqual([]);
  });

  it('says why a create failed', async () => {
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ createStatus: 400 }).deps)).toMatchObject({ ok: false, code: 'create_failed', error: expect.stringContaining('nope') });
  });

  it('names the project space-<name>', () => {
    expect(orchestratorProjectName('team-notes')).toBe('space-team-notes');
  });
});

describe("another space's orchestrator under this space's name (review 4590624852)", () => {
  const other = (over: Partial<OrchestratorProject> = {}): OrchestratorProject => ({ id: 'p-old', name: 'space-payments', userId: RUNNER, instanceId: 'box1', kind: 'space-orchestrator', archived: false, ...over });
  const second = orchestratorProjectNames(SPACE)[1];

  it("a space renamed away keeps its project; a new space of that name gets its own, under the second name", async () => {
    const f = fake({ projects: [other()], links: { 'p-old': 'sp-renamed' } });
    const r = await ensureOrchestratorProject(ref(), SPACE, f.deps);
    expect(r).toMatchObject({ ok: true, created: true, project: { name: second } });
    expect(f.linked()).not.toBe('p-old');
    expect(second).toMatch(/^space-payments-[a-z0-9]{1,8}$/);
  });

  it('nor brings back an archived one another space still links', async () => {
    const f = fake({ projects: [other({ archived: true })], links: { 'p-old': 'sp-renamed' } });
    const r = await ensureOrchestratorProject(ref(), SPACE, f.deps);
    expect(r).toMatchObject({ ok: true, project: { name: second } });
    expect(f.projects.get('p-old')!.archived).toBe(true);
  });

  it('refuses a project createProjectFor brought back that another space links (review 4606289562)', async () => {
    const f = fake({ links: { 'p-new': 'sp-other' } });
    const made = f.deps.createProject;
    f.deps.createProject = async (u, input) => {
      const res = await made(u, input);
      const id = (res.body as { id: string }).id;
      // As if the create had un-archived another space's orchestrator: give it the linked id.
      const p = f.projects.get(id)!;
      f.projects.delete(id);
      f.projects.set('p-new', { ...p, id: 'p-new' });
      return { status: 200, body: { id: 'p-new' } };
    };
    expect(await ensureOrchestratorProject(ref(), SPACE, f.deps)).toMatchObject({ ok: false, code: 'name_taken' });
    expect(f.linked()).not.toBe('p-new');
  });

  it('adopts one no space links, or its own; both names held by other spaces is a clear refusal', async () => {
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ projects: [other()] }).deps)).toMatchObject({ ok: true, created: false, project: { id: 'p-old' } });
    expect(await ensureOrchestratorProject(ref(), SPACE, fake({ projects: [other()], links: { 'p-old': SPACE.id } }).deps)).toMatchObject({ ok: true, project: { id: 'p-old' } });
    const both = fake({ projects: [other(), other({ id: 'p-two', name: second })], links: { 'p-old': 'sp-a', 'p-two': 'sp-b' } });
    expect(await ensureOrchestratorProject(ref(), SPACE, both.deps)).toMatchObject({ ok: false, code: 'name_taken' });
  });
});
