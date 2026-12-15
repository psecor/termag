import { expect, it } from 'vitest';
import { chatTextPage } from './cliChatText';

const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const assistant = (content: unknown) => ({ type: 'assistant', message: { role: 'assistant', content } });

it('ignores provider internals in a stored page and reports a history gap', () => {
  const page = chatTextPage({ stored: true, historyIncomplete: true, entries: [
    user('This session is being continued from a previous conversation. Internal context.'),
    user('<system-reminder>internal</system-reminder>'),
    user([{ type: 'text', text: '<task-notification>internal</task-notification>' }, { type: 'text', text: 'Keep the prompt' }]),
    { ...user('internal'), cliHidden: true },
    { ...assistant('internal'), parent_tool_use_id: 'child' },
    assistant([{ type: 'thinking', text: 'internal' }, { type: 'tool_result', text: 'internal' }, { type: 'text', text: 'Keep the answer' }]),
  ] }, false);
  expect(page).toEqual({ stored: true, incomplete: true, next: null, messages: [
    { role: 'user', text: 'Keep the prompt' }, { role: 'assistant', text: 'Keep the answer' },
  ] });
});

it('keeps an assistant reply that starts with provider markup, while a legacy user marker stays out', () => {
  const page = chatTextPage({ entries: [
    user('<system-reminder>internal</system-reminder>'),
    assistant('<system-reminder>an example</system-reminder>\nIt is markup.'),
  ] }, false);
  expect(page.messages).toEqual([{ role: 'assistant', text: '<system-reminder>an example</system-reminder>\nIt is markup.' }]);
});

it('pages from a mid-turn entry only with its raw line anchor, else stops and reports incomplete', () => {
  const queued = { type: 'user', uuid: 'live-1', queued: true, message: { role: 'user', content: 'steer' } };
  const older = { type: 'user', uuid: 'user-0', message: { role: 'user', content: 'older' } };
  // Entries are oldest first: the anchor is the oldest entry on the page.
  expect(chatTextPage({ more: true, entries: [queued, older] }, false)).toMatchObject({ next: null, incomplete: true });
  expect(chatTextPage({ more: true, entries: [{ ...queued, anchor: 'att1' }, older] }, false)).toMatchObject({
    next: { before: 'att1' }, incomplete: false,
  });
  expect(chatTextPage({ more: true, entries: [older, queued] }, false)).toMatchObject({ next: { before: 'user-0' }, incomplete: false });
  // A Codex steering line is its own transcript line: its anchor is its uuid.
  const steer = { type: 'user', uuid: 's1', anchor: 's1', queued: true, message: { role: 'user', content: 'steer' } };
  expect(chatTextPage({ more: true, entries: [steer, older] }, false)).toMatchObject({ next: { before: 's1' }, incomplete: false });
});

it('appends a live replay once, preserving steering and completed assistant text', () => {
  const turnStart = { type: 'turn-start', text: 'Live prompt' };
  const turn = { head: [turnStart], events: [user('Live prompt'), assistant('Reply so far'),
    { ...user('Follow-up'), midTurn: true, uuid: 'u1' }, { ...user('Follow-up'), midTurn: true, uuid: 'u1' },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { text: 'Incomplete' } } },
  ].map(event => ({ event })) };
  expect(chatTextPage({ entries: [user('Earlier prompt')], turn }, false)).toEqual({
    stored: false, incomplete: true, next: null, messages: [
      { role: 'user', text: 'Earlier prompt' }, { role: 'user', text: 'Live prompt' },
      { role: 'assistant', text: 'Reply so far' }, { role: 'user', text: 'Follow-up' },
    ],
  });
});
