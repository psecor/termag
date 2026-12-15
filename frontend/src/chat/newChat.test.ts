import { describe, it, expect } from 'vitest';
import {
  queueKey, sessionWords, worktreeName, worktreeTargets,
  agentUp, bootEstimateMinutes, boxComingUp, CLAIM_PREFIX, CLAIM_TTL_MS, claimHeldUntil, claimQueued, finishQueued, forgetAllQueued, queuedSendId, renewClaim, newChatNames, orchestratorOption, preLaunchTail, statusSinceConnect, stuckPaneTail, SEND_ID_PREFIX,
  readLastPick, readLastStart, readQueued, releaseQueued, rememberStartPick, setupComplete, setupSteps, showSetup, startBlocker, uniqueName, writeLastPick, writeLastStart, writeQueued,
  type SetupInput,
} from './newChat';

describe('uniqueName', () => {
  it('keeps a free name and numbers a taken one', () => {
    expect(uniqueName('web', [])).toBe('web');
    expect(uniqueName('web', ['web'])).toBe('web-2');
    expect(uniqueName('web', ['Web', 'web-2'])).toBe('web-3');
  });
});

describe('newChatNames', () => {
  it('names the project after the repo and the box after the project', () => {
    expect(newChatNames('web', [], [])).toEqual({ projectName: 'web', projectBase: 'web', boxName: 'web' });
    expect(newChatNames('web', ['web'], ['web'])).toEqual({ projectName: 'web-2', projectBase: 'web', boxName: 'web-2' });
    expect(newChatNames('web', ['web'], ['web-2'])).toEqual({ projectName: 'web-2', projectBase: 'web', boxName: 'web-2-2' });
  });
  it("keeps the base the suffixes hang from, a repository's own digits included", () => {
    expect(newChatNames('web-2026', [], [])).toEqual({ projectName: 'web-2026', projectBase: 'web-2026', boxName: 'web-2026' });
  });
  it('falls back to a valid box name', () => {
    expect(newChatNames('web.app', [], []).boxName).toBe('chat');
  });
});

describe('bootEstimateMinutes', () => {
  const box = (createdAt: string, readyAt: string | null, extra: object = {}) =>
    ({ kind: 'ec2' as const, createdAt, readyAt, claimedAt: null, ...extra });

  it('is the median launch-to-ready time of cold boxes, rounded, at least a minute', () => {
    expect(bootEstimateMinutes([
      box('2026-10-01T10:00:00Z', '2026-10-01T10:04:00Z'),
      box('2026-10-02T10:00:00Z', '2026-10-02T10:06:00Z'),
      box('2026-10-03T10:00:00Z', '2026-10-03T10:20:00Z'),
    ])).toBe(6);
    expect(bootEstimateMinutes([box('2026-10-01T10:00:00Z', '2026-10-01T10:00:20Z')])).toBe(1);
  });

  it('ignores claimed warm boxes, external hosts and boxes not up yet', () => {
    expect(bootEstimateMinutes([
      box('2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', { claimedAt: '2026-10-01T11:30:00Z' }),
      box('2026-10-01T10:00:00Z', '2026-10-01T10:03:00Z', { kind: 'external' }),
      box('2026-10-01T10:00:00Z', null),
    ])).toBeNull();
  });
});

