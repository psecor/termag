import { describe, it, expect } from 'vitest';
import { resolveUsageSource, encodeClaudeDir, usageResolver, askResolver, automationResolver, automationChatKeyOf } from './tokenUsageResolve';
import { resolveRows } from './tokenUsageSampler';

const U = 'ada';
const P = [
  { id: 't', name: 'termag', workstreams: ['main', 'feature'] },
  { id: 'td', name: 'termag-dev', workstreams: [] },
  { id: 'r', name: 'research', workstreams: ['org-chart'] },
];
const base = (n: string) => `/home/${U}/termag/projects/${n}`;

describe('resolveUsageSource — a renamed workstream', () => {
  it('goes by its moved log folder when the cwd inside its logs names a worktree the project no longer has', () => {
    const renamed = [{ id: 't', name: 'termag', workstreams: ['main', 'feature-2'] }];
    expect(resolveUsageSource({ cwdHint: `${base('termag')}/.worktrees/feature`, dir: encodeClaudeDir(`${base('termag')}/.worktrees/feature-2`) }, U, renamed))
      .toEqual({ projectId: 't', workstream: 'feature-2' });
    // A folder naming no current workstream keeps the cwd's worktree name, as before.
    expect(resolveUsageSource({ cwdHint: `${base('termag')}/.worktrees/hotfix`, dir: encodeClaudeDir(`${base('termag')}/.worktrees/gone`) }, U, renamed))
      .toEqual({ projectId: 't', workstream: 'hotfix' });
  });
});

describe('resolveUsageSource — cwd hints', () => {
  it('main dir and nested drift resolve to main', () => {
    expect(resolveUsageSource({ cwdHint: base('termag') }, U, P)).toEqual({ projectId: 't', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `${base('termag')}/backend/src` }, U, P)).toEqual({ projectId: 't', workstream: 'main' });
  });
  it('worktree dir resolves to its workstream; unknown worktree keeps the project + name', () => {
    expect(resolveUsageSource({ cwdHint: `${base('termag')}/.worktrees/feature/frontend` }, U, P)).toEqual({ projectId: 't', workstream: 'feature' });
    expect(resolveUsageSource({ cwdHint: `${base('termag')}/.worktrees/hotfix` }, U, P)).toEqual({ projectId: 't', workstream: 'hotfix' });
  });
  it('hyphenated siblings: termag-dev never lands in termag', () => {
    expect(resolveUsageSource({ cwdHint: base('termag-dev') }, U, P)).toEqual({ projectId: 'td', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `${base('termag-dev')}/x` }, U, P)).toEqual({ projectId: 'td', workstream: 'main' });
  });
  it('outside any project → null; still-remapped mac path → null', () => {
    expect(resolveUsageSource({ cwdHint: `/home/${U}` }, U, P)).toBeNull();
    expect(resolveUsageSource({ cwdHint: `/Users/${U}/termag/projects/termag` }, U, P)).toBeNull();
  });
});

describe('resolveUsageSource — encoded dir fallback', () => {
  it('exact main dir and --worktrees- suffix', () => {
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(base('research')) }, U, P)).toEqual({ projectId: 'r', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: `${encodeClaudeDir(base('research'))}--worktrees-org-chart` }, U, P)).toEqual({ projectId: 'r', workstream: 'org-chart' });
  });
  it('sibling names are not dash-prefix matched', () => {
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(base('termag-dev')) }, U, P)).toEqual({ projectId: 'td', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(base('termag-x')) }, U, P)).toBeNull();
  });
  it('nothing usable → null', () => {
    expect(resolveUsageSource({ cwdHint: null, dir: null }, U, P)).toBeNull();
  });
});

