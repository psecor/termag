import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from './context.js';
import { run } from './main.js';
import { findSessions } from './send.js';
import { startFakeOrchestrator, type FakeOrchestrator } from './test/fakeOrchestrator.js';

// `termag send` against the fake orchestrator.
let home: string;
let orch: FakeOrchestrator;
let out: string[];
let err: string[];

const SESSION_ENV = () => ({ TERMAG_URL: orch.host, TERMAG_PROJECT_ID: 'p1', TERMAG_WORKSTREAM: 'main' });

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
    pollIntervalMs: 5,
    readStdin: async () => 'Is #2133 ready?\nIt has a migration.\n',
    ...overrides,
  };
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'termag-cli-send-'));
  orch = await startFakeOrchestrator();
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

describe('termag send', () => {
  it('sends from the session it runs in, with an id of its own, and says what the session did', async () => {
    expect(await run(['send', 'termag-23/desktop', 'Is it ready?'], ctx({ env: SESSION_ENV() }))).toBe(0);
    const [{ body }] = orch.send.posts;
    expect(body).toEqual({ id: expect.stringMatching(/^[a-z0-9]{24}$/), target: 'termag-23/desktop', text: 'Is it ready?', sender: { projectId: 'p1', workstream: 'main' } });
    expect(out).toEqual([
      `Sent message ${body.id as string} to termag-23/desktop@main ("Desktop work"): it started a turn.`,
      `A reply comes back as a message to ws:wsender00001 with --re ${body.id as string}.`,
    ]);
  });

  it('passes each option', async () => {
    expect(await run(['send', 'ws:wtarget00001', 'FYI', '--no-reply', '--re', 'abc12345', '--from', 'Termy', '--reply-to', 'box/p@w', '--no-wake'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(orch.send.posts[0].body).toMatchObject({ reply: false, re: 'abc12345', from: 'Termy', replyTo: 'box/p@w', wake: false });
  });

  it('reads the text from stdin', async () => {
    expect(await run(['send', 'self', '-'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(orch.send.posts[0].body.text).toBe('Is #2133 ready?\nIt has a migration.\n');
  });

  it('from a laptop, says there is no reply address without --reply-to', async () => {
    expect(await run(['send', 'ws:wtarget00001', 'Q?'], ctx())).toBe(0);
    expect(orch.send.posts[0].body.sender).toBeUndefined();
    expect(err.join('\n')).toContain('no reply address');
    err = [];
    expect(await run(['send', 'ws:wtarget00001', 'FYI', '--no-reply'], ctx())).toBe(0);
    expect(err).toEqual([]);
  });

  it('says where it went in the session', async () => {
    orch.send.outcome = 'held';
    expect(await run(['send', 'ws:wtarget00001', 'x'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(out[0]).toMatch(/its box is waking, and the message waits in the session until it is up\.$/);
  });

  it('prints the answer with --json', async () => {
    expect(await run(['send', 'ws:wtarget00001', 'x', '--json'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ outcome: 'sent', reply: 'expected', target: { address: 'ws:wtarget00001' } });
  });

  it('sends again with the same id through a deploy', async () => {
    orch.send.unavailable = 2;
    expect(await run(['send', 'ws:wtarget00001', 'x'], ctx({ env: SESSION_ENV() }))).toBe(0);
    const ids = orch.send.posts.map(p => p.body.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  it('gives up after the retry window, saying the message may still go in', async () => {
    orch.send.unavailable = 1000;
    expect(await run(['send', 'ws:wtarget00001', 'x'], ctx({ env: SESSION_ENV(), askRetryForMs: 20 }))).toBe(1);
    const id = orch.send.posts[0].body.id as string;
    expect(err.at(-1)).toContain(`message ${id} may still go in: look at the session before you send it again`);
  });

  it('does not send again when the chat itself refused (its answer names the message)', async () => {
    orch.send.refuse = { status: 503, error: "The box's agent is offline", code: 'offline' };
    (orch.send.refuse as Record<string, unknown>).id = 'x';
    expect(await run(['send', 'ws:wtarget00001', 'x'], ctx({ env: SESSION_ENV() }))).toBe(1);
    expect(err.join('\n')).toContain("The box's agent is offline (offline)");
    expect(orch.send.posts).toEqual([]);
  });

  it('prints a refusal with its code: 1 for a refusal, 3 for no such session', async () => {
    orch.send.refuse = { status: 409, error: 'termag-23/desktop@pane runs its agent in a terminal pane; termag send reaches chat sessions only', code: 'not_a_chat' };
    expect(await run(['send', 'termag-23/desktop@pane', 'x'], ctx())).toBe(1);
    expect(err.join('\n')).toContain('reaches chat sessions only (not_a_chat)');
    err = [];
    orch.send.refuse = { status: 404, error: 'No session box/nope@main of yours', code: 'not_found' };
    expect(await run(['send', 'box/nope', 'x'], ctx())).toBe(3);
    expect(err.join('\n')).toContain('No session box/nope@main of yours');
  });

  it('exits 4 for a sign-in to renew, and prints a refusal as JSON with --json', async () => {
    for (const t of orch.tokens.values()) t.revoked = true;
    expect(await run(['send', 'self', 'x'], ctx({ env: SESSION_ENV() }))).toBe(4);
    expect(orch.send.posts).toEqual([]);
    for (const t of orch.tokens.values()) t.revoked = false;
    expect(await run(['login'], ctx())).toBe(0);
    err = [];
    orch.send.refuse = { status: 409, error: 'b/p@pane runs its agent in a terminal pane; termag send reaches chat sessions only', code: 'not_a_chat' };
    expect(await run(['send', 'b/p@pane', 'x', '--json'], ctx())).toBe(1);
    expect(JSON.parse(err.join('\n'))).toEqual({ error: { code: 'conflict', message: 'b/p@pane runs its agent in a terminal pane; termag send reaches chat sessions only (not_a_chat)', refusal: 'not_a_chat' } });
  });

  it('says nothing about sending again under --json', async () => {
    orch.send.unavailable = 1;
    expect(await run(['send', 'ws:wtarget00001', 'x', '--json'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(err).toEqual([]);
  });

  it('says when termag send is not on for you', async () => {
    orch.send.enabled = false;
    expect(await run(['send', 'self', 'x'], ctx({ env: SESSION_ENV() }))).toBe(3);
    expect(err.join('\n')).toContain("termag send isn't on for you");
  });

  it('refuses what it can\'t send before asking the orchestrator', async () => {
    expect(await run(['send'], ctx())).toBe(2);
    expect(await run(['send', 'self'], ctx())).toBe(2);
    expect(await run(['send', 'self', '   '], ctx())).toBe(2);
    expect(await run(['send', 'self', 'x', '--re', '../etc'], ctx())).toBe(2);
    expect(await run(['send', 'self', 'x', '--from', 'f'.repeat(81)], ctx())).toBe(2);
    expect(await run(['send', 'self', 'x', '--reply-to', '  '], ctx())).toBe(2);
    expect(orch.send.posts).toEqual([]);
  });
});

describe('termag send --find', () => {
  beforeEach(() => {
    orch.send.targets = [
      { address: 'ws:wtermy000001', name: 'termag-22/termag-22@hello-there-i-run-a', title: 'Termy', box: { name: 'termag-22', status: 'ready' }, ask: null },
      { address: 'ws:wdesk0000001', name: 'termag-23/desktop@main', title: 'Desktop work', box: { name: 'termag-23', status: 'stopped' }, ask: null },
      { address: 'ws:wdesk0000002', name: 'termag-23/desktop@review', title: 'Desktop review', box: { name: 'termag-23', status: 'stopped' }, ask: null },
    ];
  });

  it('sends to the one session the words name', async () => {
    expect(await run(['send', '--find', 'termy', 'hello'], ctx())).toBe(0);
    expect(orch.send.posts[0].body.target).toBe('ws:wtermy000001');
  });

  it('lists several matches and sends nothing', async () => {
    expect(await run(['send', '--find', 'desktop', 'hello'], ctx())).toBe(3);
    expect(err.join('\n')).toContain('2 chat sessions of yours match "desktop"');
    expect(err.join('\n')).toContain('ws:wdesk0000002');
    expect(orch.send.posts).toEqual([]);
  });

  it('exits 3 when nothing matches', async () => {
    expect(await run(['send', '--find', 'nothing here', 'hello'], ctx())).toBe(3);
    expect(orch.send.posts).toEqual([]);
  });

  it('names nothing with words split across a title and a name', async () => {
    expect(findSessions(orch.send.targets, 'Desktop work termag-23')).toEqual([]);
    expect(await run(['send', '--find', 'Desktop work termag-23', 'x', '--json'], ctx())).toBe(3);
    expect(JSON.parse(err.join('\n'))).toMatchObject({ error: { code: 'not_found', refusal: 'no_match' } });
    expect(orch.send.posts).toEqual([]);
  });

  it('prefers an exact title', () => {
    expect(findSessions(orch.send.targets, 'Desktop work').map(s => s.address)).toEqual(['ws:wdesk0000001']);
  });
});

describe('termag send --address', () => {
  it('prints the session\'s own address', async () => {
    orch.send.address = { address: 'ws:wtermy000001', name: 'termag-22/termag-22@hello-there-i-run-a', title: 'Termy', chat: true };
    expect(await run(['send', '--address'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(out).toEqual(['ws:wtermy000001  termag-22/termag-22@hello-there-i-run-a  "Termy"']);
    expect(orch.send.addressQueries).toEqual(['projectId=p1&workstream=main']);
  });

  it('says when the session is a pane, which termag send can\'t reach', async () => {
    orch.send.address = { address: 'ws:wpane000001', name: 'b/p@main', title: null, chat: false };
    expect(await run(['send', '--address'], ctx({ env: SESSION_ENV() }))).toBe(0);
    expect(err.join('\n')).toContain('terminal pane');
  });

  it('exits 3 outside a session termag can check', async () => {
    expect(await run(['send', '--address'], ctx())).toBe(3);
    expect(await run(['send', '--address'], ctx({ env: SESSION_ENV() }))).toBe(3);
  });
});