describe('setupSteps', () => {
  const base: SetupInput = {
    box: { name: 'web', status: 'provisioning', provisioningError: null, claimedAt: null },
    setupStatus: 'pending', repo: 'acme/web', agentUp: false, etaMinutes: 4,
  };

  it('narrates a cold launch with its estimate, the clone and Claude waiting their turn', () => {
    expect(setupSteps(base)).toEqual([
      { id: 'box', state: 'active', text: 'Launching box web · usually about 4 min' },
      { id: 'clone', state: 'pending', text: 'Clone acme/web' },
      { id: 'agent', state: 'pending', text: 'Starting Claude' },
    ]);
    expect(setupSteps({ ...base, etaMinutes: null })[0].text).toBe('Launching box web · usually a few minutes');
  });

  // Runs on: Auto: a session opened on a parked box the server woke.
  it('says Waking box-a… for a box the session wakes, then the clone and Claude in turn', () => {
    for (const status of ['stopped', 'hibernated', 'starting', 'stopping', 'hibernating'] as const) {
      expect(setupSteps({ ...base, wakes: true, box: { ...base.box!, status } })).toEqual([
        { id: 'box', state: 'active', text: 'Waking web…' },
        { id: 'clone', state: 'pending', text: 'Clone acme/web' },
        { id: 'agent', state: 'pending', text: 'Starting Claude' },
      ]);
    }
    // Without the flag, a starting box reads as before.
    expect(setupSteps({ ...base, box: { ...base.box!, status: 'starting' } })[0].text).toBe('Box web is starting');
    // Up, the box step is done as it always was.
    expect(setupSteps({ ...base, wakes: true, box: { ...base.box!, status: 'ready' } })[0]).toEqual({ id: 'box', state: 'done', text: 'Box web is up' });
  });

  it("says why a wake failed while the box is still asleep, and holds the clone", () => {
    const failed = setupSteps({ ...base, wakes: true, box: { ...base.box!, status: 'stopped', wakeError: "Couldn't wake web: EC2 refused the start" } });
    expect(failed[0]).toEqual({ id: 'box', state: 'failed', text: "Couldn't wake web: EC2 refused the start" });
    expect(failed[1].state).toBe('pending');
    // Started again by Retry: waking once more.
    expect(setupSteps({ ...base, wakes: true, box: { ...base.box!, status: 'starting', wakeError: "Couldn't wake web: EC2 refused the start" } })[0].text).toBe('Waking web…');
  });

  // backend services/claimUpdate.ts: a stale pool box runs current main before its first launch.
  it('says the claimed box is updating, and holds the clone and Claude until it is done', () => {
    const updating = { ...base, box: { ...base.box!, status: 'ready' as const, claimedAt: '2026-10-15T10:00:00Z', claimUpdateStatus: 'updating', claimUpdateStartedAt: new Date(Date.now() - 5_000).toISOString() } };
    expect(setupSteps(updating).map(s => [s.state, s.text])).toEqual([
      ['active', 'Claimed a ready box, web · Updating the box…'],
      ['pending', 'Clone acme/web'],
      ['pending', 'Starting Claude'],
    ]);
    // However it ended, the launch goes ahead.
    for (const claimUpdateStatus of ['updated', 'current', 'failed', 'timed-out']) {
      expect(setupSteps({ ...updating, box: { ...updating.box, claimUpdateStatus } })[0]).toEqual({ id: 'box', state: 'done', text: 'Claimed a ready box, web' });
    }
    // Bugbot on #1118: a row left `updating` by an orchestrator that stopped mid-update holds nothing past the bound.
    const stale = { ...updating.box, claimUpdateStartedAt: new Date(Date.now() - 10 * 60_000).toISOString() };
    expect(setupSteps({ ...updating, box: stale })[0].state).toBe('done');
    expect(setupSteps({ ...updating, box: { ...updating.box, claimUpdateStartedAt: null } })[0].state).toBe('done');
  });

  it('says a warm box was claimed, then follows the clone', () => {
    const claimed = { ...base, box: { ...base.box!, status: 'ready' as const, claimedAt: '2026-10-15T10:00:00Z' } };
    expect(setupSteps(claimed).map(s => [s.state, s.text])).toEqual([
      ['done', 'Claimed a ready box, web'],
      ['active', 'Clone acme/web'],
      ['pending', 'Starting Claude'],
    ]);
    expect(setupSteps({ ...claimed, setupStatus: 'cloning' })[1]).toEqual({ id: 'clone', state: 'active', text: 'Cloning acme/web' });
    expect(setupSteps({ ...claimed, setupStatus: 'ready' }).map(s => s.state)).toEqual(['done', 'done', 'active']);
    const up = setupSteps({ ...claimed, setupStatus: 'ready', agentUp: true });
    expect(up[2]).toEqual({ id: 'agent', state: 'done', text: 'Claude is ready' });
    expect(setupComplete(up)).toBe(true);
  });

  it("names the chat's own agent: a Devin or Cursor chat's card never says Claude", () => {
    const ready = { ...base, box: { ...base.box!, status: 'ready' as const }, setupStatus: 'ready' };
    for (const agentName of ['Devin', 'Cursor']) {
      expect(setupSteps({ ...ready, agentName })[2]).toEqual({ id: 'agent', state: 'active', text: `Starting ${agentName}` });
      expect(setupSteps({ ...ready, agentName, agentUp: true })[2]).toEqual({ id: 'agent', state: 'done', text: `${agentName} is ready` });
    }
    // None named (the Lab's pane chat): Claude, as before.
    expect(setupSteps({ ...ready, agentUp: true })[2].text).toBe('Claude is ready');
  });

  it('reports a failed box or clone with its reason and holds Claude', () => {
    const boxFailed = setupSteps({ ...base, box: { ...base.box!, status: 'failed', provisioningError: 'No box AMI found' } });
    expect(boxFailed[0]).toEqual({ id: 'box', state: 'failed', text: 'Box web failed to launch: No box AMI found' });
    expect(boxFailed[2].state).toBe('pending');
    const ready = { ...base.box!, status: 'ready' as const };
    const cloneFailed = setupSteps({ ...base, box: ready, setupStatus: 'failed', setupError: 'repository not found' });
    expect(cloneFailed[1]).toEqual({ id: 'clone', state: 'failed', text: 'Clone of acme/web failed: repository not found' });
    expect(cloneFailed[2].state).toBe('pending');
  });

  it('on a box that clones in the pane, the clone runs until Claude is up', () => {
    const ready = { ...base.box!, status: 'ready' as const };
    expect(setupSteps({ ...base, box: ready, setupStatus: 'none' }).map(s => [s.id, s.state, s.text])).toEqual([
      ['box', 'done', 'Box web is up'],
      ['clone', 'active', 'Cloning acme/web'],
      ['agent', 'pending', 'Starting Claude'],
    ]);
    expect(setupSteps({ ...base, box: ready, setupStatus: 'none', agentUp: true }).map(s => s.state)).toEqual(['done', 'done', 'done']);
  });

  it('has no clone step without a repository', () => {
    const steps = setupSteps({ ...base, repo: null, box: { ...base.box!, status: 'ready' }, setupStatus: 'none' });
    expect(steps.map(s => s.id)).toEqual(['box', 'agent']);
    expect(steps[1].state).toBe('active');
  });
});