describe('resolveUsageSource — the static layout (Project.dir)', () => {
  // A box made from an environment: the checkout is at ~/code/<repo>, the project directory a link to it,
  // and a process there reports the real path.
  const S = [...P, { id: 'w', name: 'shop', workstreams: ['fix'], dir: `/home/${U}/code/web` }];
  it('attributes a cwd in the static checkout, and in its worktrees, to its project', () => {
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web` }, U, S)).toEqual({ projectId: 'w', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src` }, U, S)).toEqual({ projectId: 'w', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/.worktrees/fix` }, U, S)).toEqual({ projectId: 'w', workstream: 'fix' });
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web-api` }, U, S)).toBeNull();
    // The project directory's own spelling still counts.
    expect(resolveUsageSource({ cwdHint: base('shop') }, U, S)).toEqual({ projectId: 'w', workstream: 'main' });
  });
  it("attributes Claude's log dir for the static checkout", () => {
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(`/home/${U}/code/web`) }, U, S)).toEqual({ projectId: 'w', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: `${encodeClaudeDir(`/home/${U}/code/web`)}--worktrees-fix` }, U, S)).toEqual({ projectId: 'w', workstream: 'fix' });
  });
});

describe("resolveUsageSource — a warm-pool box's home (Instance.hostHome)", () => {
  // A warm-pool box keeps the baked unix user, so its projects are under /home/termag whatever the owner's
  // unixUsername is, and it has no path_remap: the scanner reports the box's own paths.
  const W = [{ id: 'app', name: 'applications', workstreams: ['side'], instanceId: 'warm1', home: '/home/termag' }];
  const box = '/home/termag/termag/projects/applications';
  it("attributes a cwd and Claude's log dir under the box's home to the project", () => {
    expect(resolveUsageSource({ cwdHint: box, instanceId: 'warm1' }, U, W)).toEqual({ projectId: 'app', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `${box}/.scratch/experiments`, instanceId: 'warm1' }, U, W)).toEqual({ projectId: 'app', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `${box}/.worktrees/side`, instanceId: 'warm1' }, U, W)).toEqual({ projectId: 'app', workstream: 'side' });
    expect(resolveUsageSource({ cwdHint: null, dir: '-home-termag-termag-projects-applications', instanceId: 'warm1' }, U, W)).toEqual({ projectId: 'app', workstream: 'main' });
    expect(usageResolver(U, W)({ cwdHint: null, dir: '-home-termag-termag-projects-applications--worktrees-side', instanceId: 'warm1' })).toEqual({ projectId: 'app', workstream: 'side' });
  });
  it("still takes the /home/<user> spelling a path-remapped agent reports, and nothing outside the project", () => {
    expect(resolveUsageSource({ cwdHint: base('applications'), instanceId: 'warm1' }, U, W)).toEqual({ projectId: 'app', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: '/home/termag', instanceId: 'warm1' }, U, W)).toBeNull();
    expect(resolveUsageSource({ cwdHint: '/home/termag/termag/projects/applications-2', instanceId: 'warm1' }, U, W)).toBeNull();
  });
  it("matches the box-home spelling only on the project's own box: a deleted project's rows never go to a same-named one on another warm box (Devin on #2589)", () => {
    // Box warm2 had its own `applications`, now deleted; warm1's is the only one left.
    const hint = { cwdHint: box, dir: '-home-termag-termag-projects-applications', instanceId: 'warm2' };
    expect(resolveUsageSource(hint, U, W)).toBeNull();
    expect(usageResolver(U, W)(hint)).toBeNull();
    expect(resolveUsageSource({ cwdHint: null, dir: hint.dir, instanceId: 'warm2' }, U, W)).toBeNull();
    // With no box named, the home spelling matches nothing either.
    expect(resolveUsageSource({ cwdHint: box }, U, W)).toBeNull();
    expect(usageResolver(U, W)({ cwdHint: box })).toBeNull();
    // The /home/<user> spelling still crosses boxes, as it did before (one environment's two boxes, a remapped agent).
    expect(resolveUsageSource({ cwdHint: base('applications'), instanceId: 'warm2' }, U, W)).toEqual({ projectId: 'app', workstream: 'main' });
    expect(usageResolver(U, W)({ cwdHint: base('applications'), instanceId: 'warm2' })).toEqual({ projectId: 'app', workstream: 'main' });
    // Two warm boxes each with their own: each box's rows go to its own.
    const two = [...W, { id: 'app2', name: 'applications', workstreams: [], instanceId: 'warm2', home: '/home/termag' }];
    expect(usageResolver(U, two)(hint)).toEqual({ projectId: 'app2', workstream: 'main' });
    expect(usageResolver(U, two)({ ...hint, instanceId: 'warm1' })).toEqual({ projectId: 'app', workstream: 'main' });
  });
  it('was unattributed without the home (the bug: projects rebuilt under /home/<unixUsername> only)', () => {
    const noHome = W.map(({ home: _home, ...p }) => p);
    expect(resolveUsageSource({ cwdHint: box, instanceId: 'warm1' }, U, noHome)).toBeNull();
  });
});

