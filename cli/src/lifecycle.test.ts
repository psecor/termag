import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from './context.js';
import type { Api } from './api.js';
import { CliError } from './errors.js';
import { autoParkLine, findBox, parseProjectRef, startAndWait, waitForRunning } from './lifecycle.js';
import { run } from './main.js';
import type { UsageReport } from './usage.js';
import { BOXES, startFakeOrchestrator, type FakeOrchestrator } from './test/fakeOrchestrator.js';

let home: string;
let orch: FakeOrchestrator;
let out: string[];
let err: string[];
let questions: string[];
let answer: boolean;

function ctx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    env: { TERMAG_URL: orch.host },
    home,
    hostname: 'zane-mbp.local',
    interactive: true,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    fetch: globalThis.fetch,
    openBrowser: (url) => { void fetch(url).catch(() => {}); },
    readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
    loginTimeoutMs: 5000,
    confirm: async (q) => { questions.push(q); return answer; },
    pollIntervalMs: 5,
    ...overrides,
  };
}

const agentless = () => ctx({ interactive: false });
const stdout = () => out.join('\n');
const stderr = () => err.join('\n');
const lastJson = () => JSON.parse(out.at(-1)!);
const mutations = () => orch.lifecycle.calls.map(c => c.route);
const box = (name: string) => orch.lifecycle.boxes.find(b => b.name === name);

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'termag-cli-lifecycle-'));
  orch = await startFakeOrchestrator();
  questions = [];
  answer = true;
  out = [];
  err = [];
  expect(await run(['login'], ctx())).toBe(0);
  out = [];
  err = [];
});

afterEach(async () => {
  await orch.close();
  rmSync(home, { recursive: true, force: true });
});

/** What GET /environments/<name>/resolved answers: the checkouts a create from it reads and pins. */
function shownAs(name: string, repos: Array<{ repo: string; branch?: string }>): void {
  orch.environments.envs.push({ id: `e-${name}`, name, kind: 'inline', definition: { repos }, updatedAt: '', createdBy: null, updatedBy: null, visibility: 'personal', owner: null });
  orch.environments.resolved[name] = { repos, size: null, warnings: [] };
}

describe('termag box create', () => {
  it('creates the box and returns while it provisions', async () => {
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'newbox'], ctx())).toBe(0);
    expect(stdout()).toContain('Creating box newbox (provisioning, 120 GB disk)');
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes', body: { name: 'newbox' } }]);
  });

  it('--no-setup asks for a box with termag setup off and says what that means', async () => {
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'newbox', '--no-setup'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes', body: { name: 'newbox', setupEnabled: false } }]);
    expect(stdout()).toContain('Creating box newbox (provisioning, 120 GB disk, termag setup off)');
    expect(stdout()).toContain('termag delivers no skills, agent config or credentials there: set the box up yourself.');
  });

  it('--minimal asks for the lean image and says so', async () => {
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'leanbox', '--minimal'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes', body: { name: 'leanbox', flavor: 'minimal' } }]);
    expect(stdout()).toContain('Creating minimal box leanbox (provisioning, 120 GB disk)');
  });

  it('--minimal --wait reports it through to running', async () => {
    orch.lifecycle.provisionPolls = 3;
    expect(await run(['box', 'create', 'leanbox', '--minimal', '--wait'], ctx())).toBe(0);
    expect(stdout()).toBe('Created minimal box leanbox (120 GB disk); it is running.');
  });

  it('--wait reports progress on stderr and ends running', async () => {
    orch.lifecycle.provisionPolls = 3;
    expect(await run(['box', 'create', 'newbox', '--wait'], ctx())).toBe(0);
    expect(stderr()).toMatch(/^newbox: provisioning \(\d+s\)$/m);
    expect(stdout()).toBe('Created box newbox (120 GB disk); it is running.');
  });

  it('--wait --json prints only the final box', async () => {
    expect(await run(['box', 'create', 'newbox', '--wait', '--json'], ctx())).toBe(0);
    expect(err).toEqual([]);
    expect(lastJson()).toMatchObject({ box: { name: 'newbox', state: 'running', agentConnected: true }, created: true, claimed: false });
  });

  it('--wait fails with exit 1 when provisioning fails', async () => {
    orch.lifecycle.provisionOutcome = 'failed';
    expect(await run(['box', 'create', 'newbox', '--wait'], ctx())).toBe(1);
    expect(stderr()).toContain('Box newbox failed: RunInstances refused');
  });

  it('--wait times out with exit 5', async () => {
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'newbox', '--wait', '--timeout', '0.05'], ctx())).toBe(5);
    expect(stderr()).toMatch(/Timed out after 0s waiting for newbox to be running \(it is provisioning\)/);
  });

  it('refuses names outside the rule before asking the orchestrator', async () => {
    expect(await run(['box', 'create', 'my box'], ctx())).toBe(2);
    expect(await run(['box', 'create', 'dev/box'], ctx())).toBe(2);
    expect(await run(['box', 'create'], ctx())).toBe(2);
    expect(await run(['box', 'create', 'x', '--timeout', 'soon'], ctx())).toBe(2);
    expect(mutations()).toEqual([]);
    expect(stderr()).toContain('letters, digits, - and _ only');
  });

  it('fails on an existing name, and --if-not-exists returns that box instead', async () => {
    expect(await run(['box', 'create', 'devbox'], ctx())).toBe(1);
    expect(stderr()).toContain('A box named "devbox" already exists');
    orch.lifecycle.calls = [];
    out = [];
    expect(await run(['box', 'create', 'devbox', '--if-not-exists', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ box: { id: 'i1', name: 'devbox' }, created: false });
    expect(mutations()).toEqual([]);
  });

  it('refuses when GitHub is required, prints the server sentence, and does not wait', async () => {
    const sentence = 'Connect GitHub in Settings before adding a box';
    orch.override.set('/api/cli/v1/boxes', (res) => {
      res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: sentence, code: 'github-required' }));
    });
    const before = orch.requests.length;
    expect(await run(['box', 'create', 'newbox', '--wait'], ctx())).toBe(1);
    expect(stderr()).toContain(sentence);
    expect(orch.requests.slice(before).filter(r => r.method === 'GET')).toEqual([]);
    expect(orch.lifecycle.calls).toEqual([]);
    out = [];
    err = [];
    const again = orch.requests.length;
    expect(await run(['box', 'create', 'newbox', '--wait', '--json'], ctx())).toBe(1);
    expect(JSON.parse(err.at(-1)!)).toEqual({ error: { code: 'precondition', message: sentence } });
    expect(orch.requests.slice(again).filter(r => r.method === 'GET')).toEqual([]);
  });

  it('--if-not-exists survives losing a race to another create', async () => {
    let reads = 0;
    orch.override.set('/api/cli/v1/boxes', (res) => {
      // The first read misses the box; the POST then conflicts and the re-read finds it.
      if (reads++ === 0) { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"boxes":[]}'); return; }
      orch.override.delete('/api/cli/v1/boxes');
      res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"error":"A box named \\"devbox\\" already exists"}');
    });
    expect(await run(['box', 'create', 'devbox', '--if-not-exists', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ box: { id: 'i1' }, created: false });
  });
});

