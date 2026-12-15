// Claude's context breakdown after every reply: the box's slim event, how the chat keeps it across a
// reload and drops it at a clear, and how the ring draws it.
import { describe, expect, it } from 'vitest';
import { applyEvent, currentReading, emptyChat, fromHistory, type TurnRecord } from './sdkChat';
import { contextReadingOf, readingView, ringIsCodex } from './contextReading';

// The box's event for Claude Code 2.1.330's get_context_usage (agent chat-runner.js contextBreakdownEvent).
const EVENT = {
  type: 'context-breakdown', model: 'claude-haiku-5-5', totalTokens: 19688, maxTokens: 1000000, percentage: 2, autoCompactThreshold: 967000,
  categories: [
    { name: 'System prompt', tokens: 3278, kind: 'used', id: 'system_prompt' },
    { name: 'System tools', tokens: 9357, kind: 'used', id: 'system_tools' },
    { name: 'MCP tools (deferred)', tokens: 2313, kind: 'deferred', id: 'mcp_tools_deferred' },
    { name: 'Skills', tokens: 2316, kind: 'used', id: 'skills' },
    { name: 'Messages', tokens: 4020, kind: 'used', id: 'messages' },
    { name: 'Autocompact buffer', tokens: 33000, kind: 'buffer', id: 'autocompact_buffer' },
    { name: 'Free space', tokens: 947312, kind: 'free', id: 'free_space' },
  ],
};

describe('readingView', () => {
  it('puts what fills the context first, largest first, then the buffer and free space; deferred tools aside', () => {
    const v = readingView(contextReadingOf(EVENT)!)!;
    expect(v.used).toBe(19688);
    expect(v.window).toBe(1000000);
    expect(v.rows.map(r => [r.name, r.tone, r.percent])).toEqual([
      ['System tools', 'tools', 0.9], ['Messages', 'messages', 0.4], ['System prompt', 'system', 0.3], ['Skills', 'skills', 0.2],
    ]);
    expect(v.reserved.map(r => [r.name, r.muted])).toEqual([['Autocompact buffer', true], ['Free space', true]]);
    expect(v.deferred).toBe(2313);
  });

  it('takes nothing that failed or doesn\'t parse', () => {
    expect(contextReadingOf({ type: 'context-breakdown', unavailable: true })).toBeNull();
    expect(contextReadingOf({ categories: [{ name: 'x', tokens: -1 }] })).toBeNull();
    expect(contextReadingOf(null)).toBeNull();
  });
});

describe('the chat keeps the newest breakdown (sdkChat.ts)', () => {
  const init = (id: string) => ({ type: 'system', subtype: 'init', session_id: id });
  it('from the live event, for the session it measured: hidden by a clear, back with Resume, gone with a compaction', () => {
    let s = applyEvent(applyEvent(emptyChat, init('sess-a')), EVENT);
    expect(currentReading(s)?.totalTokens).toBe(19688);
    s = applyEvent(s, { type: 'context-breakdown', unavailable: true });
    // A failed reading changes nothing.
    expect(currentReading(s)?.totalTokens).toBe(19688);
    s = applyEvent(s, { type: 'context-cleared', at: '2026-11-23T12:00:00Z' });
    expect(currentReading(s)).toBeNull();
    s = applyEvent(s, { type: 'context-resumed', at: '2026-11-23T12:00:00Z', sessionId: 'sess-a' });
    expect(currentReading(s)?.totalTokens).toBe(19688);
    s = applyEvent(s, { type: 'context-compacted', uuid: 'c1', at: '2026-11-23T12:05:00Z', preTokens: 19688 });
    expect(currentReading(s)).toBeNull();
  });

  it('never shows a breakdown of another session: a switch to another engine starts one (Bugbot, Devin, #2298)', () => {
    let s = applyEvent(applyEvent(emptyChat, init('sess-claude')), EVENT);
    s = applyEvent(s, init('sess-codex'));
    expect(currentReading(s)).toBeNull();
  });

  it('from the newest turn record after a reload, for that record\'s session only', () => {
    const records: TurnRecord[] = [{ turnId: 't1', prompt: 'hi', at: '2026-11-23T10:00:00Z', costUsd: 0.01, durationMs: 1, sessionId: 'sess-a', context: EVENT }];
    expect(currentReading(fromHistory([], 'sess-a', null, records))?.totalTokens).toBe(19688);
    // Cleared since: hidden, and a Resume of that session brings it back.
    const reopened = fromHistory([{ type: 'context-cleared', at: '2026-11-23T11:00:00Z' }], null, null, records);
    expect(currentReading(reopened)).toBeNull();
    expect(currentReading(applyEvent(reopened, { type: 'context-resumed', at: '2026-11-23T11:00:00Z', sessionId: 'sess-a' }))?.totalTokens).toBe(19688);
    // A later, unmeasured session resumed instead: not that session's breakdown (Devin, #2298).
    expect(currentReading(applyEvent(reopened, { type: 'context-resumed', at: '2026-11-23T11:00:00Z', sessionId: 'sess-b' }))).toBeNull();
    // Compacted since: another context in the same session.
    expect(currentReading(fromHistory([{ type: 'context-compacted', uuid: 'c1', at: '2026-11-23T11:00:00Z', preTokens: 1 }], 'sess-a', null, records))).toBeNull();
  });
});

