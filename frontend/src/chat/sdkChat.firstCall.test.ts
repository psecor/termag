import { describe, expect, it } from 'vitest';
import { applyEvent, emptyChat, fromHistory, type ChatState } from './sdkChat';

// A turn's first main-thread call (ChatState.turnFirstCall), which the idle compaction tip reads (Devin, #2667): the
// context before the turn, as the idle sweep saw it, and what that first call wrote to the cache, not the turn's.
const fold = (events: unknown[], from: ChatState = emptyChat) => events.reduce<ChatState>((s, e) => applyEvent(s, e), from);
const prompt = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  type: 'assistant', ...extra, message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5, ...usage } },
});

describe('turnFirstCall', () => {
  const entries = [
    prompt('u1', 'First'),
    reply('m1', { cache_read_input_tokens: 0, cache_creation_input_tokens: 149_000 }),
    prompt('u2', 'Back after lunch'),
    reply('m2', { cache_read_input_tokens: 0, cache_creation_input_tokens: 151_000 }),
    // A later call in the turn caches the tool results it read: not the cold re-read.
    reply('m3', { cache_read_input_tokens: 151_000, cache_creation_input_tokens: 25_000 }),
    // A subagent's call has its own context.
    reply('m4', { cache_read_input_tokens: 0, cache_creation_input_tokens: 90_000 }, { parent_tool_use_id: 'toolu_1' }),
  ];

  it('keeps the context before the turn and its first call’s write, from history', () => {
    const s = fromHistory(entries, 'sess-1');
    expect(s.turnFirstCall).toEqual({ key: 'user:u2', keys: ['user:u2'], messageId: 'm2', before: 149_010, cacheWrite: 151_000 });
  });

  it('keeps the same on a live turn', () => {
    const s = fold([
      { type: 'turn-start', text: 'First' }, entries[1],
      { type: 'turn-start', text: 'Back after lunch' }, entries[3], entries[4], entries[5],
    ]);
    expect(s.turnFirstCall?.before).toBe(149_010);
    expect(s.turnFirstCall?.cacheWrite).toBe(151_000);
  });

  it("takes a live call's final usage over its stream's start, keeping the context before it", () => {
    const start = (id: string, usage: Record<string, number>) => ({ type: 'stream_event', event: { type: 'message_start', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 1, ...usage } } } });
    const s = fold([
      { type: 'turn-start', text: 'First' }, entries[1],
      { type: 'turn-start', text: 'Back after lunch' },
      // A placeholder with no prompt tokens is skipped; the start's write is replaced by the call's final one.
      start('m2', { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      start('m2', { cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000 }),
      entries[3],
    ]);
    expect(s.turnFirstCall).toEqual(expect.objectContaining({ messageId: 'm2', before: 149_010, cacheWrite: 151_000 }));
  });

  it("keeps the context before the call when a replay's turn-start draws the prompt again", () => {
    const s = fold([{ type: 'turn-start', text: 'Back after lunch' }, entries[3]], fromHistory(entries.slice(0, 4), 'sess-1'));
    expect(s.turnFirstCall).toEqual(expect.objectContaining({ before: 149_010, cacheWrite: 151_000, keys: ['user:u2', s.turnFirstCall!.key] }));
    expect(s.turnFirstCall!.key).not.toBe('user:u2');
  });

  it('forgets the call on Clear context, and a Resume puts it back', () => {
    const s = fromHistory(entries, 'sess-1');
    const cleared = applyEvent(s, { type: 'context-cleared', at: '2026-12-08T12:00:00.000Z' });
    expect(cleared.turnFirstCall).toBeNull();
    const resumed = applyEvent(cleared, { type: 'context-resumed', at: '2026-12-08T12:00:00.000Z', sessionId: 'sess-1' });
    expect(resumed.turnFirstCall).toEqual(s.turnFirstCall);
  });

  it('keeps the main-thread cost on a history-only last turn', () => {
    const s = fromHistory([prompt('u1', 'First')], 'sess-1', null, [
      { sessionId: 'sess-1', userUuid: 'u1', turnId: 't1', prompt: 'First', costUsd: 4, mainCostUsd: 2, sessionCostUsd: 4, durationMs: 1000, at: '2026-12-08T12:00:00.000Z' },
    ]);
    expect(s.lastTurn?.mainCostUsd).toBe(2);
  });

  it("keeps every record's end on turnEnds, a stopped turn's with no price too", () => {
    const s = fromHistory([prompt('u2', 'Again')], 'sess-1', null, [
      { sessionId: 'sess-1', userUuid: 'u0', turnId: 't0', prompt: 'Older', costUsd: 3, sessionCostUsd: 3, durationMs: 1000, at: '2026-12-08T10:00:00.000Z' },
      { sessionId: 'sess-1', userUuid: 'u1', turnId: 't1', prompt: 'Stopped', costUsd: null, sessionCostUsd: null, durationMs: null, at: '2026-12-08T11:30:00.000Z' },
      { sessionId: 'sess-1', userUuid: 'u2', turnId: 't2', prompt: 'Again', costUsd: 2, sessionCostUsd: 5, durationMs: 60_000, at: '2026-12-08T11:33:00.000Z' },
    ]);
    expect(s.turnEnds).toEqual(['2026-12-08T10:00:00.000Z', '2026-12-08T11:30:00.000Z', '2026-12-08T11:33:00.000Z']);
  });
});
