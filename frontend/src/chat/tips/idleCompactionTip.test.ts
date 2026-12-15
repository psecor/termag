import { describe, expect, it } from 'vitest';
import type { ChatState, TurnCost } from '../sdkChat';
import { COLD_MIN_IDLE_MS, IDLE_COMPACTION_TIP, coldReRead, idle, idleTipFor, usd } from './idleCompactionTip';
import type { TipContext } from './types';

// The idle compaction tip: when a turn paid a cold re-read, and what it says.
const T0 = Date.parse('2026-12-08T15:00:00.000Z');
const MIN = 60_000;
const turn = (endsAt: number, over: Partial<TurnCost> = {}): TurnCost => ({
  costUsd: 0.4, durationMs: 60_000, endedAt: new Date(endsAt).toISOString(), model: 'claude-opus-5-5',
  tokens: { input: 400, output: 1_500, cacheRead: 230_000, cacheWrite: 4_000 }, ...over,
});
// A 240k chat on Opus 5.5 ($5 per million input): a cold write of 240k at 2x is $2.40.
const COLD = { input: 300, output: 2_000, cacheRead: 0, cacheWrite: 240_000 };
const coldCost = (COLD.input + COLD.output * 5 + COLD.cacheWrite * 2) * 5e-6;
// `before`: the context before the turn (what the idle sweep saw); `firstWrite`: what the turn's first call cached.
const chat = (gapMs: number, over: Partial<TurnCost> = {}, before = 240_000, firstWrite = 240_000) => {
  const prev = turn(T0);
  const last = turn(T0 + gapMs + 60_000, { tokens: COLD, costUsd: coldCost, ...over });
  return { costs: { 'user:a': prev, 'user:b': last }, lastTurn: last, turnFirstCall: { key: 'user:b', keys: ['user:b'], messageId: 'm-b', before, cacheWrite: firstWrite } } as unknown as Pick<ChatState, 'costs' | 'lastTurn' | 'turnFirstCall' | 'unplacedCosts' | 'turnEnds'>;
};

describe('coldReRead', () => {
  it("prices a cold re-read from the turn's own cost: about $2.40 cold, about $0.53 compacted", () => {
    const m = coldReRead(chat(100 * MIN));
    expect(m).not.toBeNull();
    expect(m!.tokens).toBe(240_000);
    expect(m!.idleMs).toBe(100 * MIN);
    expect(m!.coldUsd).toBeCloseTo(2.4, 2);
    expect(m!.compactedUsd).toBeCloseTo(0.52, 1);
    expect(m!.at).toBe(T0 + 100 * MIN + 60_000);
  });

  it('is nothing under an hour idle', () => {
    expect(coldReRead(chat(COLD_MIN_IDLE_MS - MIN))).toBeNull();
    expect(coldReRead(chat(COLD_MIN_IDLE_MS))).not.toBeNull();
  });

  it('is nothing for a small chat, or a first write that is a small share of the context', () => {
    expect(coldReRead(chat(100 * MIN, { tokens: { ...COLD, cacheWrite: 120_000 } }, 120_000, 120_000))).toBeNull();
    expect(coldReRead(chat(100 * MIN, {}, 400_000))).toBeNull();
  });

  it("is nothing when only the new message took the chat past the sweep's size", () => {
    // The sweep saw 149k before the message: it wouldn't have compacted this chat.
    expect(coldReRead(chat(100 * MIN, { tokens: { ...COLD, cacheWrite: 151_000 } }, 149_000, 151_000))).toBeNull();
  });

  it("prices only the old context: what later calls cached, and the new message, aren't the cold re-read", () => {
    const tokens = { ...COLD, cacheWrite: 265_000 };
    const cost = (tokens.input + tokens.output * 5 + tokens.cacheWrite * 2) * 5e-6;
    const m = coldReRead(chat(100 * MIN, { tokens, costUsd: cost }, 240_000, 242_000));
    expect(m!.tokens).toBe(240_000);
    expect(m!.coldUsd).toBeCloseTo(2.4, 2);
  });

  it('is nothing without a first call to tell, or a context before it', () => {
    expect(coldReRead({ ...chat(100 * MIN), turnFirstCall: null })).toBeNull();
    expect(coldReRead({ ...chat(100 * MIN), turnFirstCall: { key: 'user:b', keys: ['user:b'], messageId: 'm-b', before: null, cacheWrite: 240_000 } })).toBeNull();
  });

  it("is nothing when the first call kept is an older turn's, not this one's", () => {
    expect(coldReRead({ ...chat(100 * MIN), turnFirstCall: { key: 'user:a', keys: ['user:a'], messageId: 'm-a', before: 240_000, cacheWrite: 240_000 } })).toBeNull();
  });

  it('takes the turn before from unplacedCosts when its prompt is past the loaded transcript', () => {
    const c = chat(100 * MIN);
    const prevEnd = c.costs['user:a']!.endedAt!;
    const trimmed = { ...c, costs: { 'user:b': c.lastTurn! }, unplacedCosts: [{ at: prevEnd, costUsd: 0.4 }] };
    expect(coldReRead(trimmed)!.idleMs).toBe(100 * MIN);
  });

  it('counts a stopped turn just before, with no price or prompt loaded: two minutes idle is not cold', () => {
    const c = chat(100 * MIN);
    const start = Date.parse(c.lastTurn!.endedAt!) - c.lastTurn!.durationMs!;
    expect(coldReRead({ ...c, turnEnds: [new Date(start - 2 * MIN).toISOString()] })).toBeNull();
  });

  it("matches the turn's cost under any key its first call was seen under (a replay draws the prompt again)", () => {
    const c = chat(100 * MIN);
    expect(coldReRead({ ...c, turnFirstCall: { ...c.turnFirstCall!, key: 'turn:9', keys: ['user:b', 'turn:9'] } })).not.toBeNull();
  });

  it("is nothing when the turn has no duration: it can't say when it started", () => {
    expect(coldReRead(chat(100 * MIN, { durationMs: null as unknown as number }))).toBeNull();
  });

  it('prices compacting on the whole old context, even when the cold call rewrote only most of it', () => {
    const m = coldReRead(chat(100 * MIN, { tokens: { ...COLD, cacheWrite: 200_000 }, costUsd: (COLD.input + COLD.output * 5 + 200_000 * 2) * 5e-6 }, 240_000, 200_000));
    expect(m!.tokens).toBe(200_000);
    expect(m!.coldUsd).toBeCloseTo(2.0, 2);
    // 240k read at 0.05x plus 13k at 7x, at $5 per million.
    expect(m!.compactedUsd).toBeCloseTo((240_000 * 0.05 + 13_000 * 7) * 5e-6, 4);
  });

  it("is nothing without the turn's cost, tokens or a turn before it, or on a model that isn't Claude", () => {
    expect(coldReRead(chat(100 * MIN, { costUsd: null }))).toBeNull();
    expect(coldReRead(chat(100 * MIN, { tokens: null }))).toBeNull();
    expect(coldReRead(chat(100 * MIN, { model: 'gpt-6.2' }))).toBeNull();
    const only = chat(100 * MIN);
    expect(coldReRead({ ...only, costs: { 'user:b': only.lastTurn! } })).toBeNull();
  });

  it("uses the main thread's share when the box says it, leaving subagents out", () => {
    const m = coldReRead(chat(100 * MIN, { costUsd: coldCost * 3, mainCostUsd: coldCost }));
    expect(m!.coldUsd).toBeCloseTo(2.4, 2);
  });
});