describe('a Codex reading (Bugbot, #2298)', () => {
  it('is Codex\'s once Codex measured the context, and Claude\'s again after a Claude reply, whatever the model is called', () => {
    let s = applyEvent(emptyChat, { type: 'system', subtype: 'codex_context', tokens: 1000, window: 400000, model: 'gpt-6.2' });
    expect(s.usage?.contextFrom).toBe('codex');
    s = applyEvent(s, { type: 'assistant', message: { id: 'm1', model: 'accounts/fireworks/models/gpt-oss-120b', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } });
    expect(s.usage?.contextFrom ?? null).toBeNull();
  });
});

describe("a legacy Codex reading's manual compact (Devin, #2504)", () => {
  const at = '2026-12-03T09:00:00.000Z';
  const boundary = { type: 'context-compacted', uuid: 'compact', preTokens: 120_000, at };
  const reading = { type: 'system', subtype: 'codex_context', model: 'us.amazon.ergo-1.0', tokens: 45_000, window: 996_139 };
  const compact: TurnRecord = { turnId: 't2', sessionId: 'ergo', at, prompt: '/compact', costUsd: 0.4, durationMs: 1, sessionCostUsd: 0.4, compactWindow: 150_000 };
  const before: TurnRecord = { turnId: 't1', sessionId: 'ergo', at: '2026-12-03T08:59:00.000Z', userUuid: 'u1', prompt: 'fixture', costUsd: 0.01, durationMs: 1, sessionCostUsd: 0.01, compactWindow: 250_000 };

  it("takes the manual compact's threshold when its reading is the newest", () => {
    const entries = [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'fixture' } }, boundary, reading];
    expect(fromHistory(entries, 'ergo', null, [before, compact]).usage?.compactWindow).toBe(150_000);
  });

  it("does not lend it to a later turn's reading whose prompt a capped history cut", () => {
    const later: TurnRecord = { turnId: 't3', sessionId: 'ergo', at: '2026-12-03T09:30:00.000Z', userUuid: 'u3', prompt: 'a long turn', costUsd: 0.02, durationMs: 1, sessionCostUsd: 0.42, compactWindow: 900_000 };
    // The newest reading is t3's, but the cap kept only the compact divider ahead of it, not t3's prompt.
    expect(fromHistory([boundary, reading], 'ergo', null, [before, compact, later]).usage?.compactWindow).toBe(900_000);
  });
});

describe('ringIsCodex (Devin, #2298)', () => {
  it('is Codex\'s once Codex measured; a GPT pick counts only with nothing of Claude\'s to show', () => {
    expect(ringIsCodex({ contextFrom: 'codex', reading: false, breakdown: false, codexPick: false })).toBe(true);
    expect(ringIsCodex({ contextFrom: null, reading: false, breakdown: false, codexPick: true })).toBe(true);
    expect(ringIsCodex({ contextFrom: null, reading: false, breakdown: true, codexPick: true })).toBe(false);
    expect(ringIsCodex({ contextFrom: null, reading: true, breakdown: false, codexPick: true })).toBe(false);
    expect(ringIsCodex({ contextFrom: null, reading: false, breakdown: false, codexPick: false })).toBe(false);
  });
});