describe('agentUp', () => {
  it('is up on any hook status or with its input box on screen', () => {
    expect(agentUp('idle', null)).toBe(true);
    expect(agentUp('working', null)).toBe(true);
    expect(agentUp(undefined, '')).toBe(true);
    expect(agentUp('not_running', null)).toBe(false);
    expect(agentUp(undefined, undefined)).toBe(false);
  });
});

function memory() {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, v); },
      removeItem: (k: string) => { m.delete(k); },
    };
}

describe('forgetAllQueued', () => {
  function enumerable() {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, v); },
      removeItem: (k: string) => { m.delete(k); },
      get length() { return m.size; },
      key: (i: number) => [...m.keys()][i] ?? null,
    };
  }

  it("forgets every chat's queued message, claim and send id, and nothing else", () => {
    const s = enumerable();
    writeQueued(s, 'p1', 'fix the login bug');
    writeQueued(s, 'p2@side', 'fix it here');
    s.setItem(CLAIM_PREFIX + 'p1', JSON.stringify({ tab: 'tab-a', at: 1_000 }));
    s.setItem(SEND_ID_PREFIX + 'p2@side', JSON.stringify({ id: 'send-0001', text: 'fix it here' }));
    s.setItem('termag.chat.draft.p1|main', 'a draft is not a queued message');
    forgetAllQueued(s);
    expect(readQueued(s, 'p1')).toBeNull();
    expect(readQueued(s, 'p2@side')).toBeNull();
    expect(s.getItem(CLAIM_PREFIX + 'p1')).toBeNull();
    expect(s.getItem(SEND_ID_PREFIX + 'p2@side')).toBeNull();
    expect(s.getItem('termag.chat.draft.p1|main')).toBe('a draft is not a queued message');
  });

  it('keeps nothing when the store refuses', () => {
    expect(() => forgetAllQueued(null)).not.toThrow();
  });

  it('does not throw when the browser store itself is blocked', () => {
    // Site data blocked: the property's getter throws on the read the default argument makes.
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('SecurityError: access denied'); }, configurable: true });
    try {
      expect(() => forgetAllQueued()).not.toThrow();
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe('queued first message', () => {

  it('is kept per project until cleared', () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix the login bug');
    expect(readQueued(s, 'p1')).toBe('fix the login bug');
    expect(readQueued(s, 'p2')).toBeNull();
    finishQueued(s, 'p1', 'fix the login bug');
    expect(readQueued(s, 'p1')).toBeNull();
  });

  it('says whether storage held the message', () => {
    expect(writeQueued(memory(), 'p1', 'fix it')).toBe(true);
    expect(writeQueued(null, 'p1', 'fix it')).toBe(false);
    const refusing = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} };
    expect(writeQueued(refusing, 'p1', 'fix it')).toBe(false);
  });

  it("renews only this tab's own claim, and never brings back one that was given up", () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix it');
    expect(claimQueued(s, 'p1', 'tab-a', 1_000)).toBe('fix it');
    expect(renewClaim(s, 'p1', 'tab-a', 1_000 + CLAIM_TTL_MS - 1)).toBe(true);
    // Renewed: another tab still can't take it past the first claim's TTL.
    expect(claimQueued(s, 'p1', 'tab-b', 1_000 + CLAIM_TTL_MS + 5_000)).toBeNull();
    expect(renewClaim(s, 'p1', 'tab-b', 2_000)).toBe(false);
    releaseQueued(s, 'p1', 'tab-a');
    expect(renewClaim(s, 'p1', 'tab-a', 3_000)).toBe(false);
    expect(claimHeldUntil(s, 'p1')).toBeNull();
  });

  it('gives each queued text one send id, kept for every try of that text and dropped once it is sent', () => {
    const s = memory();
    let n = 0;
    const make = () => `send-id-000${++n}`;
    writeQueued(s, 'p1', 'fix the login bug');
    const id = queuedSendId(s, 'p1', 'fix the login bug', make);
    expect(id).toBe('send-id-0001');
    // A retry, or another tab taking the message over, sends it with the same id.
    expect(queuedSendId(s, 'p1', 'fix the login bug', make)).toBe(id);
    // Text added behind it is another message.
    expect(queuedSendId(s, 'p1', 'fix the login bug and the logout', make)).toBe('send-id-0002');
    finishQueued(s, 'p1', 'fix the login bug and the logout');
    expect(queuedSendId(s, 'p1', 'fix the login bug and the logout', make)).toBe('send-id-0003');
    // No storage, or a broken one: no id, and the send goes without one.
    expect(queuedSendId(null, 'p1', 'x', make)).toBeNull();
    const refusing = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} };
    expect(queuedSendId(refusing, 'p1', 'x', make)).toBeNull();
  });

  it('after a send, keeps what was queued behind it', () => {
    const s = memory();
    writeQueued(s, 'p1', 'first second');
    finishQueued(s, 'p1', 'first');
    expect(readQueued(s, 'p1')).toBe('second');
    finishQueued(s, 'p1', 'second');
    expect(readQueued(s, 'p1')).toBeNull();
  });

  it('stores nothing for an empty message and survives a missing or broken store', () => {
    const s = memory();
    writeQueued(s, 'p1', '   ');
    expect(readQueued(s, 'p1')).toBeNull();
    expect(readQueued(null, 'p1')).toBeNull();
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
    expect(() => writeQueued(broken, 'p1', 'x')).not.toThrow();
    expect(readQueued(broken, 'p1')).toBeNull();
  });
});

