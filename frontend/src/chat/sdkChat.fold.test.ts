// The item index fromHistory folds a transcript with (sdkChat.ts): folding
// with it must be the fold it replaces, and a transcript that loses an item in
// the middle must not send a later lookup to the wrong one.
import { describe, expect, it } from 'vitest';
import { applyEvent, emptyChat, foldIndex, fromHistory, type ChatState } from './sdkChat';

const se = (event: object) => ({ type: 'stream_event', event });

/** One turn as Claude Code streams it: a prompt, a Read call, its result, the turn's end. */
function call(n: number): unknown[] {
  const mid = `m${n}`;
  const id = `t${n}`;
  return [
    { type: 'turn-start', text: `question ${n}` },
    se({ type: 'message_start', message: { id: mid } }),
    se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Looking ${n}` } }),
    se({ type: 'content_block_stop', index: 0 }),
    se({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id, name: 'Read', input: {} } }),
    se({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: `{"file_path":"f${n}.ts"}` } }),
    se({ type: 'content_block_stop', index: 1 }),
    { type: 'assistant', message: { id: mid, content: [{ type: 'text', text: `Looking ${n}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `f${n}.ts` } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `line ${n}`, is_error: false }] } },
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.001 },
    { type: 'turn-end', exitCode: 0 },
  ];
}

const transcript = (turns: number) => Array.from({ length: turns }, (_, i) => call(i + 1)).flat();

describe('the fold index', () => {
  it('folds a long transcript exactly as looking each event up did', () => {
    const events = transcript(200);
    const indexed = fromHistory(events, 's1');
    const searched = events.reduce<ChatState>((s, e) => applyEvent(s, e), { ...emptyChat, sessionId: 's1' });
    // The session's cost is fromHistory's own (it prices the turn records), not the fold's.
    const folded = (s: ChatState) => ({ ...s, sessionCostUsd: null, clearedSessionCostUsd: null });
    expect(folded(indexed)).toEqual(folded(searched));
    expect(indexed.items.filter(i => i.kind === 'tool')).toHaveLength(200);
    // Every call carries its own result, not the one before it.
    expect(indexed.items.flatMap(i => (i.kind === 'tool' ? [[i.id, i.result] as const] : [])).slice(0, 3))
      .toEqual([['t1', 'line 1'], ['t2', 'line 2'], ['t3', 'line 3']]);
  });

  it('finds a user bubble appended straight into the array, so a repeated uuid dedupes as unindexed', () => {
    // The index only holds what `upsert` made: this bubble came in by append.
    const events = [
      { type: 'turn-start', text: 'question' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'answer' }] } },
      { type: 'user', uuid: 'q1', message: { role: 'user', content: 'queued one' }, queued: true },
      { type: 'user', uuid: 'q1', message: { role: 'user', content: 'queued one' }, isReplay: true },
    ];
    const idx = foldIndex();
    const indexed = events.reduce<ChatState>((s, e) => applyEvent(s, e, idx), emptyChat);
    const searched = events.reduce<ChatState>((s, e) => applyEvent(s, e), emptyChat);
    expect(indexed.items).toEqual(searched.items);
    expect(indexed.items.filter(i => i.key === 'user:q1')).toHaveLength(1);
  });

  it('dedupes a repeated uuid inside one indexed history fold, as the unindexed fold does', () => {
    const events = [
      { type: 'turn-start', text: 'first' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'answer' }] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'same line' } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'answer two' }] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'same line' } },
    ];
    const indexed = fromHistory(events, 's1');
    const searched = events.reduce<ChatState>((s, e) => applyEvent(s, e), { ...emptyChat, sessionId: 's1' });
    expect(indexed.items).toEqual(searched.items);
    expect(indexed.items.filter(i => i.key === 'user:u1')).toHaveLength(1);
  });

  it('keeps one item per distinct key across many appends and upserts, in one pass', () => {
    // Distinct text blocks take the index's fast path (no scan), user lines the
    // scan: every item still lands once (Devin on #1974).
    const events: unknown[] = [];
    for (let i = 0; i < 100; i++) {
      events.push(
        { type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: `answer ${i}` }] } },
        { type: 'user', uuid: `u${i}`, message: { role: 'user', content: `question ${i}` } },
      );
    }
    const idx = foldIndex();
    const folded = events.reduce<ChatState>((s, e) => applyEvent(s, e, idx), emptyChat);
    const keys = folded.items.map(i => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(folded.items).toHaveLength(200);
    expect(folded.items.filter(i => i.key === 'user:u0')).toHaveLength(1);
  });

  it('finds items again after one is removed from the middle', () => {
    const idx = foldIndex();
    let state = transcript(3).reduce<ChatState>((s, e) => applyEvent(s, e, idx), emptyChat);
    // The live pending bubble goes from the middle when its turn starts.
    state = { ...state, items: state.items.filter(it => !(it.kind === 'tool' && it.id === 't1')) };
    state = applyEvent(state, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: 'again 3', is_error: false }] } }, idx);
    expect(state.items.flatMap(i => (i.kind === 'tool' ? [[i.id, i.result] as const] : [])))
      .toEqual([['t2', 'line 2'], ['t3', 'again 3']]);
  });
});