describe('resolveUsageSource — the same path on two boxes', () => {
  // Two boxes made from one environment both check its repository out at ~/code/web (Devin, #1452).
  const two = [
    { id: 'a', name: 'web-a', workstreams: [], dir: `/home/${U}/code/web`, instanceId: 'box1' },
    { id: 'b', name: 'web-b', workstreams: ['fix'], dir: `/home/${U}/code/web`, instanceId: 'box2' },
  ];
  it("attributes a source to the project on the box it was scanned on", () => {
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src`, instanceId: 'box2' }, U, two)).toEqual({ projectId: 'b', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src`, instanceId: 'box1' }, U, two)).toEqual({ projectId: 'a', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(`/home/${U}/code/web`), instanceId: 'box2' }, U, two)).toEqual({ projectId: 'b', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: `${encodeClaudeDir(`/home/${U}/code/web`)}--worktrees-fix`, instanceId: 'box2' }, U, two)).toEqual({ projectId: 'b', workstream: 'fix' });
  });
  it("still attributes a source whose box has no matching project (a project moved to another box)", () => {
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web`, instanceId: 'box3' }, U, two)).toEqual({ projectId: 'a', workstream: 'main' });
  });
  it("prefers the scanned box's project over a longer path on another box (Bugbot, #1462)", () => {
    // Box 1 holds a multi-repo project rooted at ~/code; box 2 a single-repo project at ~/code/web.
    const nested = [
      { id: 'web', name: 'w', workstreams: [], dir: `/home/${U}/code/web`, instanceId: 'box2' },
      { id: 'root', name: 'r', workstreams: ['fix'], dir: `/home/${U}/code`, instanceId: 'box1' },
    ];
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src`, instanceId: 'box1' }, U, nested)).toEqual({ projectId: 'root', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src`, instanceId: 'box2' }, U, nested)).toEqual({ projectId: 'web', workstream: 'main' });
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(`/home/${U}/code/web`), instanceId: 'box1' }, U, nested)).toBeNull();
    // Within one box the longest path still wins.
    const sameBox = nested.map(p => ({ ...p, instanceId: 'box1' }));
    expect(resolveUsageSource({ cwdHint: `/home/${U}/code/web/src`, instanceId: 'box1' }, U, sameBox)).toEqual({ projectId: 'web', workstream: 'main' });
  });
});

describe('resolveUsageSource — a hyphenated sibling of this box\'s project', () => {
  // Box 1 has ~/code/web; a project that moved to box 2 had ~/code/web-api, and its usage is left on box 1 (Bugbot, #1462).
  const projects = [
    { id: 'web', name: 'web', workstreams: [], dir: `/home/${U}/code/web`, instanceId: 'box1' },
    { id: 'api', name: 'api', workstreams: [], dir: `/home/${U}/code/web-api`, instanceId: 'box2' },
  ];
  it('falls back to the other box when the cwd is beside, not inside, this box\'s project', () => {
    const hint = { cwdHint: `/home/${U}/code/web-api/src`, dir: encodeClaudeDir(`/home/${U}/code/web-api`), instanceId: 'box1' };
    expect(resolveUsageSource(hint, U, projects)).toEqual({ projectId: 'api', workstream: 'main' });
  });
  it('with only an encoded log dir, which cannot tell web/api from web-api, it stays unattributed', () => {
    expect(resolveUsageSource({ cwdHint: null, dir: encodeClaudeDir(`/home/${U}/code/web-api`), instanceId: 'box1' }, U, projects)).toBeNull();
  });
});

describe('usageResolver', () => {
  it('answers as resolveUsageSource does, once per distinct hint', () => {
    const boxed = P.map((p, i) => ({ ...p, instanceId: i ? 'i-b' : 'i-a' }));
    const hints = [
      { cwdHint: base('termag') }, { cwdHint: base('termag'), instanceId: 'i-a' }, { cwdHint: base('termag'), instanceId: 'i-b' },
      { cwdHint: base('termag'), instanceId: null }, { cwdHint: null, dir: encodeClaudeDir(base('research')) },
      { cwdHint: `${base('termag')}/.worktrees/feature`, dir: null }, { cwdHint: '/elsewhere' },
    ];
    const resolve = usageResolver(U, boxed);
    for (const h of [...hints, ...hints]) expect(resolve(h)).toEqual(resolveUsageSource(h, U, boxed));
  });
  it('resolves a repeated hint, matched or not, without walking the projects again', () => {
    let reads = 0;
    const counted = P.map(p => ({ ...p, get name() { reads++; return p.name; } }));
    const resolve = usageResolver(U, counted);
    const hints = [{ cwdHint: `${base('termag')}/.worktrees/feature` }, { cwdHint: '/elsewhere', dir: '-nowhere' }];
    for (const h of hints) resolve(h);
    const first = reads;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) for (const h of hints) resolve({ ...h });
    expect(reads).toBe(first);
  });
});

describe('usageResolver — the index agrees with resolveUsageSource', () => {
  it('takes the first project in list order when a log dir is one project exactly and another one\'s worktree', () => {
    // 'x' with worktree 'y' and a project named 'x--worktrees-y' encode the same dir.
    const wt = { id: 'wt', name: 'x', workstreams: ['y'] };
    const exact = { id: 'ex', name: 'x--worktrees-y', workstreams: [] };
    const dir = encodeClaudeDir(`${base('x')}/.worktrees/y`);
    for (const ps of [[wt, exact], [exact, wt]]) {
      expect(usageResolver(U, ps)({ cwdHint: null, dir })).toEqual(resolveUsageSource({ cwdHint: null, dir }, U, ps));
    }
    expect(usageResolver(U, [exact, wt])({ cwdHint: null, dir })).toEqual({ projectId: 'ex', workstream: 'main' });
    expect(usageResolver(U, [wt, exact])({ cwdHint: null, dir })).toEqual({ projectId: 'wt', workstream: 'y' });
  });
  it('leaves a dir-only source inside one of the box\'s projects unattributed rather than giving it to another box', () => {
    const ps = [{ id: 'here', name: 'web', workstreams: [], instanceId: 'i-a' }, { id: 'there', name: 'web-api', workstreams: [], instanceId: 'i-b' }];
    const hint = { cwdHint: null, dir: encodeClaudeDir(base('web-api')), instanceId: 'i-a' };
    expect(resolveUsageSource(hint, U, ps)).toBeNull();
    expect(usageResolver(U, ps)(hint)).toBeNull();
  });

  // A small alphabet, so that names collide, nest, share encodings ('a.b' and 'a-b' and 'a/b') and repeat across boxes.
  const seeded = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  it('on random projects and hints, shared paths, renamed worktrees and trailing slashes included', () => {
    const rand = seeded(7);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const names = ['a', 'b', 'a-b', 'a.b', 'web', 'web-api', 'main', 'thread-1'];
    const boxes = [undefined, null, 'i-a', 'i-b'];
    const home = `/home/${U}`;
    let hits = 0;
    for (let round = 0; round < 300; round++) {
      const projects = Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => ({
        id: `p${Math.floor(rand() * 6)}-${i % 3}`,
        name: pick(names),
        workstreams: Array.from({ length: Math.floor(rand() * 4) }, () => pick(names)),
        dir: pick([undefined, null, `${home}/code`, `${home}/code/`, `${home}/code/${pick(names)}`, `${home}/termag/projects/${pick(names)}`]),
        instanceId: pick(boxes),
      }));
      const resolve = usageResolver(U, projects);
      for (let h = 0; h < 40; h++) {
        const root = pick([`${home}/termag/projects/${pick(names)}`, `${home}/code`, `${home}/code/${pick(names)}`, `${home}/elsewhere`, '/']);
        const cwd = pick([null, null, null, null, '', root, `${root}/`, `${root}/${pick(names)}`, `${root}/.worktrees/${pick(names)}`, `${root}/.worktrees/${pick(names)}/src`, `${root}//x`]);
        const dirRoot = encodeClaudeDir(pick([root, `${root}/.worktrees/${pick(names)}`, `${root}/${pick(names)}`]));
        const dir = pick([null, undefined, dirRoot, `${dirRoot}-x`, `${dirRoot}--worktrees-${encodeClaudeDir(pick(names))}`]);
        const hint = { cwdHint: cwd, dir, ...(rand() < 0.8 ? { instanceId: pick(boxes.slice(1)) } : {}) };
        const want = resolveUsageSource(hint, U, projects);
        if (want) hits++;
        expect(resolve(hint), JSON.stringify({ projects, hint })).toEqual(want);
      }
    }
    // Both sides of the comparison get exercised: most hints resolve, many don't.
    expect(hits).toBeGreaterThan(1000);
    expect(hits).toBeLessThan(11000);
  });
});