describe('statusSinceConnect', () => {
  it("drops a status written before the box's agent last connected, which a reload doesn't forget", () => {
    const idle = { status: 'idle' as const, updatedAt: '2026-11-19T07:00:00Z' };
    // The box parked overnight and its agent connected again at 1:16 PM: last night's idle isn't the agent's now.
    expect(statusSinceConnect(idle, '2026-11-19T18:16:02Z')).toBeUndefined();
    expect(agentUp(statusSinceConnect(idle, '2026-11-19T18:16:02Z')?.status, null)).toBe(false);
    // Written since the connect, or with either time unknown, it stands.
    expect(statusSinceConnect(idle, '2026-11-19T06:00:00Z')).toBe(idle);
    expect(statusSinceConnect(idle, null)).toBe(idle);
    const undated: { status: 'idle'; updatedAt?: string } = { status: 'idle' };
    expect(statusSinceConnect(undated, '2026-11-19T18:16:02Z')).toBe(undated);
  });
});

describe('stuckPaneTail', () => {
  it("is the pane's last lines as plain text, blanks dropped", () => {
    const pane = 'one\n\n\x1b[1mtwo\x1b[0m  \n\x1b]8;;https://x.test\x1b\\three\x1b]8;;\x1b\\\n   \n';
    expect(stuckPaneTail(pane)).toEqual(['one', 'two', 'three']);
    expect(stuckPaneTail(pane, 2)).toEqual(['two', 'three']);
    expect(stuckPaneTail(null)).toEqual([]);
    expect(stuckPaneTail('')).toEqual([]);
  });
});

