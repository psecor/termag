/**
 * `termag launch`'s plan and orchestration (services/sessionLaunch.ts) with fake deps: what the
 * new checkout holds, where it runs, which model it starts on, its title as a person's, the first
 * message held for the chat, and that nothing links it to the caller as its agent.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RouteResult } from '../routes/routeResult';

vi.mock('../db', () => ({ prisma: {} }));

const {
  checkoutBase, firstMessageOutcome, launchAgent, launchBox, launchSession, launchSource, launchTrust, nextName, parseLaunchBody,
} = await import('./sessionLaunch');
type Deps = import('./sessionLaunch').LaunchDeps;
type Caller = import('./sessionLaunch').LaunchCaller;

const user = { id: 'alice', unixUsername: 'alice' } as unknown as Express.User;
const BOX = { kind: 'box' as const, boxId: 'i-a1' };

const caller = (over: Partial<Caller> = {}): Caller => ({
  projectId: 'p-caller', workstream: 'main', instanceId: 'i-a1', environmentId: null,
  layout: 'repo', repoUrl: 'https://github.com/acme/widgets.git', repoDefaultBranch: 'main', repos: [],
  userProject: null,
  agent: { provider: 'claude-chat', backend: null, model: 'opus', effort: 'high' },
  ...over,
});

const placed = (recommended: unknown): RouteResult => ({ status: 200, body: { recommended } });

let calls: Array<[string, ...unknown[]]>;
let creates: RouteResult[];
let deps: Deps;
let who: Caller | null;
let where: RouteResult;

const made = (id = 'p-new', name = 'widgets', instanceId = 'i-a1'): RouteResult => ({
  status: 201, body: { id, name, instanceId, workstreams: [{ id: 'w-new', name: 'main' }] },
});

beforeEach(() => {
  calls = [];
  creates = [];
  who = caller();
  where = placed({ kind: 'box', instanceId: 'i-a1', reason: ['has widgets'] });
  deps = {
    caller: async (_u, credential, sender) => { calls.push(['caller', credential, sender]); return who; },
    placement: async (_u, urls, up) => { calls.push(['placement', urls, up]); return where; },
    takenNames: async (_id, box) => { calls.push(['taken', box]); return ['widgets']; },
    boxName: async id => `box-${id}`,
    createProject: async (_u, input) => { calls.push(['create', input]); return creates.shift() ?? made(); },
    rename: async (_u, projectId, wsId, ws, title) => { calls.push(['rename', projectId, wsId, ws, title]); return title; },
    send: async (_u, projectId, body) => { calls.push(['send', projectId, body]); return { status: 202, body: { queued: true, held: true, position: 1 } }; },
  };
});

const req = { title: 'Fix the flaky test', text: 'look at the e2e run', sender: { projectId: 'p-caller', workstream: 'main' } };
const of = (name: string) => calls.filter(c => c[0] === name).map(c => c.slice(1));

describe('parseLaunchBody', () => {
  it('needs a title and a prompt, and stores the title as a rename does', () => {
    expect(parseLaunchBody({ text: 'x' })).toEqual({ error: '--title is required' });
    expect(parseLaunchBody({ title: 'T', text: ' ' })).toHaveProperty('error');
    expect(parseLaunchBody({ title: 'a\nb', text: 'x', sender: { session: 'alice-1' } })).toEqual({ title: 'a b', text: 'x', sender: { session: 'alice-1' } });
    const long = parseLaunchBody({ title: 'x'.repeat(200), text: 'x' });
    expect('title' in long && Array.from(long.title).length).toBe(80);
  });
});

describe('the plan', () => {
  it('clones the caller\'s project\'s repositories, else its checkout\'s', () => {
    const up = { id: 'up1', name: 'Widgets', archived: false, repos: [{ url: 'https://github.com/acme/a', defaultBranch: 'main' }, { url: 'https://github.com/acme/b', defaultBranch: null }] };
    expect(launchSource(caller({ userProject: up }))).toEqual({
      fields: { repos: [{ url: 'https://github.com/acme/a', defaultBranch: 'main' }, { url: 'https://github.com/acme/b' }], userProjectId: 'up1' },
      urls: ['https://github.com/acme/a', 'https://github.com/acme/b'], userProjectId: 'up1',
    });
    expect(launchSource(caller({ userProject: { ...up, archived: true } })).userProjectId).toBeNull();
    expect(launchSource(caller()).fields).toEqual({ repoUrl: 'https://github.com/acme/widgets.git', defaultBranch: 'main' });
    expect(launchSource(caller({ layout: 'workspace', repoUrl: null, repos: up.repos })).fields).toEqual({ repos: [{ url: 'https://github.com/acme/a', defaultBranch: 'main' }, { url: 'https://github.com/acme/b' }] });
    expect(launchSource(caller({ repoUrl: null }))).toEqual({ fields: {}, urls: [], userProjectId: null });
  });

  it('clones a workspace checkout left with one repository, rather than nothing', () => {
    const one = [{ url: 'https://github.com/acme/a', defaultBranch: 'dev', name: 'a' }];
    expect(launchSource(caller({ layout: 'workspace', repoUrl: null, repoDefaultBranch: null, repos: one }))).toEqual({
      fields: { repoUrl: 'https://github.com/acme/a', defaultBranch: 'dev' }, urls: ['https://github.com/acme/a'], userProjectId: null,
    });
  });

  it('keeps a workspace checkout\'s own directory names, also for its project\'s same repositories', () => {
    const repos = [
      { url: 'https://github.com/acme/api', defaultBranch: null, name: 'api' },
      { url: 'https://github.com/tools/api', defaultBranch: 'main', name: 'tools-api' },
    ];
    const ws = caller({ layout: 'workspace', repoUrl: null, repoDefaultBranch: null, repos });
    expect(launchSource(ws).fields).toEqual({ repos: [
      { url: 'https://github.com/acme/api', name: 'api' },
      { url: 'https://github.com/tools/api', defaultBranch: 'main', name: 'tools-api' },
    ] });
    const up = { id: 'up1', name: 'API', archived: false, repos: [
      { url: 'https://github.com/acme/api.git', defaultBranch: null },
      { url: 'https://github.com/tools/api', defaultBranch: 'main' },
      { url: 'https://github.com/acme/web', defaultBranch: null },
    ] };
    expect(launchSource({ ...ws, userProject: up }).fields.repos).toEqual([
      { url: 'https://github.com/acme/api.git', name: 'api' },
      { url: 'https://github.com/tools/api', defaultBranch: 'main', name: 'tools-api' },
      { url: 'https://github.com/acme/web' },
    ]);
  });

  it('hands on no trust, and says how to give it Full access with the composer\'s own control', () => {
    expect(launchTrust(launchSource(caller()))).toEqual({
      trusted: false,
      why: 'a launched session never gets this session\'s trust; to give it Full access, open it in termag and choose Trust this repository above its composer',
    });
    // A workspace or a scratch checkout has no repoUrl, so its control reads Trust this project.
    expect(launchTrust(launchSource(caller({ repoUrl: null }))).why).toContain('Trust this project');
  });

  it('gives a repository the project gained a directory no kept one has', () => {
    // acme/docs is checked out as `web`; acme/web, added in Project Settings since, would default to `web` too.
    const ws = caller({ layout: 'workspace', repoUrl: null, repoDefaultBranch: null, repos: [
      { url: 'https://github.com/acme/api', defaultBranch: null, name: 'api' },
      { url: 'https://github.com/acme/docs', defaultBranch: null, name: 'WEB' },
    ] });
    const up = { id: 'up1', name: 'Acme', archived: false, repos: [
      { url: 'https://github.com/acme/api', defaultBranch: null },
      { url: 'https://github.com/acme/docs', defaultBranch: null },
      { url: 'https://github.com/acme/web', defaultBranch: null },
      { url: 'https://github.com/other/web', defaultBranch: null },
      { url: 'https://github.com/acme/cli', defaultBranch: null },
    ] };
    expect(launchSource({ ...ws, userProject: up }).fields.repos).toEqual([
      { url: 'https://github.com/acme/api', name: 'api' },
      { url: 'https://github.com/acme/docs', name: 'WEB' },
      { url: 'https://github.com/acme/web', name: 'web-2' },
      { url: 'https://github.com/other/web', name: 'web-3' },
      // No collision: the create's own default.
      { url: 'https://github.com/acme/cli' },
    ]);
  });

  it('names the checkout after its first repository, with the next free suffix', () => {
    expect(checkoutBase(caller(), ['https://github.com/acme/widgets.git'])).toBe('widgets');
    expect(checkoutBase(caller(), ['git@github.com:acme/my.repo.git'])).toBe('my-repo');
    expect(checkoutBase(caller({ userProject: { id: 'u', name: 'My Notes', archived: false, repos: [] } }), [])).toBe('my-notes');
    expect(checkoutBase(caller(), [])).toBe('scratch');
    expect(nextName('widgets', ['Widgets', 'widgets-2'])).toBe('widgets-3');
    expect(nextName('metaterm', [])).toBe('metaterm-2');
  });

  it('starts on the caller\'s chat model, else the default', () => {
    expect(launchAgent(caller())).toEqual({ initialAgent: { enabled: true, provider: 'claude-chat', model: 'opus', effort: 'high' }, fromCaller: true });
    expect(launchAgent(caller({ agent: { provider: 'claude', backend: null, model: null, effort: null } }))).toEqual({ initialAgent: { enabled: true, provider: 'claude-chat' }, fromCaller: false });
    expect(launchAgent(caller({ agent: null })).fromCaller).toBe(false);
  });

  it('never starts on Codex, which runs only with Full access, so a read-only first prompt isn\'t refused', () => {
    // Native Codex (no backend) and Codex on the Gateway alike: the default Claude model instead.
    expect(launchAgent(caller({ agent: { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol', effort: 'high' } })))
      .toEqual({ initialAgent: { enabled: true, provider: 'claude-chat' }, fromCaller: false });
    expect(launchAgent(caller({ agent: { provider: 'codex-chat', backend: null, model: 'openai/gpt-6', effort: null } })).fromCaller).toBe(false);
  });

  it('never starts on Self-hosted, whose first turn needs the signed-in chat\'s grant a CLI launch cannot give', () => {
    // A managed GLM chat as the caller: launch's send is not selfhostAuthorized, so the first
    // turn would be refused selfhost-browser-required on a read-only session it can never use.
    expect(launchAgent(caller({ agent: { provider: 'pi-chat', backend: 'selfhost', model: 'glm-5.3-flash', effort: null } })))
      .toEqual({ initialAgent: { enabled: true, provider: 'claude-chat' }, fromCaller: false });
  });

  it('runs where Runs on: Auto puts it, and on the caller\'s box where Auto wants a new one or has no answer', () => {
    expect(launchBox(placed({ kind: 'box', instanceId: 'i-a2', reason: ['warm'] }), 'i-a1')).toEqual({ instanceId: 'i-a2', how: 'auto', reason: ['warm'] });
    expect(launchBox(placed({ kind: 'new', source: 'pool', reason: ['all hot'] }), 'i-a1')).toMatchObject({ instanceId: 'i-a1', how: 'caller', autoWanted: 'new-box' });
    expect(launchBox({ status: 404, body: { code: 'box_placement_disabled' } }, 'i-a1')).toEqual({ instanceId: 'i-a1', how: 'caller', reason: ['Runs on: Auto is off for you'] });
    expect(launchBox(null, 'i-a1')).toEqual({ instanceId: 'i-a1', how: 'caller', reason: ['Runs on: Auto had no answer'] });
  });

  it('reads the first message\'s answer', () => {
    expect(firstMessageOutcome({ status: 202, body: { held: true } })).toEqual({ outcome: 'held' });
    expect(firstMessageOutcome({ status: 202, body: { queued: false } })).toEqual({ outcome: 'sent' });
    expect(firstMessageOutcome({ status: 409, body: { error: 'nope', code: 'setup' } })).toEqual({ outcome: 'refused', error: 'nope', code: 'setup' });
  });
});

describe('launchSession', () => {
  it('makes a new checkout on Auto\'s box, titles it as a person, and holds the prompt for its chat', async () => {
    const out = await launchSession(deps, user, BOX, req);
    expect(out.status).toBe(201);
    expect(out.body).toEqual({
      address: 'ws:w-new', workstreamId: 'w-new', projectId: 'p-new', projectName: 'widgets', workstream: 'main',
      title: 'Fix the flaky test', box: { id: 'i-a1', name: 'box-i-a1' },
      placement: { how: 'auto', reason: ['has widgets'] },
      model: { provider: 'claude-chat', model: 'opus', fromCaller: true },
      trusted: false,
      readOnlyBecause: expect.stringContaining('Trust this repository'),
      firstMessage: { outcome: 'held' },
    });
    expect(of('caller')).toEqual([[BOX, req.sender]]);
    expect(of('placement')).toEqual([[['https://github.com/acme/widgets.git'], null]]);
    expect(of('taken')).toEqual([['i-a1']]);
    expect(of('create')).toEqual([[{
      name: 'widgets-2', instanceId: 'i-a1',
      initialAgent: { enabled: true, provider: 'claude-chat', model: 'opus', effort: 'high' },
      repoUrl: 'https://github.com/acme/widgets.git', defaultBranch: 'main', chatTrusted: false,
    }]]);
    expect(of('rename')).toEqual([['p-new', 'w-new', 'main', 'Fix the flaky test']]);
    const [[projectId, body]] = of('send') as Array<[string, Record<string, unknown>]>;
    expect(projectId).toBe('p-new');
    expect(body).toMatchObject({ workstream: 'main', text: 'look at the e2e run', holdUntilReady: true });
    expect(body.sendId).toMatch(/^[a-z0-9]{24}$/);
  });

  it('is never the caller\'s agent: no spawn, no parent, no report-back in what it creates', async () => {
    await launchSession(deps, user, BOX, req);
    const [[input]] = of('create') as Array<[Record<string, unknown>]>;
    expect(input).not.toHaveProperty('spawnId');
    expect(input).not.toHaveProperty('chatOrchestrator');
    const [[, body]] = of('send') as Array<[string, Record<string, unknown>]>;
    expect(Object.keys(body).sort()).toEqual(['holdUntilReady', 'sendId', 'text', 'workstream']);
  });

  it('runs on the caller\'s own box when Auto wants a new one, and says so', async () => {
    where = placed({ kind: 'new', source: 'cold', reason: ['every box is hot'] });
    const out = await launchSession(deps, user, BOX, req);
    expect((of('create')[0][0] as { instanceId: string }).instanceId).toBe('i-a1');
    expect((out.body as { placement: unknown }).placement).toEqual({
      how: 'caller', reason: ['every box is hot', 'termag launch never makes a box, so it runs on your own box'], autoWanted: 'new-box',
    });
  });

  it('tries the next name once when the name was taken meanwhile', async () => {
    creates = [{ status: 409, body: { code: 'checkout_name_taken' } }];
    await launchSession(deps, user, BOX, req);
    expect(of('create').map(c => (c[0] as { name: string }).name)).toEqual(['widgets-2', 'widgets-3']);
  });

  it('falls back to the default model when the create won\'t start on the caller\'s', async () => {
    creates = [{ status: 400, body: { error: 'That model is not offered to you' } }];
    const out = await launchSession(deps, user, BOX, req);
    expect(of('create').map(c => (c[0] as { initialAgent: unknown }).initialAgent)).toEqual([
      { enabled: true, provider: 'claude-chat', model: 'opus', effort: 'high' },
      { enabled: true, provider: 'claude-chat' },
    ]);
    expect((out.body as { model: unknown }).model).toEqual({ provider: 'claude-chat', model: null, fromCaller: false });
  });

  it('starts read-only from any session, on its own box or Auto\'s other one, and says how to trust it', async () => {
    for (const instanceId of ['i-a1', 'i-a2']) {
      calls = [];
      where = placed({ kind: 'box', instanceId, reason: [] });
      const out = await launchSession(deps, user, BOX, req);
      expect((of('create')[0][0] as { chatTrusted: boolean }).chatTrusted).toBe(false);
      expect(out.body).toMatchObject({ trusted: false, readOnlyBecause: expect.stringContaining('never gets this session\'s trust') });
    }
  });

  it('starts a Codex caller\'s session on Claude, whose read-only first prompt runs', async () => {
    // A native Codex chat, and Auto picks another box: the create would take read-only Codex, and its turns be refused.
    who = caller({ agent: { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol', effort: 'high' } });
    where = placed({ kind: 'box', instanceId: 'i-a2', reason: ['warm'] });
    const out = await launchSession(deps, user, BOX, req);
    expect(of('create')).toEqual([[expect.objectContaining({ initialAgent: { enabled: true, provider: 'claude-chat' }, chatTrusted: false })]]);
    expect(out.body).toMatchObject({ model: { provider: 'claude-chat', model: null, fromCaller: false }, trusted: false, firstMessage: { outcome: 'held' } });
  });

  it('falls back to the default model on the create\'s model refusals only', async () => {
    for (const refusal of [
      { status: 403, body: { error: 'Codex is not on for you in the chat', code: 'codex-off' } },
      { status: 403, body: { error: 'Vercel AI Gateway is off for you.', code: 'backend-off' } },
      { status: 409, body: { error: 'Codex on Vercel AI Gateway requires an owned chat with Full access.', code: 'codex-refused' } },
    ]) {
      calls = [];
      creates = [refusal];
      const out = await launchSession(deps, user, BOX, req);
      expect(out.status).toBe(201);
      expect(of('create').map(c => (c[0] as { initialAgent: unknown }).initialAgent)).toEqual([
        { enabled: true, provider: 'claude-chat', model: 'opus', effort: 'high' },
        { enabled: true, provider: 'claude-chat' },
      ]);
    }
    calls = [];
    creates = [{ status: 403, body: { error: 'Projects must run on a box; this host is admin-only' } }];
    expect((await launchSession(deps, user, BOX, req)).status).toBe(403);
    expect(of('create')).toHaveLength(1);
  });

  it('answers the create\'s refusal as it is, and sends nothing', async () => {
    creates = [{ status: 409, body: { error: 'archived', code: 'user_project_archived' } }];
    const out = await launchSession(deps, user, BOX, req);
    expect(out).toEqual({ status: 409, body: { error: 'archived', code: 'user_project_archived' } });
    expect(of('send')).toEqual([]);
  });

  it('keeps the session when its first message is refused, and says why', async () => {
    deps.send = async () => ({ status: 409, body: { error: 'The box failed', code: 'offline' } });
    const out = await launchSession(deps, user, BOX, req);
    expect(out.status).toBe(201);
    expect((out.body as { firstMessage: unknown }).firstMessage).toEqual({ outcome: 'refused', error: 'The box failed', code: 'offline' });
  });

  it('refuses outside a session it can check, and a session made from an environment', async () => {
    who = null;
    expect(await launchSession(deps, user, BOX, req)).toMatchObject({ status: 409, body: { code: 'no_session' } });
    who = caller({ environmentId: 'env1' });
    expect(await launchSession(deps, user, BOX, req)).toMatchObject({ status: 409, body: { code: 'environment_session' } });
    expect(of('create')).toEqual([]);
  });
});
