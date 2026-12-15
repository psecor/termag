import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The poller's Cursor estimates: whose they are, and which day they land on.
// Each pane's capture is `ctx <pct>`, and the fake Cursor parser reads it back.
const panes = new Map<string, number>();
// The poller workflows a start registers, as `findMany` returns them.
let workflows: { provider: string; project: { id: string; archived: boolean; name: string; user: { unixUsername: string } }; workstream: { id: string; name: string } }[] = [];
const cursorWorkflow = (user: string, project: string, id = `${user}/${project}`, workstream = 'main') => ({ provider: 'cursor', project: { id, archived: false, name: project, user: { unixUsername: user } }, workstream: { id: `${id}#ws`, name: workstream } });
vi.mock('../db', () => ({ prisma: { workflow: { findMany: vi.fn(async () => workflows) } } }));
vi.mock('./tmux', () => ({
  capturePaneText: vi.fn(async (s: string) => `ctx ${panes.get(s) ?? 0}`),
  isAgentRunning: vi.fn(async () => true),
  sessionName: vi.fn((user: string, project: string, role: string) => `${user}-${project}-${role}`),
}));
vi.mock('./status', () => ({ getStatus: vi.fn(() => ({ status: 'idle' })), setStatus: vi.fn(), notifyStatusChange: vi.fn() }));
vi.mock('../providers/registry', () => ({
  pollerProviderIds: () => ['cursor'],
  PROVIDERS: {
    cursor: {
      pollerConfig: {
        idlePattern: /ctx/,
        activityPatterns: [],
        statusBarParser: (lines: string[]) => {
          const m = /ctx (\d+)/.exec(lines.join('\n'));
          return m ? { cursorContextPct: Number(m[1]) } : {};
        },
      },
    },
  },
}));

type Poller = typeof import('./tmuxPoller');
let poller: Poller;
const tokens = (pct: number) => (pct / 100) * 200_000;

/** UTC noon: the poller keys days in UTC, as the summary does. */
const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));

async function poll(): Promise<void> {
  await vi.advanceTimersByTimeAsync(2000);
}

beforeEach(async () => {
  vi.useFakeTimers();
  at('2026-12-20');
  panes.clear();
  workflows = [];
  process.env.TMUX_POLLER_USAGE_FILE = join(mkdtempSync(join(tmpdir(), 'tmux-poller-')), 'usage.json');
  vi.resetModules();
  poller = await import('./tmuxPoller');
  await poller.startTmuxPoller();
});
afterEach(() => { poller.stopTmuxPoller(); vi.useRealTimers(); });

describe('poller days are UTC days, on a host in any zone (Devin on #2550)', () => {
  const zone = process.env.TZ;
  afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

  it('a peak at 03:00 UTC on a Los Angeles host is booked on the UTC day, not the local one', async () => {
    process.env.TZ = 'America/Los_Angeles';
    vi.setSystemTime(new Date('2026-12-01T03:00:00Z')); // Nov 30, 19:00 in Los Angeles
    panes.set('ana-proj-agent', 20);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    expect(Object.keys(poller.getPollerUsage('ana'))).toEqual(['2026-12-01']);
  });
});

describe('poller estimates belong to the registered owner', () => {
  it('a hyphenated username keeps its own estimate, and the name\'s prefix gets none of it', async () => {
    // `ana-b`'s pane name starts with `ana-`, as ana's own panes do.
    panes.set('ana-b-proj-agent', 40);
    panes.set('ana-proj-agent', 10);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();

    expect(poller.getPollerUsage('ana')['2026-12-20'].input).toBe(tokens(10));
    expect(poller.getPollerUsage('ana-b')['2026-12-20'].input).toBe(tokens(40));
  });

  it('a stopped hyphenated pane banks to its owner, not to the prefix', async () => {
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();
    poller.unregisterPollerSession('ana-b-proj-agent');

    expect(poller.getPollerUsage('ana')).toEqual({});
    expect(poller.getPollerUsage('ana-b')['2026-12-20']).toMatchObject({ input: tokens(40), calls: 1 });
  });
});