describe('preLaunchTail', () => {
  it('is the last lines the box printed before any turn', () => {
    const blocks = [{ kind: 'system' as const, text: 'banner\n\n$ git fetch origin\nUsername for \'https://github.com\':  ' }];
    expect(preLaunchTail(blocks, 2)).toEqual(['$ git fetch origin', "Username for 'https://github.com':"]);
  });
  it('is empty once the agent has had a turn, or with nothing printed', () => {
    expect(preLaunchTail([{ kind: 'system', text: 'x' }, { kind: 'you', text: 'hi' }])).toEqual([]);
    expect(preLaunchTail([])).toEqual([]);
  });
});

describe('claiming the queued message', () => {
  it('lets one tab send it; a second tab skips a fresh claim', () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix it');
    expect(claimQueued(s, 'p1', 'tab-a', 1_000)).toBe('fix it');
    expect(claimQueued(s, 'p1', 'tab-b', 2_000)).toBeNull();
    expect(claimQueued(s, 'p1', 'tab-a', 2_000)).toBe('fix it');
  });

  it('lets another tab take over a claim left by a tab that went away', () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix it');
    claimQueued(s, 'p1', 'tab-a', 1_000);
    expect(claimQueued(s, 'p1', 'tab-b', 1_000 + CLAIM_TTL_MS)).toBe('fix it');
  });

  it('keeps the message after a failed send, and drops it with its claim after a good one', () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix it');
    claimQueued(s, 'p1', 'tab-a', 1_000);
    releaseQueued(s, 'p1', 'tab-a');
    expect(readQueued(s, 'p1')).toBe('fix it');
    expect(claimQueued(s, 'p1', 'tab-b', 1_001)).toBe('fix it');
    finishQueued(s, 'p1', 'fix it');
    expect(readQueued(s, 'p1')).toBeNull();
    expect(claimQueued(s, 'p1', 'tab-b', 1_002)).toBeNull();
  });

  it('only releases its own claim', () => {
    const s = memory();
    writeQueued(s, 'p1', 'fix it');
    claimQueued(s, 'p1', 'tab-a', 1_000);
    releaseQueued(s, 'p1', 'tab-b');
    expect(claimQueued(s, 'p1', 'tab-b', 1_001)).toBeNull();
  });

  it('says when the current claim expires', () => {
    const s = memory();
    expect(claimHeldUntil(s, 'p1')).toBeNull();
    writeQueued(s, 'p1', 'fix it');
    claimQueued(s, 'p1', 'tab-a', 1_000);
    expect(claimHeldUntil(s, 'p1')).toBe(1_000 + CLAIM_TTL_MS);
  });

  it('has nothing to claim without a message or a store', () => {
    expect(claimQueued(memory(), 'p1', 'tab-a', 1)).toBeNull();
    expect(claimQueued(null, 'p1', 'tab-a', 1)).toBeNull();
  });
});

