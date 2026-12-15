/**
 * Idle compaction's sweep: which chats it compacts,
 * when, and that it goes through the Compact button's path, unattended and
 * quiet, and stops for the setting, a held message, the desktop, or a refusal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = { id: 'u1', googleEmail: 'u1@example.com', displayName: 'U', unixUsername: 'u1', defaultAgentProvider: null, earlyAccess: false, earlyAccessOff: false, idleCompaction: true };
const h = vi.hoisted(() => ({
  on: true,
  fullAccess: false,
  held: false,
  owner: null as Record<string, unknown> | null,
  ws: null as Record<string, unknown> | null,
  marks: [] as string[],
  cancels: [] as string[],
  events: [] as Array<{ name: string; ctx: unknown; detail: unknown }>,
}));
vi.mock('../db', () => ({
  prisma: {
    workstream: { findUnique: vi.fn(async () => h.ws) },
    user: { findUnique: vi.fn(async () => h.owner) },
  },
}));
vi.mock('./chatRunner', () => ({
  onChatEvent: () => () => {},
  expectQuietCompact: (p: string, w: string) => { h.marks.push(`${p}|${w}`); },
  cancelQuietCompact: (p: string, w: string) => { h.cancels.push(`${p}|${w}`); },
}));
vi.mock('./chatHeld', () => ({ hasHeld: vi.fn(async () => h.held) }));
vi.mock('./idleCompactionSetting', () => ({ idleCompactionOn: vi.fn(async () => h.on), idleCompactionFullAccess: vi.fn(async () => h.fullAccess) }));
vi.mock('./productEvents', () => ({
  recordProductEvent: (name: string, ctx: unknown, detail: unknown) => { h.events.push({ name, ctx, detail }); },
}));
vi.mock('./tracing/spans', () => ({ traceSweep: (_n: string, fn: unknown) => fn, failRoot: () => {} }));

import {
  IDLE_COMPACT_AFTER_MS, IDLE_COMPACT_COLD_MS, cacheTierOf, compactIdleChat, dueChats, mainThreadContext, noteChatEvent,
  resetIdleCompactionForTests, sweepIdleChats, type CompactChat,
} from './idleCompaction';

const MIN = 60_000;
const DUE = IDLE_COMPACT_AFTER_MS;
const seen = (event: unknown, workstreamId = 'ws1') => ({ projectId: 'p1', workstream: 'main', workstreamId, instanceId: 'box1', turnId: 't1', event });
const usage = (input: number, read: number, write: number, extra: Record<string, unknown> = {}, tier: '1h' | '5m' | 'none' = '1h') => ({
  type: 'assistant', ...extra, message: { model: 'claude-opus-5-5', usage: {
    input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write,
    ...(tier === 'none' ? {} : { cache_creation: { ephemeral_1h_input_tokens: tier === '1h' ? write : 0, ephemeral_5m_input_tokens: tier === '5m' ? write : 0 } }),
  } },
});

/** A chat whose owner's turn made its last request at `at` with a `tokens`-token context. */
function idleChat(tokens: number, at: number, start: Record<string, unknown> = { ownerTurn: true }, workstreamId = 'ws1', tier: '1h' | '5m' | 'none' = '1h') {
  noteChatEvent(seen({ type: 'turn-start', ...start }, workstreamId), at - 30_000);
  noteChatEvent(seen(usage(10, tokens - 1_010, 1_000, {}, tier), workstreamId), at);
  noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }, workstreamId), at + 5_000);
}
const ok = (): CompactChat => vi.fn(async () => ({ status: 202, body: { compacting: true } }));

beforeEach(() => {
  resetIdleCompactionForTests();
  h.on = true; h.fullAccess = false; h.held = false; h.marks = []; h.cancels = []; h.events = [];
  h.owner = { ...OWNER };
  h.ws = { name: 'main', projectId: 'p1', chatHolder: 'runner', project: { userId: 'u1' } };
});

describe('mainThreadContext and cacheTierOf', () => {
  it('is the main thread\'s input, cache read and cache write; never a subagent\'s or a synthetic message', () => {
    expect(mainThreadContext(usage(5, 200_000, 3_000))).toBe(203_005);
    expect(mainThreadContext(usage(5, 200_000, 3_000, { parent_tool_use_id: 'tu1' }))).toBeNull();
    expect(mainThreadContext({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 9 } } })).toBeNull();
    expect(mainThreadContext({ type: 'result', usage: { input_tokens: 9 } })).toBeNull();
  });

  it('a request is one-hour only when all it wrote went to the one-hour cache; a pure read says nothing', () => {
    expect(cacheTierOf({ cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 } })).toBe('1h');
    expect(cacheTierOf({ cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 10 } })).toBe('5m');
    expect(cacheTierOf({ cache_creation_input_tokens: 10 })).toBe('5m');
    expect(cacheTierOf({ cache_creation_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } })).toBeNull();
  });
});