describe('a pane\'s peak is booked on the day it was reached', () => {
  it('a stopped pane banks its peak on that day, and next month\'s spend summary has none of it', async () => {
    const { summarizeSpend } = await import('./usageSpendSummary');
    panes.set('ana-proj-agent', 35);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.unregisterPollerSession('ana-proj-agent');

    at('2027-01-05');
    const usage = poller.getPollerUsage('ana');
    expect(usage).toEqual({ '2026-12-20': { input: tokens(35), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
    // The consumers need no change: the December estimate stays December's.
    expect(summarizeSpend([], new Date('2027-01-05T12:00:00'), usage).coverage.estimatedTokens).toBe(0);
    expect(summarizeSpend([], new Date('2026-12-21T12:00:00'), usage).coverage.estimatedTokens).toBe(tokens(35));
  });

  it('a stopped pane leaves nothing pending: registering the name again starts from zero', async () => {
    panes.set('ana-proj-agent', 35);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.unregisterPollerSession('ana-proj-agent');

    at('2026-12-22');
    panes.set('ana-proj-agent', 5);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    const usage = poller.getPollerUsage('ana');
    expect(usage['2026-12-20'].input).toBe(tokens(35));
    expect(usage['2026-12-22'].input).toBe(tokens(5));
  });

  it('a poll still reading the pane when it is unregistered adds nothing after the bank', async () => {
    const tmux = await import('./tmux');
    panes.set('ana-proj-agent', 35);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    let release: (text: string) => void = () => {};
    vi.mocked(tmux.capturePaneText).mockImplementationOnce(() => new Promise(r => { release = r; }));
    await vi.advanceTimersByTimeAsync(2000); // this poll now waits on the capture
    poller.unregisterPollerSession('ana-proj-agent');
    release('ctx 35');
    await vi.advanceTimersByTimeAsync(0);

    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-20': { input: tokens(35), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
  });

  it('a running pane whose peak was reached last month shows it on that day, not today', async () => {
    at('2026-12-31');
    panes.set('ana-proj-agent', 50);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    at('2027-01-02');
    await poll(); // still at 50%: no new peak

    const usage = poller.getPollerUsage('ana');
    expect(Object.keys(usage)).toEqual(['2026-12-31']);
    expect(usage['2026-12-31'].input).toBe(tokens(50));
  });

  it('a context reset banks the old peak on its day and books the new one on today', async () => {
    panes.set('ana-proj-agent', 60);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    at('2026-12-21');
    panes.set('ana-proj-agent', 10); // dropped by more than the reset threshold
    await poll();

    const usage = poller.getPollerUsage('ana');
    expect(usage['2026-12-20']).toMatchObject({ input: tokens(60), calls: 1 });
    expect(usage['2026-12-21']).toMatchObject({ input: tokens(10), calls: 0 });
  });
});

/** A backend restart: the old process persists on stop, a new one loads the file on start. */
async function restart(): Promise<void> {
  poller.stopTmuxPoller();
  vi.resetModules();
  poller = await import('./tmuxPoller');
  await poller.startTmuxPoller();
}

describe('a restart keeps an open pane\'s pending peak, with its owner and day (row 17, Devin on #2538)', () => {
  it('a peak reached last month is still last month\'s after a restart, not the first reading\'s day', async () => {
    at('2026-12-31');
    workflows = [cursorWorkflow('ana', 'proj')];
    panes.set('ana-proj-agent', 50);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();

    at('2027-01-02');
    await restart();
    await poll(); // still at 50%: the first reading after the restart

    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-31': { input: tokens(50), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 } });
    poller.unregisterPollerSession('ana-proj-agent');
    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-31': { input: tokens(50), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
  });

  it('a pane that stopped while the backend was down banks its peak on its day, once', async () => {
    workflows = [cursorWorkflow('ana-b', 'proj')];
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();

    workflows = []; // archived while the backend was down
    at('2026-12-22');
    await restart();
    const banked = { '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } };
    expect(poller.getPollerUsage('ana-b')).toEqual(banked);
    expect(poller.getPollerUsage('ana')).toEqual({});
    await restart();
    expect(poller.getPollerUsage('ana-b')).toEqual(banked);
  });

  it('a restored peak whose name is now registered to another account stays with its owner', async () => {
    workflows = [cursorWorkflow('ana-b', 'proj')];
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();

    workflows = [cursorWorkflow('ana', 'b-proj')]; // the same name, ana's now
    await restart();
    panes.set('ana-b-proj-agent', 45);
    await poll();
    expect(poller.getPollerUsage('ana-b')['2026-12-20']).toMatchObject({ input: tokens(40), calls: 1 });
    expect(poller.getPollerUsage('ana')['2026-12-20']).toMatchObject({ input: tokens(45), calls: 0 });
  });

  it('a usage file from before this change still loads its banked days', async () => {
    const { writeFileSync } = await import('fs');
    poller.stopTmuxPoller();
    writeFileSync(process.env.TMUX_POLLER_USAGE_FILE!, JSON.stringify({ ana: { '2026-12-01': { completedTokens: 1234, calls: 2 } } }));
    vi.resetModules();
    poller = await import('./tmuxPoller');
    await poller.startTmuxPoller();
    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-01': { input: 1234, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 2 } });
  });

  it('a file with malformed pending peaks keeps its days and drops only those', async () => {
    const { writeFileSync } = await import('fs');
    poller.stopTmuxPoller();
    writeFileSync(process.env.TMUX_POLLER_USAGE_FILE!, JSON.stringify({
      ana: { '2026-12-01': { completedTokens: 10, calls: 1 } },
      '#panes': { 'ana-proj-agent': { owner: 'ana', lastContextPct: 'x', sessionPeakPct: 30, peakDate: '2026-12-02' } },
    }));
    vi.resetModules();
    poller = await import('./tmuxPoller');
    await poller.startTmuxPoller();
    expect(Object.keys(poller.getPollerUsage('ana'))).toEqual(['2026-12-01']);
  });
});

describe('two accounts\' panes on one session name (row 18; Devin on #2578)', () => {
  it('a second account registering the name books none of the pane to anyone: the first owner keeps the peak they reached', async () => {
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();
    // ana's `b-proj`, say on a box: the poller still reads the orchestrator's pane, ana-b's.
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana');
    panes.set('ana-b-proj-agent', 70);
    await poll();
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b'); // a relaunch doesn't lift it

    await poll();
    expect(poller.getPollerUsage('ana')).toEqual({});
    // Frozen at 40%, still pending: banked when the name is unregistered.
    expect(poller.getPollerUsage('ana-b')).toEqual({ '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 } });
    poller.unregisterPollerSession('ana-b-proj-agent');
    expect(poller.getPollerUsage('ana-b')).toEqual({ '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
  });

  it('unregistering a contested name clears it: the next registration books again', async () => {
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana');
    poller.unregisterPollerSession('ana-b-proj-agent');
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana');
    await poll();
    expect(poller.getPollerUsage('ana')['2026-12-20'].input).toBe(tokens(40));
  });

  it('the same owner\'s two workflows on one name keep the first registration\'s provider', async () => {
    const registry = await import('../providers/registry');
    (registry.PROVIDERS as Record<string, unknown>).gemini = { pollerConfig: { idlePattern: /ctx/, activityPatterns: [] } };
    // `proj-feature` (main, Cursor) and `proj`'s workstream `feature` (Gemini) are both ana-proj-feature-agent.
    workflows = [cursorWorkflow('ana', 'proj-feature'), { ...cursorWorkflow('ana', 'proj-feature'), provider: 'gemini' }];
    panes.set('ana-proj-feature-agent', 30);
    await restart();
    await poll();
    expect(poller.getPollerUsage('ana')['2026-12-20'].input).toBe(tokens(30));
  });
});

describe('a renamed pane keeps its estimate (Devin on #2578)', () => {
  it('a rename then a restart counts the live peak once, under the new name', async () => {
    panes.set('ana-proj-agent', 40);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.renamePollerSession('ana-proj-agent', 'ana-proj2-agent', 'ana');
    panes.delete('ana-proj-agent');
    panes.set('ana-proj2-agent', 40);
    workflows = [cursorWorkflow('ana', 'proj2')];
    await restart();
    await poll();

    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 } });
    poller.unregisterPollerSession('ana-proj2-agent');
    expect(poller.getPollerUsage('ana')['2026-12-20']).toMatchObject({ input: tokens(40), calls: 1 });
  });
});

describe('the usage file (Devin on #2578)', () => {
  it('is written owner-only, even over a file an older backend left world-readable', async () => {
    const fs = await import('fs');
    const file = process.env.TMUX_POLLER_USAGE_FILE!;
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    panes.set('ana-proj-agent', 40);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8'))).sort()).toEqual(['#panes', '#writer']);
  });

  it('new, then a rollback that banks the pane itself, then new again: the peak counts once', async () => {
    const fs = await import('fs');
    const file = process.env.TMUX_POLLER_USAGE_FILE!;
    panes.set('ana-proj-agent', 40);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller(); // new backend: the pending 40% under #panes

    // The older backend, as main before #2578 loads and persists: every key a
    // user, every key's entries copied. It sees the pane itself and banks it.
    const legacy: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf-8')))) legacy[k] = Object.fromEntries(Object.entries(v as object));
    legacy.ana = { '2026-12-20': { completedTokens: tokens(40), calls: 1 } };
    fs.writeFileSync(file, JSON.stringify(legacy));

    vi.resetModules();
    poller = await import('./tmuxPoller');
    await poller.startTmuxPoller(); // the project is archived: nothing registers
    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
    expect(Object.keys(poller.getPollerUsage('#panes'))).toEqual([]);
  });
});

describe('restart edge cases (Bugbot on #2578)', () => {
  it('a stop and start in one process keeps memory: a peak banked while stopped is counted once', async () => {
    panes.set('ana-proj-agent', 30);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller(); // persists the pending peak under #panes
    poller.unregisterPollerSession('ana-proj-agent'); // banks it, unpersisted
    await poller.startTmuxPoller();

    expect(poller.getPollerUsage('ana')).toEqual({ '2026-12-20': { input: tokens(30), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } });
  });

  it.each([
    ['ana-b\'s row first', ['ana-b', 'ana']],
    ['ana\'s row first', ['ana', 'ana-b']],
  ])('a colliding name\'s reloaded peak stays its owner\'s, counted once, whatever order the workflows come in (%s)', async (_, order) => {
    workflows = [cursorWorkflow('ana-b', 'proj')];
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();

    workflows = order.map(u => (u === 'ana' ? cursorWorkflow('ana', 'b-proj') : cursorWorkflow('ana-b', 'proj')));
    await restart();
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual({});
    expect(poller.getPollerUsage('ana-b')).toEqual({ '2026-12-20': { input: tokens(40), output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 } });
  });
});

describe('renames and contested names (Devin and Bugbot on #2578, round 3)', () => {
  const day = (input: number, calls: number) => ({ '2026-12-20': { input, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls } });

  it('renaming its pane out of a contested name lifts it, and the same context counts once', async () => {
    panes.set('ana-b-proj-agent', 40);
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    await poll();
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana'); // contested: frozen at 40%
    poller.renamePollerSession('ana-b-proj-agent', 'ana-b-proj2-agent', 'ana-b');
    panes.delete('ana-b-proj-agent');
    panes.set('ana-b-proj2-agent', 50);
    await poll();
    expect(poller.getPollerUsage('ana-b')).toEqual(day(tokens(50), 0));
    expect(poller.getPollerUsage('ana')).toEqual({});

    workflows = [cursorWorkflow('ana-b', 'proj2'), cursorWorkflow('ana', 'b-proj')];
    await restart();
    await poll();
    expect(poller.getPollerUsage('ana-b')).toEqual(day(tokens(50), 0));
  });

  it('a rename onto a name another account holds contests it: the pane\'s peak is frozen there, the other\'s stays theirs', async () => {
    panes.set('ana-old-agent', 40);
    panes.set('ana-new-agent', 10);
    poller.registerPollerSession('ana-old-agent', 'cursor', 'ana');
    await poll(); // ana's peak: 40%
    poller.registerPollerSession('ana-new-agent', 'cursor', 'bob');
    await poll(); // bob's: 10%, from a pane since gone
    poller.renamePollerSession('ana-old-agent', 'ana-new-agent', 'ana');
    panes.delete('ana-old-agent');
    panes.set('ana-new-agent', 60);
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 0));
    expect(poller.getPollerUsage('bob')).toEqual(day(tokens(10), 1));
  });

  it('a rename by an account that does not hold the name moves nothing', async () => {
    panes.set('ana-proj-agent', 40);
    poller.registerPollerSession('ana-proj-agent', 'cursor', 'ana');
    await poll();
    poller.renamePollerSession('ana-proj-agent', 'ana-proj2-agent', 'bob');
    await poll();
    poller.unregisterPollerSession('ana-proj-agent');
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 1));
    expect(poller.getPollerUsage('bob')).toEqual({});
  });

  it('a rename onto a name the same owner holds alone (a box project of theirs) carries the peak there: counted once (Devin on #2578)', async () => {
    panes.set('ana-draft-agent', 40);
    poller.registerPollerSession('ana-draft-agent', 'cursor', 'ana');
    poller.registerPollerSession('ana-release-agent', 'cursor', 'ana'); // the box project: no local pane yet
    await poll();
    poller.renamePollerSession('ana-draft-agent', 'ana-release-agent', 'ana');
    panes.delete('ana-draft-agent');
    panes.set('ana-release-agent', 40);
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 0));

    workflows = [cursorWorkflow('ana', 'release')];
    await restart();
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 0));
  });

  it('a rename onto the owner\'s own box-project name reads the pane with its own provider, and renaming back keeps it (Devin, Bugbot on #2578)', async () => {
    const registry = await import('../providers/registry');
    (registry.PROVIDERS as Record<string, unknown>).devin = { pollerConfig: { idlePattern: /ctx/, activityPatterns: [] } };
    panes.set('ana-draft-agent', 40);
    poller.registerPollerSession('ana-draft-agent', 'cursor', 'ana');
    poller.registerPollerSession('ana-release-agent', 'devin', 'ana'); // the box project: no context meter
    await poll();
    poller.renamePollerSession('ana-draft-agent', 'ana-release-agent', 'ana');
    panes.delete('ana-draft-agent');
    panes.set('ana-release-agent', 50);
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(50), 0));

    poller.renamePollerSession('ana-release-agent', 'ana-draft-agent', 'ana');
    panes.delete('ana-release-agent');
    panes.set('ana-draft-agent', 60);
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(60), 0));
  });

  it('a rename over the owner\'s own stale peak banks that one and continues the pane\'s: each counted once (Bugbot on #2578)', async () => {
    panes.set('ana-release-agent', 20);
    poller.registerPollerSession('ana-release-agent', 'cursor', 'ana');
    await poll(); // 20%, then that pane goes: not running, so no reading resets it
    const tmux = await import('./tmux');
    vi.mocked(tmux.isAgentRunning).mockImplementation(async (s: string) => panes.has(s));
    panes.delete('ana-release-agent');
    panes.set('ana-draft-agent', 40);
    poller.registerPollerSession('ana-draft-agent', 'cursor', 'ana');
    await poll();
    poller.renamePollerSession('ana-draft-agent', 'ana-release-agent', 'ana');
    panes.delete('ana-draft-agent');
    panes.set('ana-release-agent', 45);
    await poll();
    // The stale 20% banked (calls 1), the renamed pane pending at 45%.
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(20) + tokens(45), 1));
    vi.mocked(tmux.isAgentRunning).mockImplementation(async () => true);
  });

  it('a rename while a cold start awaits its workflows keeps the reloaded peak with its pane: counted once (Bugbot on #2578)', async () => {
    workflows = [cursorWorkflow('ana', 'draft')];
    panes.set('ana-draft-agent', 40);
    poller.registerPollerSession('ana-draft-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller();

    vi.resetModules();
    poller = await import('./tmuxPoller');
    let release: () => void = () => {};
    vi.mocked((await import('../db')).prisma.workflow.findMany).mockImplementationOnce((() => new Promise(r => { release = () => r(workflows as never); })) as never);
    const started = poller.startTmuxPoller(); // reloads the 40% peak, then waits on findMany
    poller.renamePollerSession('ana-draft-agent', 'ana-release-agent', 'ana', 'ana/draft#ws');
    panes.delete('ana-draft-agent');
    panes.set('ana-release-agent', 40);
    release(); // the list read before the rename: still `draft`
    await started;
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 0));
  });

  it('a start discarded while it awaited its workflows registers none of them (Bugbot on #2578)', async () => {
    poller.stopTmuxPoller();
    vi.resetModules();
    poller = await import('./tmuxPoller');
    let release: () => void = () => {};
    vi.mocked((await import('../db')).prisma.workflow.findMany).mockImplementationOnce((() => new Promise(r => { release = () => r([cursorWorkflow('ana', 'b-proj')] as never); })) as never);
    const started = poller.startTmuxPoller();
    poller.stopTmuxPoller(); // leadership lost while the query ran
    poller.registerPollerSession('ana-b-proj-agent', 'cursor', 'ana-b');
    release();
    await started;
    await poller.startTmuxPoller();
    panes.set('ana-b-proj-agent', 30);
    await poll();
    expect(poller.getPollerUsage('ana-b')).toEqual(day(tokens(30), 0));
  });

  it('a rename during a start moves only the renaming owner\'s workflow, not another account\'s on the same name (Devin, Bugbot on #2578)', async () => {
    workflows = [cursorWorkflow('ana-b', 'proj'), cursorWorkflow('ana', 'b-proj')]; // both ana-b-proj-agent
    poller.stopTmuxPoller();
    vi.resetModules();
    poller = await import('./tmuxPoller');
    let release: () => void = () => {};
    vi.mocked((await import('../db')).prisma.workflow.findMany).mockImplementationOnce((() => new Promise(r => { release = () => r(workflows as never); })) as never);
    const started = poller.startTmuxPoller();
    poller.renamePollerSession('ana-b-proj-agent', 'ana-b-release-agent', 'ana-b', 'ana-b/proj#ws');
    panes.set('ana-b-release-agent', 40);
    release();
    await started;
    await poll();
    panes.set('ana-b-release-agent', 70);
    await poll();
    expect(poller.getPollerUsage('ana-b')).toEqual(day(tokens(70), 0));
    expect(poller.getPollerUsage('ana')).toEqual({});
  });

  it('a start discarded after a rename, then the next one before the row update, still follows the pane: counted once (Bugbot on #2578)', async () => {
    workflows = [cursorWorkflow('ana', 'draft')];
    panes.set('ana-draft-agent', 40);
    poller.registerPollerSession('ana-draft-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller();
    vi.resetModules();
    poller = await import('./tmuxPoller');
    const findMany = vi.mocked((await import('../db')).prisma.workflow.findMany);
    let release: () => void = () => {};
    findMany.mockImplementationOnce((() => new Promise(r => { release = () => r(workflows as never); })) as never);
    const first = poller.startTmuxPoller();
    poller.renamePollerSession('ana-draft-agent', 'ana-release-agent', 'ana', 'ana/draft#ws');
    panes.delete('ana-draft-agent');
    panes.set('ana-release-agent', 40);
    poller.stopTmuxPoller(); // discarded mid-query
    release();
    await first;
    await poller.startTmuxPoller(); // the row still says `draft`
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40), 0));
  });

  it('a pane taking a name another of the owner\'s panes just left lands on its own pane after a start, not the other\'s (Bugbot on #2578)', async () => {
    // p1 (`release`) is renamed to `draft`; p2 (`notes`) then takes `release`.
    workflows = [cursorWorkflow('ana', 'release', 'p1'), cursorWorkflow('ana', 'notes', 'p2')];
    panes.set('ana-release-agent', 40);
    panes.set('ana-notes-agent', 10);
    poller.registerPollerSession('ana-release-agent', 'cursor', 'ana');
    poller.registerPollerSession('ana-notes-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller();
    vi.resetModules();
    poller = await import('./tmuxPoller'); // a cold start: peaks reloaded, nothing registered
    let release: () => void = () => {};
    vi.mocked((await import('../db')).prisma.workflow.findMany).mockImplementationOnce((() => new Promise(r => { release = () => r(workflows as never); })) as never);
    const started = poller.startTmuxPoller();
    poller.renamePollerSession('ana-release-agent', 'ana-draft-agent', 'ana', 'p1#ws');
    panes.delete('ana-release-agent');
    panes.set('ana-draft-agent', 40);
    poller.renamePollerSession('ana-notes-agent', 'ana-release-agent', 'ana', 'p2#ws');
    panes.delete('ana-notes-agent');
    panes.set('ana-release-agent', 10);
    release(); // rows read before the renames: `release` and `notes`
    await started;
    await poll();
    // Each pane's own peak, pending once: 40% at draft, 10% at release.
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40) + tokens(10), 0));
    poller.unregisterPollerSession('ana-draft-agent');
    poller.unregisterPollerSession('ana-release-agent');
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(40) + tokens(10), 2));
  });

  it('a workstream renamed twice while a start awaits its rows lands on its final name: counted once (Devin, Bugbot on #2578)', async () => {
    workflows = [cursorWorkflow('ana', 'proj', 'p1', 'draft')];
    panes.set('ana-proj-draft-agent', 40);
    poller.registerPollerSession('ana-proj-draft-agent', 'cursor', 'ana');
    await poll();
    poller.stopTmuxPoller();
    vi.resetModules();
    poller = await import('./tmuxPoller');
    let release: () => void = () => {};
    vi.mocked((await import('../db')).prisma.workflow.findMany).mockImplementationOnce((() => new Promise(r => { release = () => r(workflows as never); })) as never);
    const started = poller.startTmuxPoller();
    poller.renamePollerSession('ana-proj-draft-agent', 'ana-proj-review-agent', 'ana', 'p1#ws');
    poller.renamePollerSession('ana-proj-review-agent', 'ana-proj-final-agent', 'ana', 'p1#ws');
    panes.delete('ana-proj-draft-agent');
    panes.set('ana-proj-final-agent', 50);
    release(); // the row still reads `draft`
    await started;
    await poll();
    expect(poller.getPollerUsage('ana')).toEqual(day(tokens(50), 0));
  });
});