describe('showSetup', () => {
  const quiet = { held: false, queued: false, up: false, captured: true, turns: 0 };
  it('shows while held or while a message waits', () => {
    expect(showSetup({ ...quiet, held: true, captured: false })).toBe(true);
    expect(showSetup({ ...quiet, queued: true, up: true, turns: 3 })).toBe(true);
  });
  it('shows for a chat with no message whose Claude is not up and whose pane has no conversation', () => {
    expect(showSetup(quiet)).toBe(true);
  });
  it('hides once Claude is up, once there is a conversation, or before the first capture', () => {
    expect(showSetup({ ...quiet, up: true })).toBe(false);
    expect(showSetup({ ...quiet, turns: 2 })).toBe(false);
    expect(showSetup({ ...quiet, captured: false })).toBe(false);
  });
});

describe('startBlocker', () => {
  const ok = {
    busy: false, hasRepo: true, name: 'web', nameError: '', spacesReady: true, spaceError: '',
    boxReady: false, boxName: 'web', boxError: '',
  };

  it('is empty when Start can go, or while a start is under way', () => {
    expect(startBlocker(ok)).toBe('');
    expect(startBlocker({ ...ok, busy: true, hasRepo: false })).toBe('');
  });

  it('says the first thing in the way', () => {
    expect(startBlocker({ ...ok, hasRepo: false })).toMatch(/Choose a repository/);
    expect(startBlocker({ ...ok, name: '' })).toBe('Give the session a name in the box settings');
    expect(startBlocker({ ...ok, nameError: 'Letters, digits, - and _ only' })).toBe('Session name: Letters, digits, - and _ only');
    expect(startBlocker({ ...ok, spacesReady: false })).toMatch(/spaces/);
    expect(startBlocker({ ...ok, spaceError: 'Name the new space' })).toBe('Name the new space');
    expect(startBlocker({ ...ok, boxName: '' })).toMatch(/box a name/);
    expect(startBlocker({ ...ok, boxError: 'bad' })).toBe('Box name: bad');
  });

  it('ignores the box name once a box was launched for this attempt', () => {
    expect(startBlocker({ ...ok, boxReady: true, boxName: '', boxError: 'bad' })).toBe('');
  });
});

describe('readLastPick / writeLastPick', () => {
  function memStore() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
  }

  it('keeps the model and effort as they are picked, each on its own', () => {
    const store = memStore();
    expect(readLastPick(store)).toEqual({ model: null, effort: null });
    writeLastPick(store, { model: 'sonnet' });
    writeLastPick(store, { effort: 'max' });
    expect(readLastPick(store)).toEqual({ model: 'sonnet', effort: 'max' });
    writeLastPick(store, { model: 'opus' });
    expect(readLastPick(store)).toEqual({ model: 'opus', effort: 'max' });
  });

  it('reads garbage, an unknown model or an unknown effort as not picked', () => {
    const store = memStore();
    store.setItem('termag-chat-last-pick', '{not json');
    expect(readLastPick(store)).toEqual({ model: null, effort: null });
    store.setItem('termag-chat-last-pick', JSON.stringify({ model: 'opus-3', effort: 'eleven' }));
    expect(readLastPick(store)).toEqual({ model: null, effort: null });
    expect(readLastPick(null)).toEqual({ model: null, effort: null });
  });
});