describe('dueChats', () => {
  it('a big chat is due from 53 minutes after its last request, until 58 (past that its cache is cold)', () => {
    idleChat(200_000, 0);
    expect(dueChats(DUE - 1)).toEqual([]);
    expect(dueChats(DUE)).toHaveLength(1);
    expect(dueChats(IDLE_COMPACT_COLD_MS - 1)).toHaveLength(1);
    expect(dueChats(IDLE_COMPACT_COLD_MS)).toEqual([]);
  });

  it('the hour runs from the last request, not the turn\'s start or end', () => {
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }), 0);
    noteChatEvent(seen(usage(10, 199_000, 1_000)), 20 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), 25 * MIN);
    expect(dueChats(60 * MIN)).toEqual([]);
    expect(dueChats(20 * MIN + DUE)).toHaveLength(1);
  });

  it('a local command with no model request (/context) leaves the clock on the last request (Devin on #2355)', () => {
    idleChat(200_000, 0);
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }), 20 * MIN);
    noteChatEvent(seen({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0 } } }), 20 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), 20 * MIN);
    expect(dueChats(DUE)).toHaveLength(1);
    expect(dueChats(20 * MIN + DUE)).toEqual([]);
  });

  it('a chat on the five-minute cache, or whose writes say no tier, is never due (Devin on #2355: Bedrock at 5m)', () => {
    idleChat(200_000, 0, { ownerTurn: true }, 'five', '5m');
    idleChat(200_000, 0, { ownerTurn: true }, 'unsplit', 'none');
    expect(dueChats(DUE)).toEqual([]);
  });

  it('not under 150k, not while a turn runs, and only the owner\'s own Claude turn (an ask or another backend is chatContextFor\'s to refuse)', () => {
    idleChat(149_999, 0, { ownerTurn: true }, 'small');
    idleChat(200_000, 0, { ownerTurn: false }, 'sharee');
    idleChat(200_000, 0, { ownerTurn: true, engine: 'codex' }, 'codex');
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }, 'live'), 0);
    noteChatEvent(seen(usage(10, 199_000, 1_000), 'live'), 0);
    expect(dueChats(DUE + MIN)).toEqual([]);
  });

  it('once compacted, by us or the button, nothing more this idle period, even after a local command; the next request starts a new one', () => {
    idleChat(200_000, 0);
    noteChatEvent(seen({ type: 'turn-start', compact: true }), 10 * MIN);
    // The compact's own request reads the old context: it says nothing of what is left.
    noteChatEvent(seen(usage(10, 199_000, 1_000)), 11 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), 11 * MIN);
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }), 12 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), 12 * MIN);
    expect(dueChats(DUE)).toEqual([]);
    idleChat(200_000, 70 * MIN);
    expect(dueChats(70 * MIN + DUE)).toHaveLength(1);
  });

  it('forgets a chat untouched for hours, a turn whose end never came included (Devin on #2355)', () => {
    idleChat(200_000, 0);
    dueChats(4 * 60 * MIN);
    noteChatEvent(seen(usage(10, 199_000, 1_000)), 5 * 60 * MIN);
    expect(dueChats(5 * 60 * MIN + DUE)).toEqual([]);
    // A turn that started and went silent (its box gone): forgotten too, and its next events start afresh.
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }, 'lost'), 0);
    noteChatEvent(seen(usage(10, 199_000, 1_000), 'lost'), 0);
    dueChats(4 * 60 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }, 'lost'), 4 * 60 * MIN);
    expect(dueChats(4 * 60 * MIN + DUE)).toEqual([]);
  });
});

