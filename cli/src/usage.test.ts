import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, type ParsedArgs } from './args.js';
import type { Ctx } from './context.js';
import { credentialsPath, saveLogin } from './credentials.js';
import { run } from './main.js';
import type { BackgroundRequest } from './backgroundPost.js';
import { CliError } from './errors.js';
import { AWAITED_AT_START, REPORTED_AT_START, RUNTIME, countRequests, usageBearer, usageErrorFields, usageOptedOut, usageReport, usageReporter, type UsageReport } from './usage.js';

const HOST = 'https://termag.example.com/termag';
let home: string;
let requests: Array<{ url: string; auth: string | null; body: unknown }>;

function ctx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    env: { TERMAG_URL: HOST },
    home,
    hostname: 'mbp.local',
    interactive: false,
    out: () => {},
    err: () => {},
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    openBrowser: () => {},
    readFile: () => null,
    ...overrides,
  };
}

function signIn(): void {
  const later = new Date(Date.now() + 3600_000).toISOString();
  saveLogin(credentialsPath({}, home), HOST, {
    token: 'tmcli_device', accessToken: 'eyJ.access', accessTokenExpiresAt: later,
    deviceName: 'mbp', email: 'a@example.com', unixUsername: 'a', expiresAt: later, maxExpiresAt: later,
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'termag-usage-test-'));
  requests = [];
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('run reports usage', () => {
  it('reports a finished command by name, with its exit code, and nothing of its arguments', async () => {
    const reports: UsageReport[] = [];
    const code = await run(['whoami', '--json'], ctx({ env: { TERMAG_URL: HOST, CLAUDECODE: '1' } }), { report: async (_a, r) => { reports.push(r); } });
    expect(reports).toEqual([expect.objectContaining({ command: 'whoami', phase: 'finished', exitCode: code, interactive: false, claudeCode: true })]);
    expect(reports[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('marks every report as the Node CLI\'s, so a dashboard can tell it from the Go binary', async () => {
    expect(RUNTIME).toBe('node');
    const env = { TERMAG_URL: HOST };
    expect(usageReport({ env, interactive: true }, 'box list', { exitCode: 0, durationMs: 41.6 })).toEqual({
      command: 'box list', phase: 'finished', version: expect.any(String), exitCode: 0, durationMs: 42, interactive: true, claudeCode: false, runtime: 'node',
    });
    expect(usageReport({ env, interactive: false }, 'tui', null)).toEqual({
      command: 'tui', phase: 'started', version: expect.any(String), interactive: false, claudeCode: false, runtime: 'node',
    });
    const reports: UsageReport[] = [];
    await run(['whoami'], ctx(), { report: async (_a, r) => { reports.push(r); } });
    expect(reports).toEqual([expect.objectContaining({ command: 'whoami', runtime: 'node' })]);
  });

  it('reports nothing for help, the version or a command line that does not parse', async () => {
    const reports: UsageReport[] = [];
    const report = async (_a: ParsedArgs, r: UsageReport) => { reports.push(r); };
    for (const argv of [['--help'], ['--version'], ['box', 'list', '--nope'], ['nope']]) await run(argv, ctx(), { report });
    expect(reports).toEqual([]);
  });

  it('reports only commands the CLI has at start', () => {
    for (const command of REPORTED_AT_START) expect(COMMANDS).toHaveProperty([command]);
    for (const command of AWAITED_AT_START) expect(REPORTED_AT_START.has(command)).toBe(true);
  });

  it('reports every command that runs until Ctrl-C at start', () => {
    const untilCtrlC = Object.entries(COMMANDS).filter(([, spec]) => /until Ctrl-C/.test(spec.summary)).map(([name]) => name);
    expect(untilCtrlC).toEqual(expect.arrayContaining(['forward', 'events']));
    for (const command of untilCtrlC) expect(REPORTED_AT_START.has(command)).toBe(true);
  });

  it('sends logout\'s report before the sign-in is revoked', async () => {
    const order: string[] = [];
    await run(['logout'], ctx({ fetch: (async () => { order.push('logout'); return new Response(null, { status: 204 }); }) as typeof fetch }), {
      report: async (_a, r) => { await new Promise(resolve => setTimeout(resolve, 20)); order.push(`report:${r.phase}`); },
    });
    expect(order[0]).toBe('report:started');
  });
});

describe('usageReporter', () => {
  const args = { command: 'box list' } as ParsedArgs;
  const report: UsageReport = { command: 'box list', phase: 'finished', version: '1', exitCode: 0, durationMs: 5, interactive: true, claudeCode: false, runtime: 'node' };

  it('posts the report with the device sign-in', async () => {
    signIn();
    await usageReporter(ctx())(args, report);
    expect(requests).toEqual([{ url: `${HOST}/api/cli/v1/usage`, auth: 'Bearer eyJ.access', body: report }]);
  });

  it('sends nothing without a credential, and never throws', async () => {
    await expect(usageReporter(ctx())(args, report)).resolves.toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('swallows a failed request', async () => {
    signIn();
    const failing = ctx({ fetch: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch });
    await expect(usageReporter(failing)(args, report)).resolves.toBeUndefined();
  });

  it('sends nothing rather than refresh a lapsed access token', async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    saveLogin(credentialsPath({}, home), HOST, {
      token: 'tmcli_device', accessToken: 'eyJ.old', accessTokenExpiresAt: past,
      deviceName: 'mbp', email: 'a@example.com', unixUsername: 'a', expiresAt: past, maxExpiresAt: past,
    });
    await usageReporter(ctx())(args, report);
    expect(requests).toEqual([]);
  });

  it('refreshes a lapsed access token for a report at start', async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const later = new Date(Date.now() + 3600_000).toISOString();
    saveLogin(credentialsPath({}, home), HOST, {
      token: 'tmcli_device', accessToken: 'eyJ.old', accessTokenExpiresAt: past,
      deviceName: 'mbp', email: 'a@example.com', unixUsername: 'a', expiresAt: later, maxExpiresAt: later,
    });
    const refreshing = ctx({
      fetch: (async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (url.endsWith('/token')) {
          return Response.json({ accessToken: 'eyJ.new', accessTokenExpiresIn: 3600, expiresAt: later, maxExpiresAt: later });
        }
        requests.push({ url, auth: new Headers(init.headers).get('authorization'), body });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await usageReporter(refreshing)({ command: 'tui' } as ParsedArgs, { ...report, command: 'tui', phase: 'started', exitCode: undefined, durationMs: undefined });
    expect(requests).toEqual([expect.objectContaining({ url: `${HOST}/api/cli/v1/usage`, auth: 'Bearer eyJ.new' })]);
  });

  it('takes a good access token, else the box token only without a sign-in', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const good = { accessToken: 'eyJ.a', accessTokenExpiresAt: '2026-10-29T12:30:00Z' };
    const lapsing = { accessToken: 'eyJ.a', accessTokenExpiresAt: '2026-10-29T12:00:30Z' };
    expect(usageBearer(good, 'tmag_box', now)).toBe('eyJ.a');
    expect(usageBearer(lapsing, 'tmag_box', now)).toBeNull();
    expect(usageBearer(null, 'tmag_box', now)).toBe('tmag_box');
    expect(usageBearer(null, undefined, now)).toBeNull();
  });

  it('hands a finished report to the background when the run made no request', async () => {
    signIn();
    const sent: BackgroundRequest[] = [];
    await usageReporter(ctx({ postInBackground: (r) => { sent.push(r); } }), { requests: () => 0 })(args, report);
    expect(requests).toEqual([]);
    expect(sent).toEqual([{
      url: `${HOST}/api/cli/v1/usage`,
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer eyJ.access', 'Content-Type': 'application/json' }),
      body: JSON.stringify(report),
      timeoutMs: 1500,
    }]);
  });

  it('sends the report itself once the run has made a request', async () => {
    signIn();
    const sent: BackgroundRequest[] = [];
    await usageReporter(ctx({ postInBackground: (r) => { sent.push(r); } }), { requests: () => 1 })(args, report);
    expect(sent).toEqual([]);
    expect(requests).toEqual([{ url: `${HOST}/api/cli/v1/usage`, auth: 'Bearer eyJ.access', body: report }]);
  });

  it('keeps every report at start in this process, logout\'s included', async () => {
    signIn();
    const sent: BackgroundRequest[] = [];
    const reporter = usageReporter(ctx({ postInBackground: (r) => { sent.push(r); } }), { requests: () => 0 });
    for (const command of ['tui', 'logout']) {
      await reporter({ command } as ParsedArgs, { ...report, command, phase: 'started', exitCode: undefined, durationMs: undefined });
    }
    expect(sent).toEqual([]);
    expect(requests.map(r => (r.body as UsageReport).command)).toEqual(['tui', 'logout']);
  });

  it('hands nothing to the background without a credential, or when opted out', async () => {
    const sent: BackgroundRequest[] = [];
    await usageReporter(ctx({ postInBackground: (r) => { sent.push(r); } }), { requests: () => 0 })(args, report);
    signIn();
    const optedOut = ctx({ env: { TERMAG_URL: HOST, TERMAG_TELEMETRY: '0' }, postInBackground: (r) => { sent.push(r); } });
    await usageReporter(optedOut, { requests: () => 0 })(args, report);
    expect(sent).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('sends nothing when opted out', async () => {
    signIn();
    for (const env of [{ TERMAG_TELEMETRY: '0' }, { TERMAG_TELEMETRY: 'off' }, { DO_NOT_TRACK: '1' }]) {
      expect(usageOptedOut(env)).toBe(true);
      await usageReporter(ctx({ env: { TERMAG_URL: HOST, ...env } }))(args, report);
    }
    expect(requests).toEqual([]);
    expect(usageOptedOut({ DO_NOT_TRACK: '0' })).toBe(false);
  });
});

describe('countRequests', () => {
  it('counts what goes through ctx.fetch from then on, and passes it on', async () => {
    const c = ctx();
    const count = countRequests(c);
    expect(count()).toBe(0);
    await c.fetch(`${HOST}/api/cli/v1/whoami`, { method: 'GET', body: '{}' });
    await c.fetch(`${HOST}/api/cli/v1/boxes`, { method: 'GET', body: '{}' });
    expect(count()).toBe(2);
    expect(requests.map(r => r.url)).toEqual([`${HOST}/api/cli/v1/whoami`, `${HOST}/api/cli/v1/boxes`]);
  });
});

describe('a finished run reports which error it ended on', () => {
  const collect = () => {
    const reports: UsageReport[] = [];
    return { reports, report: async (_a: ParsedArgs, r: UsageReport) => { reports.push(r); } };
  };

  it('a space put the orchestrator refuses over quota: quota_exceeded and 413, never the message', async () => {
    signIn();
    const file = join(home, 'notes.txt');
    writeFileSync(file, 'hello');
    const { reports, report } = collect();
    const refusing = (async () => new Response(
      JSON.stringify({ error: `team is over its quota (2048 of 1024 bytes, history included) at ${file}`, code: 'quota_exceeded' }),
      { status: 413, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
    const code = await run(['space', 'put', file, 'team:notes.txt'], ctx({ fetch: refusing }), { report });
    // Exit 7 (refused, #2286) and the API's own code in the report, together.
    expect(code).toBe(7);
    expect(reports).toEqual([expect.objectContaining({ command: 'space put', phase: 'finished', exitCode: code, errorCode: 'quota_exceeded', httpStatus: 413 })]);
    expect(JSON.stringify(reports)).not.toContain('notes.txt');
  });

  it('a success carries neither', async () => {
    signIn();
    const { reports, report } = collect();
    const answering = (async () => new Response(
      JSON.stringify({ user: { email: 'a@example.com', unixUsername: 'a', displayName: 'A' }, credential: { kind: 'box', boxId: null } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
    expect(await run(['whoami'], ctx({ fetch: answering }), { report })).toBe(0);
    expect(reports[0]).not.toHaveProperty('errorCode');
    expect(reports[0]).not.toHaveProperty('httpStatus');
  });

  it('a local usage error: errorCode usage and no status', () => {
    expect(usageReport({ env: {}, interactive: false }, 'space put', { exitCode: 2, durationMs: 1, error: new CliError('usage', 'Give a file: /home/a/secret.txt') }))
      .toEqual(expect.objectContaining({ exitCode: 2, errorCode: 'usage' }));
    const r = usageReport({ env: {}, interactive: false }, 'space put', { exitCode: 2, durationMs: 1, error: new CliError('usage', 'x') });
    expect(r).not.toHaveProperty('httpStatus');
  });

  it('takes the CLI\'s own code when the answer named none, or one that is not a token', () => {
    expect(usageErrorFields(new CliError('not_found', 'No such space', 404, { error: 'No such space' }))).toEqual({ errorCode: 'not_found', httpStatus: 404 });
    expect(usageErrorFields(new CliError('failed', 'x', 500, { code: 'Bad Code /tmp/x' }))).toEqual({ errorCode: 'failed', httpStatus: 500 });
    expect(usageErrorFields(new CliError('not_found', 'x', 404, { code: 'file_not_found' }))).toEqual({ errorCode: 'file_not_found', httpStatus: 404 });
    expect(usageErrorFields(new CliError('failed', 'x', 429, { code: 'rate_limited' }))).toEqual({ errorCode: 'rate_limited', httpStatus: 429 });
    expect(usageErrorFields(new CliError('timeout', 'Timed out'))).toEqual({ errorCode: 'timeout' });
  });
});