describe('readLastStart / writeLastStart', () => {
  function memStore() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
  }
  const none = { pick: null, space: null, model: 'sonnet', effort: 'default' };

  it('remembers a listed or pasted repository, the space and the model', () => {
    const store = memStore();
    expect(readLastStart(store)).toEqual(none);
    writeLastStart(store, { pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: 'notes', model: 'opus' });
    expect(readLastStart(store)).toEqual({ pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: 'notes', model: 'opus', effort: 'default' });
    writeLastStart(store, { pick: { kind: 'pasted', url: 'https://github.com/acme/api' }, space: null, model: 'haiku' });
    expect(readLastStart(store)).toEqual({ pick: { kind: 'pasted', url: 'https://github.com/acme/api' }, space: null, model: 'haiku', effort: 'default' });
  });

  it('remembers the effort beside the model, and reads an unknown one as Default', () => {
    const store = memStore();
    writeLastStart(store, { pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: null, model: 'opus', effort: 'max' });
    expect(readLastStart(store).effort).toBe('max');
    store.setItem('termag-chat-last-start', JSON.stringify({ pick: null, space: null, model: 'opus', effort: 'eleven' }));
    expect(readLastStart(store).effort).toBe('default');
  });

  it('forgets the repository for a pick it cannot keep', () => {
    const store = memStore();
    writeLastStart(store, { pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: 'notes', model: 'sonnet' });
    writeLastStart(store, { pick: { kind: 'empty' }, space: 'notes', model: 'sonnet' });
    expect(readLastStart(store)).toEqual({ pick: null, space: 'notes', model: 'sonnet', effort: 'default' });
  });

  it('reads a model no longer offered, including the retired Auto, as Sonnet', () => {
    const store = memStore();
    store.setItem('termag-chat-last-start', JSON.stringify({ pick: null, space: 'notes', model: 'opus-3' }));
    expect(readLastStart(store)).toEqual({ pick: null, space: 'notes', model: 'sonnet', effort: 'default' });
    store.setItem('termag-chat-last-start', JSON.stringify({ pick: null, space: 'notes', model: 'auto' }));
    expect(readLastStart(store)).toEqual({ pick: null, space: 'notes', model: 'sonnet', effort: 'default' });
  });

  it('reads garbage, or no storage, as nothing remembered', () => {
    const store = memStore();
    store.setItem('termag-chat-last-start', '{not json');
    expect(readLastStart(store)).toEqual(none);
    store.setItem('termag-chat-last-start', JSON.stringify({ pick: { kind: 'listed', fullName: 3 }, space: 7, model: 4 }));
    expect(readLastStart(store)).toEqual(none);
    expect(readLastStart(null)).toEqual(none);
    expect(() => writeLastStart(null, { pick: { kind: 'empty' }, space: null, model: 'sonnet' })).not.toThrow();
  });
});

describe('orchestratorOption', () => {
  it('is hidden without the skill or for a schedule, and needs trust otherwise', () => {
    expect(orchestratorOption({ providerHasSkill: false, scheduled: false, trusted: true })).toBe('hidden');
    expect(orchestratorOption({ providerHasSkill: true, scheduled: true, trusted: true })).toBe('hidden');
    expect(orchestratorOption({ providerHasSkill: true, scheduled: false, trusted: false })).toBe('needs-trust');
    expect(orchestratorOption({ providerHasSkill: true, scheduled: false, trusted: true })).toBe('available');
  });

  it('is off on a box with termag setup off, which has no skill to use, whatever the trust', () => {
    expect(orchestratorOption({ providerHasSkill: true, scheduled: false, trusted: true, setupOff: true })).toBe('setup-off');
    expect(orchestratorOption({ providerHasSkill: true, scheduled: false, trusted: false, setupOff: true })).toBe('setup-off');
    expect(orchestratorOption({ providerHasSkill: true, scheduled: true, trusted: true, setupOff: true })).toBe('hidden');
  });
});