describe('compactIdleChat', () => {
  it('lets a Full access chat be compacted as bypass only for an owner with chat-idle-compaction-full-access-enabled, and audits it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.fullAccess = true;
    idleChat(200_000, 0);
    const bypass: CompactChat = vi.fn(async () => ({ status: 202, body: { unattendedBypass: true, checkoutUnchanged: true, isolated: true } }));
    expect(await compactIdleChat(dueChats(DUE)[0], bypass, DUE)).toBe('sent');
    expect(bypass).toHaveBeenCalledWith('u1', 'p1', { workstream: 'main', action: 'compact' }, h.owner, { unattended: true, fullAccess: true });
    // The audit line names the box's checkout guard (agent chat-compact-unchanged-v1) and its isolation (chat-compact-isolated-v1).
    expect(log.mock.calls.filter(c => String(c[0]).startsWith('[IDLE-COMPACT-FULL-ACCESS]')).map(c => c.slice(1, 6))).toEqual([['p1', 'ws1', "on the checkout unchanged since the owner's last turn", "isolated from the box user's and the checkout's Claude config", 'u1']]);
    noteChatEvent(seen({ type: 'turn-start', compact: true }), DUE + 1_000);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    expect(h.events).toEqual([expect.objectContaining({ detail: expect.objectContaining({ outcome: 'ok', fullAccess: true }) })]);
    log.mockRestore();
  });

  it('says so when a compact asked as bypass ran read-only after the box checked the checkout', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.fullAccess = true;
    idleChat(200_000, 0);
    const bypass: CompactChat = vi.fn(async () => ({ status: 202, body: { unattendedBypass: true } }));
    expect(await compactIdleChat(dueChats(DUE)[0], bypass, DUE)).toBe('sent');
    noteChatEvent(seen({ type: 'turn-start', compact: true, readOnly: 'untrusted checkout' }), DUE + 1_000);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    const audit = log.mock.calls.filter(c => String(c[0]).startsWith('[IDLE-COMPACT-FULL-ACCESS]')).map(c => String(c[0]));
    expect(audit).toEqual([expect.stringContaining('asked as bypassPermissions'), expect.stringContaining('ran read-only instead')]);
    expect(h.events).toEqual([expect.objectContaining({ detail: expect.objectContaining({ outcome: 'ok', fullAccess: false }) })]);
    log.mockRestore();
  });

  it('corrects the audit when the read-only turn-start arrives before the send\'s 202', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.fullAccess = true;
    idleChat(200_000, 0);
    const early: CompactChat = vi.fn(async () => {
      noteChatEvent(seen({ type: 'turn-start', compact: true, readOnly: 'untrusted checkout' }), DUE + 1_000);
      return { status: 202, body: { unattendedBypass: true } };
    });
    expect(await compactIdleChat(dueChats(DUE)[0], early, DUE)).toBe('sent');
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    const audit = log.mock.calls.filter(c => String(c[0]).startsWith('[IDLE-COMPACT-FULL-ACCESS]')).map(c => String(c[0]));
    expect(audit).toEqual([expect.stringContaining('asked as bypassPermissions'), expect.stringContaining('ran read-only instead')]);
    expect(h.events).toEqual([expect.objectContaining({ detail: expect.objectContaining({ outcome: 'ok', fullAccess: false }) })]);
    log.mockRestore();
  });

  it('compacts through the Compact button\'s path, unattended, quietly, under the chat\'s name now, and records it when the turn ends', async () => {
    const compact = ok();
    idleChat(200_000, 0);
    h.ws = { ...h.ws, name: 'renamed' };
    const [c] = dueChats(DUE);
    expect(await compactIdleChat(c, compact, DUE)).toBe('sent');
    expect(compact).toHaveBeenCalledWith('u1', 'p1', { workstream: 'renamed', action: 'compact' }, h.owner, { unattended: true, fullAccess: false });
    expect(h.marks).toEqual(['p1|ws1']);
    expect(h.cancels).toEqual([]);
    expect(dueChats(DUE + MIN)).toEqual([]);
    // Taken is not done: the event waits for the turn's end, and says how it went.
    expect(h.events).toEqual([]);
    noteChatEvent(seen({ type: 'turn-start', compact: true }), DUE + 1_000);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    expect(h.events).toEqual([{ name: 'chat.idle_compacted', ctx: { user: 'u1', box: 'box1' }, detail: { project: 'p1', outcome: 'ok', contextTokens: 200_000, idleMinutes: 53, fullAccess: false } }]);
    // The button's own compact later records nothing.
    noteChatEvent(seen({ type: 'turn-start', compact: true }), 2 * DUE);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), 2 * DUE);
    expect(h.events).toHaveLength(1);
  });

  it('records nothing for a compact that never started: a later turn, or a compact long after, isn\'t ours (Bugbot on #2355)', async () => {
    // A turn other than a compact starts first: ours was lost.
    idleChat(200_000, 0);
    await compactIdleChat(dueChats(DUE)[0], ok(), DUE);
    noteChatEvent(seen({ type: 'turn-start', ownerTurn: true }), DUE + 30_000);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 40_000);
    noteChatEvent(seen({ type: 'turn-start', compact: true }), DUE + 50_000);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    // Nothing starts for a while, then the Compact button's turn.
    const at = 2 * 60 * MIN;
    idleChat(200_000, at);
    await compactIdleChat(dueChats(at + DUE)[0], ok(), at + DUE);
    noteChatEvent(seen({ type: 'turn-start', compact: true }), at + DUE + 10 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), at + DUE + 11 * MIN);
    expect(h.events).toEqual([]);
  });

  it('a compact turn that fails, or is lost (a null exit), is recorded as failed (Devin on #2355)', async () => {
    for (const [i, exitCode] of [1, null].entries()) {
      const at = i * 70 * MIN;
      idleChat(200_000, at);
      await compactIdleChat(dueChats(at + DUE)[0], ok(), at + DUE);
      noteChatEvent(seen({ type: 'turn-start', compact: true }), at + DUE + 1_000);
      noteChatEvent(seen({ type: 'turn-end', exitCode }), at + DUE + 2_000);
    }
    expect(h.events.map(e => (e.detail as { outcome: string }).outcome)).toEqual(['failed', 'failed']);
  });

  it('keeps the size that justified the compact when its turn-start arrives before the box answers (Bugbot on #2355)', async () => {
    idleChat(200_000, 0);
    const early: CompactChat = vi.fn(async () => {
      noteChatEvent(seen({ type: 'turn-start', compact: true }), DUE + 500);
      return { status: 202, body: {} };
    });
    expect(await compactIdleChat(dueChats(DUE)[0], early, DUE)).toBe('sent');
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 60_000);
    expect(h.events).toEqual([expect.objectContaining({ detail: expect.objectContaining({ outcome: 'ok', contextTokens: 200_000 }) })]);
  });

  it('the setting off, or a message held, skips this minute and tries again inside the window (Bugbot on #2355)', async () => {
    const compact = ok();
    idleChat(200_000, 0);
    h.on = false;
    expect(await compactIdleChat(dueChats(DUE)[0], compact, DUE)).toBe('off');
    h.on = true; h.held = true;
    expect(await compactIdleChat(dueChats(DUE + MIN)[0], compact, DUE + MIN)).toBe('held');
    expect(compact).not.toHaveBeenCalled();
    expect(h.marks).toEqual([]);
    h.held = false;
    expect(await compactIdleChat(dueChats(DUE + 2 * MIN)[0], compact, DUE + 2 * MIN)).toBe('sent');
  });

  it('leaves a chat the desktop\'s thread holds alone: a compact would take the session back (Devin on #2355)', async () => {
    const compact = ok();
    idleChat(200_000, 0);
    h.ws = { ...h.ws, chatHolder: 't3' };
    expect(await compactIdleChat(dueChats(DUE)[0], compact, DUE)).toBe('desktop');
    expect(compact).not.toHaveBeenCalled();
    expect(dueChats(DUE + MIN)).toEqual([]);
  });

  it('a refusal (Full access, box busy, not connected, a terminal holds it) drops the quiet mark and isn\'t retried', async () => {
    const refuse: CompactChat = vi.fn(async () => ({ status: 409, body: { code: 'chat_busy' } }));
    idleChat(200_000, 0);
    expect(await compactIdleChat(dueChats(DUE)[0], refuse, DUE)).toBe('refused');
    expect(h.cancels).toEqual(['p1|ws1']);
    expect(dueChats(DUE + MIN)).toEqual([]);
    // Nothing was sent: the turn-end of some later compact records nothing for it.
    noteChatEvent(seen({ type: 'turn-start', compact: true }), DUE + 2 * MIN);
    noteChatEvent(seen({ type: 'turn-end', exitCode: 0 }), DUE + 3 * MIN);
    expect(h.events).toEqual([]);
  });

  it('a throw drops the quiet mark too', async () => {
    const boom: CompactChat = vi.fn(async () => { throw new Error('rpc down'); });
    idleChat(200_000, 0);
    expect(await compactIdleChat(dueChats(DUE)[0], boom, DUE)).toBe('failed');
    expect(h.cancels).toEqual(['p1|ws1']);
  });

  it('a chat that is gone, moved, or whose owner is gone is left alone', async () => {
    idleChat(200_000, 0);
    h.owner = null;
    expect(await compactIdleChat(dueChats(DUE)[0], ok(), DUE)).toBe('gone');
    idleChat(200_000, 70 * MIN);
    h.owner = { ...OWNER }; h.ws = { ...h.ws, projectId: 'other' };
    expect(await compactIdleChat(dueChats(70 * MIN + DUE)[0], ok(), 70 * MIN + DUE)).toBe('gone');
  });

  it('the sweep tries every due chat once, and not one already being tried', async () => {
    idleChat(200_000, 0, { ownerTurn: true }, 'a');
    idleChat(200_000, 0, { ownerTurn: true }, 'b');
    const waiting: Array<() => void> = [];
    const slow: CompactChat = vi.fn(() => new Promise(r => { waiting.push(() => r({ status: 202, body: {} })); }));
    const first = sweepIdleChats(slow, DUE);
    await new Promise(r => setTimeout(r, 0));
    expect(slow).toHaveBeenCalledTimes(2);
    expect(dueChats(DUE + MIN)).toEqual([]);
    for (const go of waiting) go();
    await first;
  });
});