describe('askResolver (user spend T3)', () => {
  const clone = '/home/u/.termag/subagent/threads/T1/repo';
  const asks = [{ threadId: 'T1', projectId: 'proj-q', workstream: 'ask-T1', instanceId: 'box1', cloneDir: clone }];
  const resolve = askResolver(asks);

  it('resolves a Claude log dir of the clone, on the thread\'s box, to (AgentThread.projectId, ask-<thread>)', () => {
    expect(resolve({ cwdHint: null, dir: encodeClaudeDir(clone), instanceId: 'box1' })).toEqual({ projectId: 'proj-q', workstream: 'ask-T1' });
  });

  it('resolves a cwd at or under the clone (any harness), not a sibling or another thread\'s', () => {
    expect(resolve({ cwdHint: clone, instanceId: 'box1' })).toEqual({ projectId: 'proj-q', workstream: 'ask-T1' });
    expect(resolve({ cwdHint: `${clone}/backend`, instanceId: 'box1' })).toEqual({ projectId: 'proj-q', workstream: 'ask-T1' });
    expect(resolve({ cwdHint: `${clone}-old`, instanceId: 'box1' })).toBeNull();
    expect(resolve({ cwdHint: '/home/u/.termag/subagent/threads/T2/repo', instanceId: 'box1' })).toBeNull();
  });

  it('only on the thread\'s own box, and never without a box', () => {
    expect(resolve({ cwdHint: null, dir: encodeClaudeDir(clone), instanceId: 'box2' })).toBeNull();
    expect(resolve({ cwdHint: clone, instanceId: null })).toBeNull();
    expect(resolve({ cwdHint: clone })).toBeNull();
  });

  it('matches Claude Code\'s own folder name, every non-alphanumeric a dash, on a home with an underscore', () => {
    const home = '/home/first_last';
    const c = `${home}/.termag/subagent/threads/T1/repo`;
    const r = askResolver([{ ...asks[0], cloneDir: c }]);
    // agent/chat-runner.js slugForCwd: what ~/.claude/projects/ actually holds.
    expect(r({ cwdHint: null, dir: '-home-first-last--termag-subagent-threads-T1-repo', instanceId: 'box1' })).toEqual({ projectId: 'proj-q', workstream: 'ask-T1' });
    // encodeClaudeDir's spelling of the same path still matches.
    expect(r({ cwdHint: null, dir: encodeClaudeDir(c), instanceId: 'box1' })).toEqual({ projectId: 'proj-q', workstream: 'ask-T1' });
  });

  it('an unknown directory stays unattributed: no fallback attribution', () => {
    const row = (dir: string, cwdHint: string | null) => ({ provider: 'claude', date: '2026-12-02', sourceKey: dir, cwdHint, dir, agentSchema: 2 as const, day: { input: 1, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
    const projects = [{ id: 'proj-p', name: 'p', instanceId: 'box1', workstreams: [] }];
    const [ask, unknownClone, elsewhere] = resolveRows([
      row(encodeClaudeDir(clone), clone),
      row('-home-u--termag-subagent-threads-T9-repo', '/home/u/.termag/subagent/threads/T9/repo'),
      row('-home-u-scratch', '/home/u/scratch'),
    ], 'u', projects, 'box1', asks);
    expect([ask.projectId, ask.workstream]).toEqual(['proj-q', 'ask-T1']);
    expect([unknownClone.projectId, elsewhere.projectId]).toEqual([null, null]);
  });
});

describe('automationResolver (user spend T15c)', () => {
  const projects = [
    { id: 'cpa1', name: 'termag', workstreams: ['main', 'nightly'], workstreamIds: { cws1: 'main', cws2: 'nightly' }, instanceId: 'box1' },
    { id: 'cpb1', name: 'other', workstreams: [], instanceId: 'box2' },
  ];
  const workspace = (key: string) => `/home/${U}/.termag/chats/automations/codex/${key}/home/workspace`;

  it('maps the scanner\'s chat key to the project and its workstream\'s name', () => {
    expect(automationResolver(projects)({ cwdHint: workspace('cpa1--cws2'), chatKey: 'cpa1--cws2', instanceId: 'box1' })).toEqual({ projectId: 'cpa1', workstream: 'nightly' });
  });

  it('reads the key from a stored row\'s workspace cwd when the scanner sent none (rows from before it did)', () => {
    expect(automationChatKeyOf({ cwdHint: workspace('cpa1--cws2') })).toBe('cpa1--cws2');
    expect(automationChatKeyOf({ cwdHint: `${workspace('cpa1--cws2')}/sub` })).toBe('cpa1--cws2');
    expect(automationResolver(projects)({ cwdHint: workspace('cpa1--cws2'), instanceId: 'box1' })).toEqual({ projectId: 'cpa1', workstream: 'nightly' });
  });

  it('is exact: a key naming none of the user\'s projects, or a cwd that is no automation workspace, is left to the other rules', () => {
    const resolve = automationResolver(projects);
    expect(resolve({ cwdHint: workspace('cpz9--cws2'), chatKey: 'cpz9--cws2' })).toBeNull();
    expect(resolve({ cwdHint: `/home/${U}/.termag/chats/codex/cpa1--cws2/home/workspace` })).toBeNull(); // a regular chat's home
    expect(resolve({ cwdHint: `/home/${U}/.termag/chats/automations/codex/cpa1--cws2/home` })).toBeNull();
    expect(resolve({ cwdHint: base('termag') })).toBeNull();
    expect(resolve({ cwdHint: null, chatKey: 'cpa1' })).toBeNull();
    expect(resolve({ cwdHint: null, chatKey: 'cpa1--' })).toBeNull();
  });

  it('keeps the project and the raw id for a workstream that is gone, as an unknown worktree keeps its name', () => {
    expect(automationResolver(projects)({ cwdHint: null, chatKey: 'cpa1--cwsgone' })).toEqual({ projectId: 'cpa1', workstream: 'cwsgone' });
    expect(automationResolver(projects)({ cwdHint: null, chatKey: 'cpb1--cws9' })).toEqual({ projectId: 'cpb1', workstream: 'cws9' });
  });

  it('resolveRows attributes an automation row that the project rules leave unattributed, by the scanner\'s key or the stored cwd', () => {
    const row = (chatKey: string | null) => ({ provider: 'codex', date: '2026-12-02', sourceKey: workspace('cpa1--cws2'), cwdHint: workspace('cpa1--cws2'), dir: null, chatKey, agentSchema: 2 as const, day: { input: 1, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
    const before = resolveRows([row(null)], U, projects.map(({ workstreamIds: _, ...p }) => p), 'box1');
    expect(before[0]).toMatchObject({ projectId: 'cpa1', workstream: 'cws2' }); // no names loaded: the id
    for (const r of resolveRows([row('cpa1--cws2'), row(null)], U, projects, 'box1')) expect(r).toMatchObject({ projectId: 'cpa1', workstream: 'nightly' });
  });
});