describe('rememberStartPick', () => {
  it('keeps a picked repository or space before any session starts, changing only what it is given', () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
    writeLastStart(store, { pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: 'notes', model: 'sonnet' });
    rememberStartPick(store, { pick: { kind: 'listed', fullName: 'acme/api', defaultBranch: 'trunk' } });
    expect(readLastStart(store)).toMatchObject({ pick: { kind: 'listed', fullName: 'acme/api', defaultBranch: 'trunk' }, space: 'notes', model: 'sonnet' });
    rememberStartPick(store, { space: null });
    expect(readLastStart(store).space).toBeNull();
    rememberStartPick(store, { pick: { kind: 'empty' } });
    expect(readLastStart(store).pick).toEqual({ kind: 'listed', fullName: 'acme/api', defaultBranch: 'trunk' });
    m.clear();
    rememberStartPick(store, { space: 'team' });
    expect(readLastStart(store)).toMatchObject({ pick: null, space: 'team', model: 'sonnet' });
  });
});

describe('boxComingUp', () => {
  it('is a box still launching or starting, not one that is up, parked or unknown', () => {
    for (const s of ['provisioning', 'awaiting-agent', 'warming', 'warm', 'starting']) expect(boxComingUp(s)).toBe(true);
    for (const s of ['ready', 'stopped', 'hibernated', 'failed', null, undefined]) expect(boxComingUp(s)).toBe(false);
  });
});

describe('worktree sessions', () => {
  const project = (over: Record<string, unknown>) => ({
    id: 'p1', name: 'webapp', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner',
    repoUrl: 'https://github.com/example-org/webapp.git',
    workstreams: [{ id: 'w1', name: 'main' }],
    workflows: [{ id: 'f1', type: 'agent', provider: 'claude-chat', workstreamId: 'w1' }],
    ...over,
  }) as never;
  const webapp = { kind: 'listed', fullName: 'example-org/webapp', defaultBranch: 'main' } as const;

  it('branches off only your own chat projects with the repository on the chosen box', () => {
    const mine = project({});
    const all = [
      mine,
      project({ id: 'p2', instanceId: 'b2' }),
      project({ id: 'p3', role: 'collaborator' }),
      project({ id: 'p4', kind: 'automation' }),
      project({ id: 'p5', archived: true }),
      project({ id: 'p6', repoUrl: 'https://github.com/acme/web.git' }),
      project({ id: 'p7', workflows: [{ id: 'f7', type: 'agent', provider: 'claude', workstreamId: 'w1' }] }),
    ];
    expect(worktreeTargets(webapp, all, 'b1').map((p: { id: string }) => p.id)).toEqual(['p1']);
    expect(worktreeTargets(webapp, all, null)).toEqual([]);
    expect(worktreeTargets({ kind: 'empty' }, all, 'b1')).toEqual([]);
  });

  it('names the workstream as the backend takes it, unique in the project', () => {
    expect(worktreeName('Fix the Login!', [])).toBe('fix-the-login');
    expect(worktreeName('fix-the-login', ['main', 'fix-the-login', 'fix-the-login-2'])).toBe('fix-the-login-3');
    expect(worktreeName('main', ['main'])).toBe('main-2');
    // Never the automation scheduler's run-<date>-<time> shape, which the backend refuses (isRunName).
    expect(worktreeName('run 20261028 0930', [])).toBe('run-20261028-0930-session');
    expect(worktreeName('run-20261028-0930-2', [])).toBe('run-20261028-0930-2-session');
    expect(worktreeName('run 20261028', [])).toBe('run-20261028');
    // A workstream in another case takes the name too: one directory on a case-insensitive disk.
    expect(worktreeName('fix-login', ['Fix-Login'])).toBe('fix-login-2');
    expect(worktreeName('Main', [])).toBe('main-2');
    expect(worktreeName('!!!', [])).toBe('session');
    expect(worktreeName('x'.repeat(80), []).length).toBeLessThanOrEqual(40);
    expect(sessionWords('Fix the flag toggle on Safari please')).toBe('fix-the-flag-toggle-on');
    expect(sessionWords('   ')).toBe('');
  });

  it('keys the first message by project for main, project@workstream for a worktree', () => {
    expect(queueKey('p1', 'main')).toBe('p1');
    expect(queueKey('p1', 'fix-the-login')).toBe('p1@fix-the-login');
  });
});