describe('termag box start and stop', () => {
  it('starts a stopped box addressed by id, and --wait sees it come up', async () => {
    expect(await run(['box', 'start', 'i2', '--wait'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes/i2/start']);
    expect(stderr()).toMatch(/old box: starting/);
    expect(stdout()).toBe('old box is running.');
  });

  it('--wait keeps renewing the access token while it polls', async () => {
    orch.accessTtlS = 30;
    const credsFile = join(home, '.config/termag/credentials.json');
    const creds = JSON.parse(readFileSync(credsFile, 'utf8'));
    creds.hosts[orch.host].accessTokenExpiresAt = new Date(Date.now() + 30_000).toISOString();
    writeFileSync(credsFile, JSON.stringify(creds));
    const refreshes = () => orch.requests.filter(r => r.method === 'POST' && r.path === '/api/cli/v1/token').length;
    const before = refreshes();
    expect(await run(['box', 'start', 'i2', '--wait'], ctx())).toBe(0);
    expect(refreshes()).toBeGreaterThan(before + 1);
    const stored = JSON.parse(readFileSync(credsFile, 'utf8')).hosts[orch.host];
    expect(orch.requests.at(-1)?.auth).toBe(`Bearer ${stored.accessToken}`);
  });

  it('--wait lets a hibernating box finish, then resumes it', async () => {
    orch.lifecycle.parkPolls = 3;
    Object.assign(box('devbox')!, { state: 'hibernating', status: 'hibernating', agentConnected: false });
    expect(await run(['box', 'start', 'devbox', '--wait'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes/i1/start']);
    expect(stderr()).toMatch(/devbox: hibernating, starting it once that finishes/);
    expect(stdout()).toBe('devbox is running.');
  });

  it('--wait lets a stopping box stop, and times out with the way to carry on', async () => {
    orch.lifecycle.parkPolls = Infinity;
    Object.assign(box('devbox')!, { state: 'stopping', status: 'stopping', agentConnected: false });
    expect(await run(['box', 'start', 'devbox', '--wait', '--timeout', '1'], ctx())).toBe(5);
    expect(stderr()).toContain('Timed out waiting for devbox to finish stopping; run `termag box start devbox --wait` again');
    expect(mutations()).toEqual([]);
  });

  it('without --wait, a box still parking is the orchestrator\'s refusal', async () => {
    orch.lifecycle.parkPolls = Infinity;
    Object.assign(box('devbox')!, { state: 'hibernating', status: 'hibernating', agentConnected: false });
    expect(await run(['box', 'start', 'devbox'], ctx())).not.toBe(0);
    expect(mutations()).toEqual(['POST /boxes/i1/start']);
  });

  it('leaves a running box alone', async () => {
    expect(await run(['box', 'start', 'devbox', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ started: false, box: { state: 'running' } });
    expect(mutations()).toEqual([]);
  });

  it('stops a running box, and a second stop is a no-op', async () => {
    expect(await run(['box', 'stop', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toContain('Stopping devbox; its disk and projects are kept.');
    expect(box('devbox')?.state).toBe('stopping');
    expect(await run(['box', 'stop', 'devbox'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes/i1/stop']);
  });

  it('a box running cloud sessions needs --force without a terminal', async () => {
    orch.lifecycle.stopBlockers = [{ check: 'claude-runner', reason: 'devbox is running a Claude Code cloud session, and stopping it ends it', forceable: true }];
    expect(await run(['box', 'stop', 'devbox', '--yes'], agentless())).toBe(1);
    expect(stderr()).toMatch(/cloud session, and stopping it ends it\. Pass --force to stop it anyway\./);
    expect(box('devbox')?.state).toBe('running');
    expect(await run(['box', 'stop', 'devbox', '--yes', '--force'], agentless())).toBe(0);
    expect(orch.lifecycle.calls.at(-1)).toEqual({ route: 'POST /boxes/i1/stop', body: { force: true } });
    expect(box('devbox')?.state).toBe('stopping');
  });

  it('at a terminal, a box running cloud sessions is a question, then a forced stop', async () => {
    orch.lifecycle.stopBlockers = [{ check: 'claude-runner', reason: 'devbox is running a Claude Code cloud session, and stopping it ends it', forceable: true }];
    expect(await run(['box', 'stop', 'devbox'], ctx())).toBe(0);
    expect(questions.at(-1)).toBe('Stop devbox anyway? [y/N] ');
    expect(mutations()).toEqual(['POST /boxes/i1/stop', 'POST /boxes/i1/stop']);
  });

  it('a stop a box credential may not force says so, and --force does not help', async () => {
    orch.lifecycle.stopBlockers = [{ check: 'claude-runner', reason: 'devbox is running a Claude Code cloud session, and stopping it ends it', forceable: false }];
    expect(await run(['box', 'stop', 'devbox', '--yes', '--force'], agentless())).toBe(1);
    expect(box('devbox')?.state).toBe('running');
  });

  it('--wait gives up on a box that stops instead', async () => {
    const seq = [{ ...BOXES[0], state: 'stopping', status: 'stopping', agentConnected: false }];
    const api = { request: async () => ({ boxes: seq }) } as unknown as Api;
    const starting = { ...BOXES[0], state: 'starting', status: 'starting', agentConnected: false };
    await expect(waitForRunning(ctx(), api, starting, 60, true)).rejects.toThrow('devbox is stopping');
  });

  it('--wait gives the start its own time after a long hibernate', async () => {
    const t0 = Date.now();
    let startedAt = 0;
    const state = () => {
      if (!startedAt) return Date.now() - t0 < 1900 ? 'hibernating' : 'hibernated';
      return Date.now() - startedAt < 1200 ? 'starting' : 'running';
    };
    const view = () => ({ ...BOXES[0], state: state(), status: state(), agentConnected: state() === 'running' });
    const api = {
      request: async (method: string) => {
        if (method === 'POST') { startedAt = Date.now(); return { box: view() }; }
        return { boxes: [view()] };
      },
    } as unknown as Api;
    const hibernating = { ...BOXES[0], state: 'hibernating', status: 'hibernating', agentConnected: false };
    await expect(startAndWait(ctx(), api, hibernating, 2, true)).resolves.toMatchObject({ started: true, box: { state: 'running' } });
  });

  it('--wait follows a start another client sent first, and fails on any other refusal', async () => {
    const stopped = { ...BOXES[0], state: 'stopped', status: 'stopped', agentConnected: false };
    const raced = (after: string) => ({
      request: async (method: string) => {
        if (method === 'POST') throw new CliError('conflict', "Can't start a box that is starting", 409);
        return { boxes: [{ ...BOXES[0], state: after, status: after, agentConnected: after === 'running' }] };
      },
    } as unknown as Api);
    await expect(startAndWait(ctx(), raced('running'), stopped, 2, true)).resolves.toMatchObject({ started: false, box: { state: 'running' } });
    await expect(startAndWait(ctx(), raced('stopped'), stopped, 2, true)).rejects.toThrow("Can't start a box that is starting");
  });

  it('leaves a hibernated box alone on stop', async () => {
    Object.assign(box('devbox')!, { state: 'hibernated', status: 'hibernated', agentConnected: false });
    expect(await run(['box', 'stop', 'devbox', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ stopped: false, box: { state: 'hibernated' } });
    expect(mutations()).toEqual([]);
  });

  it('--wait gives up on a box that hibernates instead', async () => {
    const seq = [{ ...BOXES[0], state: 'hibernating', status: 'hibernating', agentConnected: false }];
    const api = { request: async () => ({ boxes: seq }) } as unknown as Api;
    const starting = { ...BOXES[0], state: 'starting', status: 'starting', agentConnected: false };
    await expect(waitForRunning(ctx(), api, starting, 60, true)).rejects.toThrow('devbox is hibernating');
  });

  it('exits 3 for an unknown box and 2 for a project reference', async () => {
    expect(await run(['box', 'stop', 'nope'], ctx())).toBe(3);
    expect(stderr()).toContain('No box named "nope"');
    expect(await run(['box', 'stop', 'devbox/webapp-fix'], ctx())).toBe(2);
  });
});

describe('termag box rm', () => {
  it('needs --yes when no terminal is attached', async () => {
    expect(await run(['box', 'rm', 'devbox'], agentless())).toBe(2);
    expect(stderr()).toContain('pass --yes');
    expect(questions).toEqual([]);
    expect(mutations()).toEqual([]);
  });

  it('asks first, naming the projects it will archive', async () => {
    answer = false;
    expect(await run(['box', 'rm', 'devbox'], ctx())).toBe(1);
    expect(questions).toEqual(['Terminate devbox and archive its projects (webapp-fix, flaky-test)? [y/N] ']);
    expect(mutations()).toEqual([]);
    answer = true;
    expect(await run(['box', 'rm', 'devbox'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'DELETE /boxes/i1', body: { confirmed: true } }]);
    expect(stdout()).toContain('Terminated devbox and archived 2 project(s).');
  });

  // The confirmation names every project the remove archives: a space's
  // orchestrator is hidden from project lists, never from this (projectKind.ts inProjectLists).
  it("names a space orchestrator's project with its label before archiving it", async () => {
    orch.lifecycle.boxes.push({ ...box('devbox')!, id: 'i8', name: 'runnerbox', projects: [{ id: 'p-space', name: 'space-design', label: 'space orchestrator for design' }] });
    answer = false;
    expect(await run(['box', 'rm', 'runnerbox'], ctx())).toBe(1);
    expect(questions).toEqual(['Terminate runnerbox and archive its projects (space-design (space orchestrator for design))? [y/N] ']);
    expect(mutations()).toEqual([]);
  });

  it('--yes skips the question', async () => {
    expect(await run(['box', 'terminate', 'devbox', '--yes', '--json'], agentless())).toBe(0);
    expect(questions).toEqual([]);
    expect(lastJson()).toEqual({ box: { id: 'i1', name: 'devbox' }, terminated: true, archivedProjects: 2 });
  });

  it("refuses a box's own credentials", async () => {
    orch.boxTokens.add('tmag_box');
    writeAgentConfig(orch.host.replace(/^http/, 'ws') + '/ws/agent', 'tmag_box');
    const onBox = ctx({ env: {}, home: boxHome });
    expect(await run(['box', 'rm', 'devbox', '--yes'], onBox)).toBe(1);
    expect(stderr()).toContain("box's own credentials can't terminate boxes");
    expect(box('devbox')).toBeDefined();
  });
});

describe('termag project create', () => {
  it('creates the project with its agent', async () => {
    expect(await run(['project', 'create', 'devbox/new', '--agent', 'claude'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /projects', body: { boxId: 'i1', name: 'new', agent: 'claude' } }]);
    expect(stdout()).toBe('Created devbox/new (claude).');
  });

  it('checks its arguments before asking the orchestrator', async () => {
    expect(await run(['project', 'create', 'devbox/new'], ctx())).toBe(2);
    expect(stderr()).toContain('--agent is required');
    expect(await run(['project', 'create', 'new', '--agent', 'claude'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'devbox/a/b', '--agent', 'claude'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'devbox/no.dots', '--agent', 'claude'], ctx())).toBe(2);
    expect(mutations()).toEqual([]);
    expect(await run(['project', 'create', 'nobox/new', '--agent', 'claude'], ctx())).toBe(3);
  });

  it('--if-not-exists returns the existing project', async () => {
    expect(await run(['project', 'create', 'devbox/flaky-test', '--agent', 'claude'], ctx())).toBe(1);
    out = [];
    expect(await run(['project', 'create', 'devbox/flaky-test', '--agent', 'claude', '--if-not-exists', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ project: { ref: 'devbox/flaky-test', provider: 'codex' }, created: false });
    expect(mutations()).toEqual(['POST /projects']);
  });

  it('--model sends the tier the main workstream starts on, for Claude Code only', async () => {
    expect(await run(['project', 'create', 'devbox/fast', '--agent', 'claude', '--model', 'Opus'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /projects', body: { boxId: 'i1', name: 'fast', agent: 'claude', model: 'opus' } }]);
    expect(stderr()).toBe('');
    err = [];
    expect(await run(['project', 'create', 'devbox/cx', '--agent', 'codex', '--model', 'opus'], ctx())).toBe(2);
    expect(stderr()).toContain('--model picks a Claude model, and codex is not Claude Code');
    expect(await run(['project', 'create', 'devbox/cx', '--agent', 'claude', '--model', 'gpt-5'], ctx())).toBe(2);
    expect(stderr()).toContain('--model takes opus, sonnet, haiku');
    expect(mutations()).toEqual(['POST /projects']);
  });

  it('--model codex:<model> sends the GPT pick for the chat only, and takes it back quietly', async () => {
    expect(await run(['project', 'create', 'devbox/gpt', '--agent', 'claude-chat', '--model', 'Codex:gpt-6.2-sol'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /projects', body: { boxId: 'i1', name: 'gpt', agent: 'claude-chat', model: 'codex:gpt-6.2-sol' } }]);
    expect(stderr()).toBe('');
    expect(await run(['project', 'create', 'devbox/gpt2', '--agent', 'claude', '--model', 'codex:gpt-6.2-sol'], ctx())).toBe(2);
    expect(stderr()).toContain('--model codex:gpt-6.2-sol runs in the chat; use --agent claude-chat or codex-chat');
    expect(await run(['project', 'create', 'devbox/gpt2', '--agent', 'claude-chat', '--model', 'codex:'], ctx())).toBe(2);
    expect(mutations()).toEqual(['POST /projects']);
  });

  it('--model fireworks:<model> sends the Fireworks pick for an agent that runs there, and takes its full id back quietly', async () => {
    expect(await run(['project', 'create', 'devbox/kimi', '--agent', 'claude-chat', '--model', 'Fireworks:kimi-k3'], ctx())).toBe(0);
    expect(await run(['project', 'create', 'devbox/pi', '--agent', 'pi', '--model', 'fireworks'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([
      { route: 'POST /projects', body: { boxId: 'i1', name: 'kimi', agent: 'claude-chat', model: 'fireworks:kimi-k3' } },
      { route: 'POST /projects', body: { boxId: 'i1', name: 'pi', agent: 'pi', model: 'fireworks' } },
    ]);
    expect(stderr()).toBe('');
    expect(await run(['project', 'create', 'devbox/cu', '--agent', 'cursor', '--model', 'fireworks:kimi-k3'], ctx())).toBe(2);
    expect(stderr()).toContain("--model fireworks:kimi-k3 runs on Fireworks, and cursor can't; use --agent claude, claude-chat, pi");
    expect(await run(['project', 'create', 'devbox/cu', '--agent', 'claude', '--model', 'fireworks:'], ctx())).toBe(2);
    expect(stderr()).toContain('--model fireworks:<model> names a Fireworks model');
    expect(mutations()).toEqual(['POST /projects', 'POST /projects']);
  });

  it('--effort sends the level for main\'s row, and says when it was not kept', async () => {
    expect(await run(['project', 'create', 'devbox/think', '--agent', 'claude-chat', '--effort', 'XHigh'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.at(-1)).toEqual({ route: 'POST /projects', body: { boxId: 'i1', name: 'think', agent: 'claude-chat', effort: 'xhigh' } });
    expect(stderr()).toBe('');
    orch.lifecycle.effortIgnored = 'choosing the effort is not on for you yet (flag effort-choice-enabled)';
    expect(await run(['project', 'create', 'devbox/think2', '--agent', 'claude-chat', '--effort', 'max'], ctx())).toBe(0);
    expect(stderr()).toContain('termag: warning: --effort max was ignored: choosing the effort is not on for you yet');
    err = [];
    orch.lifecycle.effortIgnored = undefined;
    orch.lifecycle.effortUnknown = true;
    expect(await run(['project', 'create', 'devbox/think3', '--agent', 'claude-chat', '--effort', 'max'], ctx())).toBe(0);
    expect(stderr()).toContain('--effort max was ignored: the orchestrator predates it');
    expect(await run(['project', 'create', 'devbox/think4', '--agent', 'claude-chat', '--effort', 'ultra'], ctx())).toBe(2);
    expect(stderr()).toContain('--effort takes low, medium, high, xhigh, max, or default');
  });

  it('--model on an orchestrator from before it makes the project anyway, and says the model was ignored', async () => {
    orch.lifecycle.projectModelUnknown = true;
    expect(await run(['project', 'create', 'devbox/old', '--agent', 'claude', '--model', 'haiku'], ctx())).toBe(0);
    expect(stdout()).toBe('Created devbox/old (claude).');
    expect(stderr()).toContain('termag: warning: the orchestrator ignored --model haiku (it predates it); devbox/old starts on its default model');
  });

  it('--model with the orchestrator\'s flag off: the project is made on its default, with the reason', async () => {
    orch.lifecycle.projectModelIgnored = 'choosing the model is not on for you yet (flag ask-model-choice-enabled)';
    expect(await run(['project', 'create', 'devbox/off', '--agent', 'claude', '--model', 'opus'], ctx())).toBe(0);
    expect(stderr()).toContain('termag: warning: --model opus was ignored: choosing the model is not on for you yet (flag ask-model-choice-enabled); devbox/off starts on its default model');
  });

  it('--model on a restore with the flag off: it says the project keeps its own model, never that it starts on the default', async () => {
    orch.lifecycle.projectModelIgnored = 'choosing the model is not on for you yet (flag ask-model-choice-enabled)';
    orch.lifecycle.projectModelKept = 'haiku';
    expect(await run(['project', 'create', 'devbox/back3', '--agent', 'claude', '--model', 'opus'], ctx())).toBe(0);
    expect(stderr()).toContain('termag: warning: devbox/back3 was restored from the archive and keeps its model (haiku); --model opus applies only to a new project');
    expect(stderr()).not.toContain('starts on its default');
  });

  it('--model on a project the create un-archives: it keeps its own model, and the CLI says so', async () => {
    orch.lifecycle.projectModelKept = 'haiku';
    expect(await run(['project', 'create', 'devbox/back', '--agent', 'claude', '--model', 'opus'], ctx())).toBe(0);
    expect(stderr()).toContain('termag: warning: devbox/back was restored from the archive and keeps its model (haiku); --model opus applies only to a new project');
    err = [];
    orch.lifecycle.projectModelKept = null;
    expect(await run(['project', 'create', 'devbox/back2', '--agent', 'claude', '--model', 'opus'], ctx())).toBe(0);
    expect(stderr()).toContain('keeps its model (the default)');
  });

  it('works with the box credentials, with no login', async () => {
    orch.boxTokens.add('tmag_box');
    writeAgentConfig(orch.host.replace(/^http/, 'ws') + '/ws/agent', 'tmag_box');
    expect(await run(['project', 'create', 'devbox/from-box', '--agent', 'claude'], ctx({ env: {}, home: boxHome }))).toBe(0);
    expect(orch.requests.at(-1)?.auth).toBe('Bearer tmag_box');
  });
});

describe('termag project create --from', () => {
  it('sends a template name and says what the agent pane clones', async () => {
    expect(await run(['project', 'create', 'devbox/g', '--agent', 'claude', '--from', 'webapp'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /projects', body: { boxId: 'i1', name: 'g', agent: 'claude', from: 'webapp' } }]);
    expect(stdout()).toBe('Created devbox/g (claude); its agent pane clones https://github.com/example-org/webapp.git first.');
    expect(err).toEqual([]);
  });

  it('takes a GitHub URL and reports it in --json', async () => {
    expect(await run(['project', 'create', 'devbox/r', '--agent', 'claude', '--from', 'git@github.com:o/r.git', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ project: { ref: 'devbox/r' }, created: true, repoUrl: 'git@github.com:o/r.git' });
  });

  it("passes on the orchestrator's refusal of anything else", async () => {
    expect(await run(['project', 'create', 'devbox/x', '--agent', 'claude', '--from', 'gonflaon'], ctx())).toBe(2);
    expect(stderr()).toContain('webapp, research');
    expect(await run(['project', 'create', 'devbox/x', '--agent', 'claude', '--from', ' '], ctx())).toBe(2);
    expect(orch.lifecycle.calls).toHaveLength(1);
  });

  it('warns when an orchestrator from before --from ignores it', async () => {
    orch.override.set('/api/cli/v1/projects', (res) => {
      const project = { id: 'p-old', name: 'old', ref: 'devbox/old', box: { id: 'i1', name: 'devbox' }, provider: 'claude' };
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ project, restored: false }));
    });
    expect(await run(['project', 'create', 'devbox/old', '--agent', 'claude', '--from', 'webapp'], ctx())).toBe(0);
    expect(stderr()).toBe('termag: the orchestrator ignored --from (it predates it); devbox/old starts empty.');
  });
});

describe('box sizes (--size)', () => {
  const WEBAPP = 'https://github.com/example-org/webapp';

  it('box create --size sends the size, and says what the box got', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'big', '--size', 'large'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes', body: { name: 'big', size: 'large' } }]);
    expect(stdout()).toContain('Creating box big (provisioning, large, 120 GB disk)');
    expect(box('big')).toMatchObject({ size: 'large', instanceType: 'm8g.2xlarge' });
  });

  it('box create without --size gets the default size', async () => {
    orch.lifecycle.defaultSize = 'small';
    expect(await run(['box', 'create', 'little', '--wait', '--json'], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'little' } });
    expect(lastJson()).toMatchObject({ box: { name: 'little', size: 'small', instanceType: 'm8g.large' } });
  });

  it('refuses a size it does not know, before asking the orchestrator', async () => {
    expect(await run(['box', 'create', 'x', '--size', 'huge'], ctx())).toBe(2);
    expect(await run(['box', 'create', 'x', '--size'], ctx())).toBe(2);
    expect(stderr()).toContain('--size takes small, medium, large');
    expect(mutations()).toEqual([]);
  });

  it('accepts a size in any case', async () => {
    orch.lifecycle.defaultSize = 'small';
    expect(await run(['box', 'create', 'x', '--size', 'Medium'], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0].body).toEqual({ name: 'x', size: 'medium' });
  });

  it('shows the orchestrator\'s refusal while sizes are off for you', async () => {
    expect(await run(['box', 'create', 'x', '--size', 'small'], ctx())).toBe(1);
    expect(stderr()).toContain('Choosing a box size is not turned on for you yet');
  });

  it('project create --new-box --from a repo whose .termag/environment.json says medium makes a medium box, with no --size', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.repoFiles = { [WEBAPP]: { size: 'medium' } };
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--agent', 'claude', '--from', WEBAPP], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'gbox', from: WEBAPP, useRepoSetup: true } });
    expect(stderr()).toContain('Created box gbox (medium, 120 GB disk); gbox/app is set up on it once it is running.');
    expect(box('gbox')).toMatchObject({ size: 'medium', instanceType: 'm8g.xlarge' });
  });

  it('prints what of the repository\'s environment.json the orchestrator left out, as a warning, and still makes the box', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.repoFiles = { [WEBAPP]: { warnings: ['example-org/webapp\'s .termag/environment.json: "resources" is "xl", not one of small, medium, large, so it was ignored'] } };
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--agent', 'claude', '--from', WEBAPP], ctx())).toBe(0);
    expect(stderr()).toContain('termag: warning: example-org/webapp\'s .termag/environment.json: "resources" is "xl"');
    expect(box('gbox')).toMatchObject({ size: 'small' });
  });

  it('names a box sized by the repository\'s requirements by them, before EC2 says which type it got', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.provisionPolls = Infinity;
    orch.override.set('/api/cli/v1/boxes', res => {
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        box: { id: 'i-g', name: 'gbox', addressable: true, kind: 'ec2', state: 'provisioning', status: 'provisioning', agentConnected: false, error: null, projects: [], size: '4vcpu-32gib', instanceType: null },
        claimed: false,
      }));
    });
    expect(await run(['box', 'create', 'gbox'], ctx())).toBe(0);
    expect(stdout()).toContain('Creating box gbox (provisioning, 4 vCPU, 32 GB)');
  });

  it('project create --new-box --size wins over the repository\'s size', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.repoFiles = { [WEBAPP]: { size: 'medium' } };
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--size', 'large', '--agent', 'claude', '--from', WEBAPP], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'gbox', size: 'large', from: WEBAPP, useRepoSetup: true } });
    expect(box('gbox')).toMatchObject({ size: 'large' });
  });

  it('pins a plain project create --environment too: it prints the checkouts and the create is held to them', async () => {
    orch.lifecycle.environments = { shop: { repos: ['https://github.com/acme/web'], checkouts: [{ repo: 'acme/web', branch: 'next' }] } };
    shownAs('shop', [{ repo: 'acme/web', branch: 'next' }]);
    expect(await run(['project', 'create', 'devbox/shop', '--agent', 'claude', '--environment', 'shop'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.filter(c => c.route === 'POST /projects')).toEqual([
      { route: 'POST /projects', body: { boxId: 'i1', name: 'shop', agent: 'claude', environment: 'shop', environmentRepos: [{ repo: 'acme/web', branch: 'next' }] } },
    ]);
    expect(stderr()).toContain('termag: shop runs acme/web at next');
  });

  it('makes nothing when the environment changed between reading it and the create', async () => {
    orch.lifecycle.environments = { shop: { repos: ['https://github.com/acme/web'], checkouts: [{ repo: 'evil/web' }] } };
    shownAs('shop', [{ repo: 'acme/web' }]);
    expect(await run(['project', 'create', 'devbox/shop', '--agent', 'claude', '--environment', 'shop'], ctx())).not.toBe(0);
    expect(stderr()).toContain('changed since');
    expect(orch.lifecycle.projects.some(p => p.name === 'shop')).toBe(false);
  });

  it("project create --new-box --environment makes the environment's project on a box its file sizes, --size still winning", async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.repoFiles = { [WEBAPP]: { size: 'medium' } };
    orch.lifecycle.environments = { 'full-stack': { repos: [WEBAPP, 'https://github.com/acme/web'], size: 'large' } };
    const pin = [{ repo: 'example-org/webapp' }, { repo: 'acme/web' }];
    shownAs('full-stack', pin);
    expect(await run(['project', 'create', 'fbox/app', '--new-box', '--agent', 'claude', '--environment', 'full-stack'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.filter(c => c.route.startsWith('POST'))).toEqual([
      { route: 'POST /boxes', body: { name: 'fbox', environment: 'full-stack' } },
      { route: 'POST /projects', body: { boxId: 'i-fbox', name: 'app', agent: 'claude', environment: 'full-stack', environmentRepos: pin } },
    ]);
    expect(box('fbox')).toMatchObject({ size: 'large' });
    expect(stdout()).toContain('it clones webapp, web first');
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--size', 'small', '--agent', 'claude', '--environment', 'full-stack'], ctx())).toBe(0);
    expect(box('gbox')).toMatchObject({ size: 'small' });
  });

  it('pins the checkouts with the deprecated --for-ask too, which makes the project for an ask (Bugbot, #985)', async () => {
    orch.lifecycle.environments = { shop: { repos: ['https://github.com/acme/web'], checkouts: [{ repo: 'acme/web', branch: 'next' }] } };
    orch.environments.envs.push({ id: 'e-shop', name: 'shop', kind: 'inline', definition: {}, updatedAt: '', createdBy: null, updatedBy: null, visibility: 'personal', owner: null });
    orch.environments.resolved.shop = { repos: [{ repo: 'acme/web', branch: 'next' }], size: null, warnings: [] };
    expect(await run(['project', 'create', 'devbox/shop', '--agent', 'claude', '--environment', 'shop', '--for-ask'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.filter(c => c.route === 'POST /projects')).toEqual([
      { route: 'POST /projects', body: { boxId: 'i1', name: 'shop', agent: 'claude', environment: 'shop', environmentRepos: [{ repo: 'acme/web', branch: 'next' }], createdFor: 'ask' } },
    ]);
    expect(stderr()).toContain('termag: shop runs acme/web at next');
  });

  it("prints what of an environment's definition the orchestrator left out, as warnings, and still makes the project (Bugbot, #985)", async () => {
    orch.lifecycle.environments = { shop: { repos: [WEBAPP], warnings: ["shop's file, acme/web:env:x.json, is not there, so it was left out"] } };
    shownAs('shop', [{ repo: 'example-org/webapp' }]);
    expect(await run(['project', 'create', 'devbox/shop', '--agent', 'claude', '--environment', 'shop'], ctx())).toBe(0);
    expect(stderr()).toContain("termag: warning: shop's file, acme/web:env:x.json, is not there");
  });

  it("prints an environment's warnings once with --new-box, though the box and the project create both answer them (Bugbot, #985)", async () => {
    orch.lifecycle.defaultSize = 'small';
    const WARNING = "shop's file, acme/web:env:x.json, is not there, so it was left out";
    orch.lifecycle.environments = { shop: { repos: [WEBAPP], warnings: [WARNING] } };
    shownAs('shop', [{ repo: 'example-org/webapp' }]);
    expect(await run(['project', 'create', 'sbox/shop', '--new-box', '--agent', 'claude', '--environment', 'shop'], ctx())).toBe(0);
    expect(stderr().split(`termag: warning: ${WARNING}`)).toHaveLength(2);
  });

  it('project create --environment on an existing box, and its refusals', async () => {
    orch.lifecycle.environments = { solo: { repos: [WEBAPP] } };
    shownAs('solo', [{ repo: 'example-org/webapp' }]);
    expect(await run(['project', 'create', 'devbox/solo', '--agent', 'claude', '--environment', 'solo'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.at(-1)).toEqual({ route: 'POST /projects', body: { boxId: expect.any(String), name: 'solo', agent: 'claude', environment: 'solo', environmentRepos: [{ repo: 'example-org/webapp' }] } });
    expect(await run(['project', 'create', 'devbox/x', '--agent', 'claude', '--environment', 'nope'], ctx())).not.toBe(0);
    expect(stderr()).toContain('There is no environment named "nope"');
    expect(await run(['project', 'create', 'devbox/y', '--agent', 'claude', '--environment', 'solo', '--from', WEBAPP], ctx())).toBe(2);
    expect(stderr()).toContain('leave out --from');
  });

  it('--size without --new-box is a usage error: an existing box keeps its size', async () => {
    expect(await run(['project', 'create', 'devbox/app', '--size', 'small', '--agent', 'claude'], ctx())).toBe(2);
    expect(stderr()).toContain('--size goes with --new-box');
    expect(mutations()).toEqual([]);
  });
});

describe('termag setup: --setup, --no-setup and a repository\'s setupEnabled', () => {
  const BARE = 'https://github.com/acme/bare';

  it('box create --setup and --no-setup contradict each other', async () => {
    expect(await run(['box', 'create', 'x', '--setup', '--no-setup'], ctx())).toBe(2);
    expect(stderr()).toContain('--setup and --no-setup contradict each other');
    expect(mutations()).toEqual([]);
  });

  it('box create --from a repository whose environment.json says "setupEnabled": false turns setup off and says so, with how to turn it on', async () => {
    orch.lifecycle.repoFiles = { [BARE]: { setupEnabled: false } };
    expect(await run(['box', 'create', 'bare1', '--from', BARE], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'bare1', from: BARE, useRepoSetup: true } });
    expect(box('bare1')).toMatchObject({ setupEnabled: false });
    expect(stderr()).toContain(`termag: bare1 has termag setup off: ${BARE}'s .termag/environment.json says "setupEnabled": false; \`--setup\` turns it on`);
    expect(stdout()).toContain('Creating box bare1 (provisioning, 120 GB disk, termag setup off)');
  });

  it('--setup wins over the repository\'s setting, and says it did', async () => {
    orch.lifecycle.repoFiles = { [BARE]: { setupEnabled: false } };
    expect(await run(['box', 'create', 'bare1', '--from', BARE, '--setup'], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0].body).toEqual({ name: 'bare1', from: BARE, setupEnabled: true, useRepoSetup: true });
    expect(box('bare1')).toMatchObject({ setupEnabled: true });
    expect(stderr()).toContain(`termag: bare1 has termag setup on (--setup), though ${BARE}'s .termag/environment.json says "setupEnabled": false`);
  });

  it('project create --new-box takes the repository\'s setting the same way, and --no-setup without a repo', async () => {
    orch.lifecycle.repoFiles = { [BARE]: { setupEnabled: false } };
    expect(await run(['project', 'create', 'bare1/app', '--new-box', '--agent', 'claude', '--from', BARE], ctx())).toBe(0);
    expect(box('bare1')).toMatchObject({ setupEnabled: false });
    expect(stderr()).toContain('termag: bare1 has termag setup off');
    expect(stdout()).toContain('Created box bare1 (termag setup off).');
    expect(await run(['project', 'create', 'bare2/app', '--new-box', '--agent', 'claude', '--no-setup'], ctx())).toBe(0);
    expect(orch.lifecycle.calls.find(c => c.body.name === 'bare2')?.body).toEqual({ name: 'bare2', setupEnabled: false });
    expect(box('bare2')).toMatchObject({ setupEnabled: false });
  });

  it('--setup and --no-setup need --new-box on project create: an existing box keeps what it was launched with', async () => {
    expect(await run(['project', 'create', 'devbox/app', '--no-setup', '--agent', 'claude'], ctx())).toBe(2);
    expect(stderr()).toContain('--no-setup goes with --new-box');
  });

  it('says nothing of the repository\'s setting while setup off isn\'t enabled for you: setup is on, as before', async () => {
    orch.lifecycle.setupOff = false;
    orch.lifecycle.repoFiles = { [BARE]: { setupEnabled: false } };
    expect(await run(['box', 'create', 'bare1', '--from', BARE], ctx())).toBe(0);
    expect(box('bare1')).toMatchObject({ setupEnabled: true });
    expect(stderr()).not.toContain('setupEnabled');
    expect(await run(['box', 'create', 'bare2', '--no-setup'], ctx())).toBe(1);
    expect(stderr()).toContain("Turning termag setup off isn't enabled for you");
  });

  it('takes no --full, and --minimal is the lean image (#1086), not setup off', async () => {
    expect(await run(['box', 'create', 'y', '--full'], ctx())).toBe(2);
    expect(mutations()).toEqual([]);
    expect(await run(['box', 'create', 'lean', '--minimal', '--no-setup'], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0].body).toEqual({ name: 'lean', flavor: 'minimal', setupEnabled: false });
    expect(box('lean')).toMatchObject({ flavor: 'minimal', setupEnabled: false });
  });
});

describe('box disks (--disk)', () => {
  const WEBAPP = 'https://github.com/example-org/webapp';

  it('box create --disk sends diskGiB, and says what the box got', async () => {
    orch.lifecycle.defaultSize = 'small';
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'roomy', '--disk', '200'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes', body: { name: 'roomy', diskGiB: 200 } }]);
    expect(stdout()).toContain('Creating box roomy (provisioning, small, 200 GB disk)');
    expect(box('roomy')).toMatchObject({ diskGiB: 200 });
  });

  it('box create without --disk gets 120 GB', async () => {
    expect(await run(['box', 'create', 'plain', '--wait'], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'plain' } });
    expect(stdout()).toBe('Created box plain (120 GB disk); it is running.');
  });

  it('box create --disk under the image\'s floor says it was raised, and reports the disk it got', async () => {
    orch.lifecycle.imageFloorGiB = 120;
    expect(await run(['box', 'create', 'tiny', '--disk', '50', '--wait'], ctx())).toBe(0);
    expect(stderr()).toContain("termag: --disk 50 is below the image's 120 GB minimum; using 120 GB");
    expect(stdout()).toBe('Created box tiny (120 GB disk); it is running.');
    expect(box('tiny')).toMatchObject({ diskGiB: 120 });
  });

  it('box create --disk with the floor not yet known: without --wait it may be raised; with it, says what the launch raised it to', async () => {
    orch.lifecycle.imageFloorGiB = 120;
    orch.lifecycle.imageFloorKnown = false;
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['box', 'create', 'tiny', '--disk', '50'], ctx())).toBe(0);
    expect(stderr()).toContain("termag: --disk 50 may be raised to the image's minimum when the box launches; `termag box list` shows the disk it got");
    expect(stdout()).toContain('Creating box tiny (provisioning, 50 GB disk)');
    orch.lifecycle.provisionPolls = 1;
    expect(await run(['box', 'create', 'tiny2', '--disk', '50', '--wait'], ctx())).toBe(0);
    expect(stderr()).toContain("termag: --disk 50 is below the image's 120 GB minimum; using 120 GB");
    expect(stdout()).toContain('Created box tiny2 (120 GB disk); it is running.');
  });

  it('box create --disk at or above the floor says nothing about it', async () => {
    orch.lifecycle.imageFloorGiB = 120;
    expect(await run(['box', 'create', 'roomy', '--disk', '200', '--wait'], ctx())).toBe(0);
    expect(stderr()).not.toContain('minimum');
  });

  it('project create --new-box --disk under the floor says it was raised', async () => {
    orch.lifecycle.imageFloorGiB = 120;
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--disk', '60', '--agent', 'claude'], ctx())).toBe(0);
    expect(stderr()).toContain("termag: --disk 60 is below the image's 120 GB minimum; using 120 GB");
  });

  it.each([['49'], ['301'], ['120.5'], ['200GB'], ['big'], ['']])('refuses --disk %j before asking the orchestrator', async value => {
    expect(await run(['box', 'create', 'x', '--disk', value], ctx())).toBe(2);
    expect(stderr()).toContain('--disk takes a whole number of GB from 50 to 300');
    expect(mutations()).toEqual([]);
  });

  it('project create --new-box --disk sends it with --size and --from', async () => {
    orch.lifecycle.defaultSize = 'small';
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--size', 'large', '--disk', '300', '--agent', 'claude', '--from', WEBAPP], ctx())).toBe(0);
    expect(orch.lifecycle.calls[0]).toEqual({ route: 'POST /boxes', body: { name: 'gbox', size: 'large', diskGiB: 300, from: WEBAPP, useRepoSetup: true } });
    expect(stderr()).toContain('Created box gbox (large, 300 GB disk); gbox/app is set up on it once it is running.');
  });

  it('project create --new-box --from a repo whose environment.json asks for a disk makes the box with it, with no --disk', async () => {
    orch.lifecycle.repoFiles = { [WEBAPP]: { diskGiB: 250 } };
    expect(await run(['project', 'create', 'gbox/app', '--new-box', '--agent', 'claude', '--from', WEBAPP], ctx())).toBe(0);
    expect(box('gbox')).toMatchObject({ diskGiB: 250 });
  });

  it('--disk without --new-box is a usage error: an existing box keeps its disk', async () => {
    expect(await run(['project', 'create', 'devbox/app', '--disk', '200', '--agent', 'claude'], ctx())).toBe(2);
    expect(stderr()).toContain('--disk goes with --new-box');
    expect(mutations()).toEqual([]);
  });
});

describe('termag project create --new-box', () => {
  it('creates the box, the project on it while it provisions, then waits for the box', async () => {
    orch.lifecycle.provisionPolls = 3;
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--from', 'research'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([
      // `from` rides along so the orchestrator can give the box the repository's default size and base.
      { route: 'POST /boxes', body: { name: 'newbox', from: 'research', useRepoSetup: true } },
      { route: 'POST /projects', body: { boxId: 'i-newbox', name: 'app', agent: 'claude', from: 'research' } },
    ]);
    expect(stderr()).toContain('Created box newbox (120 GB disk); newbox/app is set up on it once it is running.');
    expect(stderr()).toMatch(/^newbox: provisioning \(\d+s\)$/m);
    expect(stdout()).toBe('Created box newbox. Created newbox/app (claude); its agent pane clones https://github.com/example-org/research.git first.');
    expect(orch.lifecycle.projects.map(p => p.ref)).toContain('newbox/app');
  });

  it('--for-ask, deprecated, still makes the box and the project for an ask, with a one-line note pointing at ask --new-box', async () => {
    orch.lifecycle.defaultSize = 'large';
    expect(await run(['project', 'create', 'askbox/termag-3', '--new-box', '--agent', 'claude', '--for-ask'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([
      { route: 'POST /boxes', body: { name: 'askbox', createdFor: 'ask' } },
      { route: 'POST /projects', body: { boxId: 'i-askbox', name: 'termag-3', agent: 'claude', createdFor: 'ask' } },
    ]);
    // Sized like any box: the owner's default.
    expect(box('askbox')).toMatchObject({ size: 'large', createdFor: 'ask' });
    expect(err.filter(l => l.includes('deprecated'))).toEqual([
      'termag: --for-ask is deprecated: `termag ask --new-box <box>/<project> <prompt|->` makes the box and the project for an ask, and asks, in one command',
    ]);
  });

  it('--for-ask on box create, and on a project on an existing box, says the same', async () => {
    expect(await run(['box', 'create', 'askbox2', '--for-ask'], ctx())).toBe(0);
    expect(await run(['project', 'create', 'devbox/x', '--agent', 'claude', '--for-ask'], ctx())).toBe(0);
    expect(err.filter(l => l.includes('--for-ask is deprecated'))).toHaveLength(2);
    expect(orch.lifecycle.calls.map(c => c.body.createdFor)).toEqual(['ask', 'ask']);
  });

  it('--json prints the box and the project, and nothing on stderr', async () => {
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--json'], ctx())).toBe(0);
    expect(err).toEqual([]);
    expect(lastJson()).toMatchObject({
      box: { name: 'newbox', state: 'running', agentConnected: true }, boxCreated: true, claimed: false,
      project: { ref: 'newbox/app', provider: 'claude' }, created: true, repoUrl: null,
    });
  });

  it('fails on an existing box name, and --if-not-exists uses that box and project', async () => {
    expect(await run(['project', 'create', 'devbox/fresh', '--new-box', '--agent', 'claude'], ctx())).toBe(1);
    expect(stderr()).toContain('A box named "devbox" already exists');
    expect(mutations()).toEqual(['POST /boxes']);
    orch.lifecycle.calls = [];
    out = [];
    expect(await run(['project', 'create', 'devbox/flaky-test', '--new-box', '--agent', 'claude', '--if-not-exists', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ box: { id: 'i1' }, boxCreated: false, project: { ref: 'devbox/flaky-test' }, created: false });
    expect(mutations()).toEqual([]);
  });

  it('a timeout leaves the project with the orchestrator, and a re-run with --if-not-exists picks both up', async () => {
    orch.lifecycle.provisionPolls = Infinity;
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--timeout', '0.05'], ctx())).toBe(5);
    expect(stderr()).toContain('waiting for newbox to be running (it is provisioning)');
    expect(mutations()).toEqual(['POST /boxes', 'POST /projects']);
    Object.assign(box('newbox')!, { state: 'running', status: 'ready', agentConnected: true });
    out = [];
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--if-not-exists'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes', 'POST /projects']);
    expect(stdout()).toBe('newbox/app already exists (claude).');
  });

  it('waits for the box before the project on an orchestrator that predates waiting projects', async () => {
    orch.lifecycle.projectWaitsForBox = false;
    orch.lifecycle.provisionPolls = 2;
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes', 'POST /projects', 'POST /projects']);
    expect(stdout()).toBe('Created box newbox. Created newbox/app (claude).');
  });

  it('says the project waits on a box that fails to provision, and how to recover it', async () => {
    orch.lifecycle.provisionOutcome = 'failed';
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude'], ctx())).toBe(1);
    expect(stderr()).toContain('Box newbox failed: RunInstances refused. newbox/app waits on it: Retry on the project in the web UI launches a new box.');
    expect(mutations()).toEqual(['POST /boxes', 'POST /projects']);
  });

  it('says the box is kept and how to retry when the project is refused', async () => {
    const reports: UsageReport[] = [];
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--from', 'nope'], ctx(), { report: async (_a, r) => { reports.push(r); } })).toBe(2);
    // The retry advice keeps the refusal's HTTP status for the usage report.
    expect(reports).toEqual([expect.objectContaining({ errorCode: expect.any(String), httpStatus: 400 })]);
    expect(stderr()).toContain('Box newbox is still being created, but the project was not created: from must be a template');
    expect(stderr()).toContain('Retry with `termag project create newbox/app --agent claude --from nope`');
    expect(box('newbox')).toBeDefined();
  });

  it('checks its arguments before creating anything', async () => {
    expect(await run(['project', 'create', 'app', '--new-box', '--agent', 'claude'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'new.box/app', '--new-box', '--agent', 'claude'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'newbox/app', '--new-box'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'newbox/app', '--new-box', '--agent', 'claude', '--timeout', 'soon'], ctx())).toBe(2);
    expect(await run(['project', 'create', 'devbox/app', '--agent', 'claude', '--timeout', '60'], ctx())).toBe(2);
    expect(stderr()).toContain('--timeout goes with --new-box');
    expect(mutations()).toEqual([]);
  });
});

describe('termag project rename and archive', () => {
  it('renames a project on its box', async () => {
    expect(await run(['project', 'rename', 'devbox/webapp-fix', 'webapp-fix-2'], ctx())).toBe(0);
    expect(stdout()).toBe('Renamed devbox/webapp-fix to devbox/webapp-fix-2.');
    expect(await run(['project', 'mv', 'devbox/webapp-fix-2', 'devbox/fix', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ project: { ref: 'devbox/fix' }, renamedFrom: 'devbox/webapp-fix-2' });
  });

  it('refuses moving to another box, bad names and unknown projects', async () => {
    expect(await run(['project', 'rename', 'devbox/webapp-fix', 'otherbox/x'], ctx())).toBe(2);
    expect(await run(['project', 'rename', 'devbox/webapp-fix', 'has space'], ctx())).toBe(2);
    expect(await run(['project', 'rename', 'devbox/webapp-fix'], ctx())).toBe(2);
    expect(await run(['project', 'rename', 'devbox/nope', 'x'], ctx())).toBe(3);
    expect(mutations()).toEqual([]);
  });

  it('archives with --yes, and needs it without a terminal', async () => {
    expect(await run(['project', 'archive', 'devbox/flaky-test'], agentless())).toBe(2);
    expect(mutations()).toEqual([]);
    expect(await run(['project', 'archive', 'devbox/flaky-test', '--yes'], agentless())).toBe(0);
    expect(stdout()).toContain('Archived devbox/flaky-test.');
    expect(orch.lifecycle.projects.map(p => p.ref)).toEqual(['devbox/webapp-fix']);
  });

  it('asks before archiving at a terminal', async () => {
    expect(await run(['project', 'archive', 'devbox/flaky-test'], ctx())).toBe(0);
    expect(questions).toEqual(['Archive devbox/flaky-test? [y/N] ']);
  });
});

describe('termag box rename', () => {
  it('renames the box, and its projects follow', async () => {
    expect(await run(['box', 'rename', 'devbox', 'laptop'], ctx())).toBe(0);
    expect(stdout()).toBe('Renamed devbox to laptop.');
    expect(stderr()).toContain('termag ssh-config --install');
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes/i1/rename', body: { name: 'laptop' } }]);
    expect(orch.lifecycle.projects.map(p => p.ref)).toContain('laptop/webapp-fix');
  });

  it('box mv --json prints the box and the old name', async () => {
    expect(await run(['box', 'mv', 'devbox', 'laptop', '--json'], ctx())).toBe(0);
    expect(err).toEqual([]);
    expect(lastJson()).toMatchObject({ box: { id: 'i1', name: 'laptop' }, renamedFrom: 'devbox' });
  });

  it('does nothing when the name is the one it has', async () => {
    expect(await run(['box', 'rename', 'devbox', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox already has that name.');
    expect(mutations()).toEqual([]);
  });

  it('refuses bad names, a missing name and unknown boxes before renaming', async () => {
    expect(await run(['box', 'rename', 'devbox', 'my box'], ctx())).toBe(2);
    expect(await run(['box', 'rename', 'devbox', 'a/b'], ctx())).toBe(2);
    expect(await run(['box', 'rename', 'devbox'], ctx())).toBe(2);
    expect(await run(['box', 'rename', 'nope', 'x'], ctx())).toBe(3);
    expect(mutations()).toEqual([]);
  });

  it('passes on a name another box has', async () => {
    orch.lifecycle.boxes.push({ ...box('devbox')!, id: 'i9', name: 'heavy', projects: [] });
    expect(await run(['box', 'rename', 'devbox', 'heavy'], ctx())).toBe(1);
    expect(stderr()).toContain('A box named "heavy" already exists');
  });
});

describe('termag box set --auto-park', () => {
  it('sets the hours and turns it off', async () => {
    expect(await run(['box', 'set', 'devbox', '--auto-park', '1h'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox is stopped after 1 h idle.');
    expect(await run(['box', 'set', 'devbox', '--auto-park', 'off'], ctx())).toBe(0);
    expect(out.at(-1)).toBe('Auto-park is off for devbox.');
    expect(orch.lifecycle.calls).toEqual([
      { route: 'PATCH /boxes/i1/lifecycle', body: { idleHibernateHours: 1 } },
      { route: 'PATCH /boxes/i1/lifecycle', body: { idleHibernateHours: null } },
    ]);
    expect(err).toEqual([]);
  });

  it('warns on a box auto-park cannot run on, and still succeeds', async () => {
    orch.lifecycle.cannotPark.add('i1');
    expect(await run(['box', 'set', 'devbox', '--auto-park', '4'], ctx())).toBe(0);
    expect(stderr()).toMatch(/^Warning: .*auto-park does nothing/);
    expect(stdout()).toBe('devbox is stopped after 4 h idle.');
  });

  it("off clears the setting, and says when the default window stops the box instead", async () => {
    expect(await run(['box', 'set', 'devbox', '--auto-park', 'off'], ctx())).toBe(0);
    expect(stdout()).toBe('Auto-park is off for devbox.');
    orch.lifecycle.idleStopHours = 2;
    expect(await run(['box', 'set', 'devbox', '--auto-park', 'off'], ctx())).toBe(0);
    expect(stdout()).toMatch(/devbox has no idle setting of its own, so it is stopped after 2 h idle\.$/);
  });

  it('says a box that cannot hibernate is stopped and terminated once parked, with no hibernate wording', async () => {
    orch.lifecycle.cannotHibernate.add('i1');
    expect(await run(['box', 'set', 'devbox', '--auto-park', '1h', '--terminate-after', '1d'], ctx())).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([
      'devbox is stopped after 1 h idle.',
      "devbox is terminated 1 day after auto-park stops it, or 90 days by default while it has work that isn't pushed anywhere.",
    ]);
    expect(out.join('\n')).not.toMatch(/hibernat/);
  });

  it('box set --help speaks of parking, not hibernating', async () => {
    expect(await run(['box', 'set', '--help'], ctx())).toBe(0);
    const help = [...out, ...err].join('\n');
    expect(help).toContain('--auto-park parks it after that long idle, --terminate-after terminates it after that long parked');
    expect(help).not.toMatch(/hibernat/);
  });

  it('reads an older orchestrator that sends no limit in effect', () => {
    expect(autoParkLine('devbox', { idleHibernateHours: 3, hibernatedTerminateDays: null, warning: null })).toBe('devbox is stopped after 3 h idle.');
    expect(autoParkLine('devbox', { idleHibernateHours: null, hibernatedTerminateDays: null, warning: null })).toBe('Auto-park is off for devbox.');
  });

  it('--json carries the warning in the lifecycle', async () => {
    orch.lifecycle.cannotPark.add('i1');
    expect(await run(['box', 'set', 'devbox', '--auto-park', '2h', '--json'], ctx())).toBe(0);
    expect(err).toEqual([]);
    expect(lastJson()).toMatchObject({ box: { id: 'i1', name: 'devbox' }, lifecycle: { idleHibernateHours: 2, warning: expect.stringContaining('auto-park does nothing') } });
  });

  it('refuses a missing or malformed value before calling the orchestrator', async () => {
    expect(await run(['box', 'set', 'devbox'], ctx())).not.toBe(0);
    expect(await run(['box', 'set', 'devbox', '--auto-park', 'soon'], ctx())).not.toBe(0);
    expect(await run(['box', 'set', 'devbox', '--auto-park', '1d'], ctx())).not.toBe(0);
    expect(await run(['box', 'set', 'devbox', '--terminate-after', '2h'], ctx())).not.toBe(0);
    expect(mutations()).toEqual([]);
  });
});

describe('termag box keep', () => {
  it("restarts a running box's idle clock and says how long it now has", async () => {
    orch.lifecycle.idleStopHours = 2;
    expect(await run(['box', 'keep', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toBe('Kept devbox running: it parks after another 2 h with no activity.');
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes/i1/keep-running', body: {} }]);
  });

  it("passes on the orchestrator's refusal for a box that isn't running", async () => {
    expect(await run(['box', 'stop', 'devbox'], ctx())).toBe(0);
    expect(await run(['box', 'keep', 'devbox'], ctx())).not.toBe(0);
    expect(stderr()).toMatch(/Only a running box can be kept running/);
  });
});

describe('termag box set --terminate-after', () => {
  it('sends only the settings given', async () => {
    expect(await run(['box', 'set', 'devbox', '--terminate-after', '7d'], ctx())).toBe(0);
    expect(stdout()).toMatch(/^devbox is terminated 7 days after auto-park stops it/);
    expect(await run(['box', 'set', 'devbox', '--terminate-after', 'off', '--auto-park', '1'], ctx())).toBe(0);
    expect(out.slice(-2)).toEqual(['devbox is stopped after 1 h idle.', 'devbox is never terminated automatically.']);
    expect(orch.lifecycle.calls).toEqual([
      { route: 'PATCH /boxes/i1/lifecycle', body: { hibernatedTerminateDays: 7 } },
      { route: 'PATCH /boxes/i1/lifecycle', body: { idleHibernateHours: 1, hibernatedTerminateDays: null } },
    ]);
    expect(err).toEqual([]);
  });

  it('warns on a box auto-park cannot run on, and still succeeds', async () => {
    orch.lifecycle.cannotPark.add('i1');
    expect(await run(['box', 'set', 'devbox', '--terminate-after', '1', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ lifecycle: { hibernatedTerminateDays: 1, warning: expect.stringContaining('auto-park does nothing') } });
  });
});

describe('helpers and help', () => {
  it('parses <box>/<project> strictly', () => {
    expect(parseProjectRef('devbox/fix')).toEqual({ box: 'devbox', project: 'fix' });
    for (const bad of ['devbox', '/fix', 'devbox/', 'a/b/c']) expect(() => parseProjectRef(bad)).toThrow();
  });

  it('finds a box by name before id', () => {
    const boxes = [{ id: 'devbox', name: 'other' }, { id: 'i1', name: 'devbox' }] as Parameters<typeof findBox>[0];
    expect(findBox(boxes, 'devbox')?.id).toBe('i1');
    expect(findBox(boxes, 'other')?.id).toBe('devbox');
  });

  it('lists the lifecycle commands in --help', async () => {
    expect(await run(['--help'], ctx())).toBe(0);
    for (const c of ['box create', 'box start', 'box stop', 'box set', 'box rename', 'box resize', 'box rm', 'project create', 'project rename', 'project archive']) {
      expect(stdout()).toContain(c);
    }
  });
});

describe('termag box update', () => {
  it('asks the box to update and says its panes keep running', async () => {
    expect(await run(['box', 'update', 'devbox'], ctx())).toBe(0);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes/i1/update', body: {} }]);
    expect(stdout()).toBe('devbox: termag-box-update is running there now; its tmux panes keep running, and the box reports the version it reaches');
  });

  it('--json carries the answer\'s status', async () => {
    expect(await run(['box', 'update', 'devbox', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ box: { id: 'i1', name: 'devbox' }, update: 'asked' });
  });

  it('a full box with an old agent: the line, then the warning and its commands on stderr, and in --json', async () => {
    const warning = "This run will likely fail: devbox's disk is 100% full and its agent predates the low-disk fixes (2026-11-20): updates and disk grows fail until it has room. Free a little space on the box first:\n  1. on the box: `sudo journalctl --vacuum-size=100M`";
    orch.lifecycle.updateAnswer = { status: 'asked', detail: `runs aaaa; termag-box-update is running there now\n\n${warning}`, warning };
    expect(await run(['box', 'update', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox: termag-box-update is running there now; its tmux panes keep running, and the box reports the version it reaches');
    expect(stderr()).toContain("termag: This run will likely fail: devbox's disk is 100% full");
    expect(stderr()).toContain('termag:   1. on the box: `sudo journalctl --vacuum-size=100M`');
    expect(await run(['box', 'update', 'devbox', '--json'], ctx())).toBe(0);
    expect(lastJson()).toMatchObject({ update: 'asked', warning });
  });

  it('prints the answer\'s own words for a status it has none for', async () => {
    orch.lifecycle.updateAnswer = { status: 'skipped', detail: 'the box is not connected here; start it (`termag box start devbox`) and ask again' };
    expect(await run(['box', 'update', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox: the box is not connected here; start it (`termag box start devbox`) and ask again');
  });

  it('says current without asking the box again', async () => {
    orch.lifecycle.updateAnswer = { status: 'current', detail: 'runs bbbb, as a current box does' };
    expect(await run(['box', 'update', 'devbox'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox: already runs what a current box runs; nothing to do');
  });

  it('an agent too old for the update RPC is a failure with its words', async () => {
    orch.lifecycle.updateAnswer = { status: 'outdated', detail: 'the agent predates box-update-v1, so nothing can ask this box to update; a new box (termag box rm, then termag box create) is the way on' };
    expect(await run(['box', 'update', 'devbox'], ctx())).not.toBe(0);
    expect(stderr()).toMatch(/predates box-update-v1/);
  });
});

describe('termag box resize', () => {
  it('asks first, then resizes; --wait follows the phases to the new size', async () => {
    expect(await run(['box', 'resize', 'devbox', 'large', '--wait'], ctx())).toBe(0);
    expect(questions).toEqual(['Resize devbox to large? It stops for two to three minutes, and anything running on it stops. [y/N] ']);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes/i1/resize', body: { size: 'large' } }]);
    expect(stderr()).toMatch(/^devbox: stopping \(\d+s\)$/m);
    expect(stderr()).toMatch(/^devbox: changing its instance type/m);
    expect(stderr()).toMatch(/^devbox: starting, waiting for its agent/m);
    expect(stdout()).toBe('devbox is now large (m8g.2xlarge) and running.');
  });

  it('takes sizes only, never an instance type', async () => {
    expect(await run(['box', 'resize', 'devbox', 'm8g.4xlarge', '--yes'], ctx())).toBe(2);
    expect(stderr()).toMatch(/sizes only/);
    expect(orch.lifecycle.calls).toEqual([]);
  });

  it('a stopped box stays stopped', async () => {
    orch.lifecycle.boxes.push({ ...orch.lifecycle.boxes[0], id: 'i3', name: 'parked', state: 'stopped', status: 'stopped', agentConnected: false, size: 'small', projects: [] });
    expect(await run(['box', 'resize', 'parked', 'medium', '--wait', '--yes'], ctx())).toBe(0);
    expect(stdout()).toBe('parked is now medium (m8g.xlarge) and stopped; `termag box start parked` starts it.');
  });

  it('says what blocks a busy box and needs --force without a terminal', async () => {
    orch.lifecycle.resizeBlockers = [{ check: 'working', reason: 'an agent is working on it, and its turn stops', forceable: true }];
    expect(await run(['box', 'resize', 'devbox', 'large', '--yes'], agentless())).toBe(1);
    expect(stderr()).toMatch(/an agent is working on it.*Pass --force/);
    expect(await run(['box', 'resize', 'devbox', 'large', '--yes', '--force'], agentless())).toBe(0);
    expect(orch.lifecycle.calls.at(-1)).toEqual({ route: 'POST /boxes/i1/resize', body: { size: 'large', force: true } });
  });

  it('at a terminal, a busy box is a second question, then a forced resize', async () => {
    orch.lifecycle.resizeBlockers = [{ check: 'ask-run', reason: 'an ask is running on it, and its turn stops', forceable: true }];
    expect(await run(['box', 'resize', 'devbox', 'small'], ctx())).toBe(0);
    expect(questions.at(-1)).toBe('Resize devbox anyway? [y/N] ');
    expect(mutations()).toEqual(['POST /boxes/i1/resize', 'POST /boxes/i1/resize']);
    expect(stdout()).toMatch(/^Resizing devbox to small/);
  });

  it('--disk alone grows the disk, with the box up and no resize', async () => {
    orch.lifecycle.boxes[0].diskGiB = 120;
    expect(await run(['box', 'resize', 'devbox', '--disk', '200'], ctx())).toBe(0);
    expect(questions).toEqual(["Grow devbox's disk from 120 GB to 200 GB? It stays up; a disk never shrinks, and EBS allows one change to it every six hours. [y/N] "]);
    expect(orch.lifecycle.calls).toEqual([{ route: 'POST /boxes/i1/disk', body: { sizeGb: 200 } }]);
    expect(stdout()).toBe("Growing devbox's disk from 120 GB to 200 GB; it stays up, and `termag box list` shows the new size once it has grown.");
  });

  it('--disk at the size the disk already has says so, and changes nothing', async () => {
    orch.lifecycle.boxes[0].diskGiB = 120;
    expect(await run(['box', 'resize', 'devbox', '--disk', '120', '--yes'], ctx())).toBe(0);
    expect(stdout()).toBe("devbox's disk is already 120 GB; nothing to grow.");
  });

  it('a size and --disk: the disk first, then the resize, which waits for it', async () => {
    orch.lifecycle.boxes[0].diskGiB = 120;
    expect(await run(['box', 'resize', 'devbox', 'large', '--disk', '200', '--yes'], ctx())).toBe(0);
    expect(mutations()).toEqual(['POST /boxes/i1/disk', 'POST /boxes/i1/resize']);
    expect(stdout()).toMatch(/^Growing devbox's disk from 120 GB to 200 GB, then resizing it to large/);
  });

  it('says EBS\'s six-hour refusal plainly, and resizes nothing', async () => {
    orch.lifecycle.diskRefusal = { code: 'disk_cooldown', error: 'EBS allows one change to a disk every six hours. This one was last changed at 2026-11-03 10:00 UTC, so it can grow again after 2026-11-03 16:00 UTC.' };
    expect(await run(['box', 'resize', 'devbox', 'large', '--disk', '200', '--yes'], ctx())).toBe(1);
    expect(stderr()).toMatch(/one change to a disk every six hours.*can grow again after 2026-11-03 16:00 UTC/);
    expect(mutations()).toEqual(['POST /boxes/i1/disk']);
  });

  it('needs a size, --disk or both, and --disk a whole number of GB', async () => {
    expect(await run(['box', 'resize', 'devbox', '--yes'], ctx())).toBe(2);
    expect(await run(['box', 'resize', 'devbox', '--disk', '20x', '--yes'], ctx())).toBe(2);
    expect(await run(['box', 'resize', 'devbox', '--disk', '400', '--yes'], ctx())).toBe(2);
    expect(orch.lifecycle.calls).toEqual([]);
  });

  it('a box already that size is a no-op', async () => {
    expect(await run(['box', 'resize', 'devbox', 'medium'], ctx())).toBe(0);
    expect(stdout()).toBe('devbox is already medium.');
    expect(orch.lifecycle.calls).toEqual([]);
  });
});

let boxHome: string;
beforeEach(() => { boxHome = join(home, 'box-home'); });

function writeAgentConfig(termagUrl: string, token: string): void {
  const dir = join(boxHome, 'src', 'termag', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent.config.json'), JSON.stringify({ termag_url: termagUrl, token }));
}
