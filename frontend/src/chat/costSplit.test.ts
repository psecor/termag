// The chat's cost split (chat/sdkChat.ts chatCostSplit): its main thread's own beside the total with
// subagents, from the box's per-turn mainCostUsd; nothing unless every turn the total counts says it.
import { describe, expect, it } from 'vitest';
import { alignTurnCosts, applyEvent, chatCostSplit, emptyChat, type ChatState } from './sdkChat';
import { latestContextBreakdown } from './contextBreakdown';

const users = [{ key: 'user:u1', uuid: 'u1' }, { key: 'user:u2', uuid: 'u2' }];

describe('chatCostSplit', () => {
  it('sums every turn\'s main thread beside the total', () => {
    const a = alignTurnCosts(users, [
      { turnId: 't1', prompt: '', userUuid: 'u1', costUsd: 0.0134, mainCostUsd: 0.0086, durationMs: 1 },
      { turnId: 't2', prompt: '', userUuid: 'u2', costUsd: 0.002, mainCostUsd: 0.002, durationMs: 1 },
    ]);
    const split = chatCostSplit({ costs: a.costs, extraCostUsd: a.extraCostUsd, extraMainCostUsd: a.extraMainCostUsd })!;
    expect(split.totalUsd).toBeCloseTo(0.0154, 10);
    expect(split.mainUsd).toBeCloseTo(0.0106, 10);
  });

  it('counts the turns whose prompt isn\'t in view (an earlier page), their main threads too', () => {
    const a = alignTurnCosts([users[1]], [
      { turnId: 't1', prompt: '', userUuid: 'u1', costUsd: 0.0134, mainCostUsd: 0.0086, durationMs: 1 },
      { turnId: 't2', prompt: '', userUuid: 'u2', costUsd: 0.002, mainCostUsd: 0.002, durationMs: 1 },
    ]);
    expect(a.extraMainCostUsd).toBeCloseTo(0.0086, 10);
    expect(chatCostSplit({ costs: a.costs, extraCostUsd: a.extraCostUsd, extraMainCostUsd: a.extraMainCostUsd })!.mainUsd).toBeCloseTo(0.0106, 10);
  });

  it('is nothing while a turn the total counts doesn\'t say its main thread\'s share (an older box agent)', () => {
    const older = alignTurnCosts(users, [
      { turnId: 't1', prompt: '', userUuid: 'u1', costUsd: 0.0134, durationMs: 1 },
      { turnId: 't2', prompt: '', userUuid: 'u2', costUsd: 0.002, mainCostUsd: 0.002, durationMs: 1 },
    ]);
    expect(chatCostSplit({ costs: older.costs, extraCostUsd: older.extraCostUsd, extraMainCostUsd: older.extraMainCostUsd })).toBeNull();
    const unplaced = alignTurnCosts([], [{ turnId: 't1', prompt: '', userUuid: 'u1', costUsd: 0.01, mainCostUsd: null, durationMs: 1 }]);
    expect(chatCostSplit({ costs: unplaced.costs, extraCostUsd: unplaced.extraCostUsd, extraMainCostUsd: unplaced.extraMainCostUsd })).toBeNull();
    expect(chatCostSplit({ costs: {}, extraCostUsd: 0 })).toBeNull();
  });

  it('takes a live turn\'s from its turn-end, as the box sends it', () => {
    const live: ChatState = { ...emptyChat, running: true, turnUserKey: 'user:u1' };
    const ended = applyEvent(live, { type: 'turn-end', costUsd: 0.0134, sessionCostUsd: 0.0134, mainCostUsd: 0.0086, durationMs: 10 });
    expect(chatCostSplit(ended)).toEqual({ mainUsd: 0.0086, totalUsd: 0.0134 });
    // An older agent's turn-end has no key: no split.
    const old = applyEvent(live, { type: 'turn-end', costUsd: 0.0134, sessionCostUsd: 0.0134, durationMs: 10 });
    expect(chatCostSplit(old)).toBeNull();
  });
});

describe('a stored /context answer from the box\'s history (context-usage)', () => {
  const entry = {
    type: 'context-usage', uuid: 'c1', at: '2026-11-18T17:08:51.094Z',
    usage: {
      model: 'claude-haiku-5-5', totalTokens: 52003, maxTokens: 1000000, percentage: 5,
      categories: [{ name: 'System prompt', tokens: 3107, kind: 'used' }, { name: 'MCP tools (deferred)', tokens: 217884, kind: 'deferred' }, { name: 'Messages', tokens: 32300, kind: 'used' }],
    },
  };

  it('is drawn as the markdown Claude writes for a live one, which the ring\'s breakdown reads', () => {
    const s = applyEvent(emptyChat, entry);
    const item = s.items[s.items.length - 1];
    expect(item.kind).toBe('text');
    const b = latestContextBreakdown(s.items)!;
    expect(b.model).toBe('claude-haiku-5-5');
    expect(b.tokens).toBe('52k / 1m (5%)');
    expect(b.categories).toEqual([
      { category: 'System prompt', tokens: '3.1k', percent: '0.3%' },
      // termag's own token format (contextUsage.ts formatTokens), not Claude's 217.9k.
      { category: 'MCP tools (deferred)', tokens: '218k', percent: '21.8%' },
      { category: 'Messages', tokens: '32.3k', percent: '3.2%' },
    ]);
  });

  it('is drawn once, and not at all with nothing to show', () => {
    const twice = applyEvent(applyEvent(emptyChat, entry), entry);
    expect(twice.items).toHaveLength(1);
    expect(applyEvent(emptyChat, { ...entry, usage: { ...entry.usage, categories: [] } }).items).toHaveLength(0);
    expect(applyEvent(emptyChat, { type: 'context-usage' }).items).toHaveLength(0);
  });
});