const ctx = (user: Record<string, unknown>, over: Partial<TipContext> = {}) => ({
  user: { idleCompaction: false, idleCompactionChosen: false, ...user }, project: { role: 'owner' },
  trust: { trusted: false, reason: null, mode: 'default' }, claudeCode: true, now: T0, chat: chat(100 * MIN), savePreferences: async () => {}, ...over,
}) as unknown as TipContext;

describe('idleTipFor', () => {
  it('is for someone who has the setting, has not chosen, and has it off', () => {
    expect(idleTipFor(ctx({}))).toBe(true);
    expect(idleTipFor(ctx({ idleCompactionChosen: true }))).toBe(false);
    expect(idleTipFor(ctx({ idleCompaction: true }))).toBe(false);
    // The kill switch off: /auth/me leaves both out.
    expect(idleTipFor(ctx({ idleCompaction: undefined, idleCompactionChosen: undefined }))).toBe(false);
  });

  it("is for a Claude chat they own, and a Full access one only when theirs are compacted too", () => {
    expect(idleTipFor(ctx({}, { claudeCode: false }))).toBe(false);
    expect(idleTipFor(ctx({}, { project: { role: 'collaborator' } as never }))).toBe(false);
    expect(idleTipFor(ctx({}, { trust: null }))).toBe(false);
    const full = { trust: { trusted: true, reason: 'trusted' as const, mode: 'bypassPermissions' } };
    expect(idleTipFor(ctx({}, full))).toBe(false);
    expect(idleTipFor(ctx({ idleCompactionFullAccess: true }, full))).toBe(true);
  });
});

describe('IDLE_COMPACTION_TIP', () => {
  it("says the chat's own numbers, shorter on the phone", () => {
    const m = IDLE_COMPACTION_TIP.when(ctx({}))!;
    const desk = IDLE_COMPACTION_TIP.copy(m, false);
    expect(desk.title).toBe(`Idle compaction would have saved about ${usd(m.coldUsd - m.compactedUsd)} here`);
    expect(desk.body).toContain('This chat sat 1 h 40 m, so your last message re-read its 240k tokens cold: about $2.40.');
    expect(desk.action).toBe('Turn it on');
    const phone = IDLE_COMPACTION_TIP.copy(m, true);
    expect(phone.title).toMatch(/^Save about \$\d\.\d\d next time$/);
    expect(String(phone.body).length).toBeLessThan(String(desk.body).length);
  });

  it('turns the setting on, and Undo turns it off', async () => {
    const saved: unknown[] = [];
    const c = ctx({}, { savePreferences: async p => { saved.push(p); } });
    await IDLE_COMPACTION_TIP.act(c);
    await IDLE_COMPACTION_TIP.undo(c);
    expect(saved).toEqual([{ idleCompaction: true }, { idleCompaction: false }]);
  });
});

describe('idle', () => {
  it('reads like the mock', () => {
    expect(idle(100 * MIN)).toBe('1 h 40 m');
    expect(idle(60 * MIN)).toBe('1 h');
    expect(idle(5 * 60 * MIN)).toBe('5 h');
    expect(idle(3 * 24 * 60 * MIN)).toBe('3 days');
  });
});
