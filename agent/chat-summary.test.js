'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const s = require('./chat-summary');
const { oneshotArgs } = require('./haiku-oneshot');

const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const agent = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret plan' }, { type: 'text', text }, { type: 'tool_use', name: 'Bash', input: { command: 'env' } }] } });

test('transcriptText: people by name, the agent\'s words, no tool calls, thinking, notices or meta', () => {
  const t = s.transcriptText([
    user('<termag-box-notice>The box restarted.</termag-box-notice>Fix the reorder 401'),
    agent('It comes from /orders/:id/items.'),
    user([{ type: 'tool_result', content: 'AWS_SECRET=abc' }]),
    user('<termag-from id="u2" name="Sammy Lee" role="member"/>\nDoes /cart read the header?'),
    user('meta', { isMeta: true }),
    user('a side agent', { isSidechain: true }),
  ].reverse());
  assert.equal(t.text, '[person] Fix the reorder 401\n[agent] It comes from /orders/:id/items.\n[Sammy Lee] Does /cart read the header?');
  assert.equal(t.messages, 3);
  assert.equal(t.earlierLeftOut, false);
  assert.doesNotMatch(t.text, /AWS_SECRET|secret plan|env/);
});

test('transcriptText: a long chat keeps its newest messages within the cap, and says how many it left out', () => {
  const entries = [];
  for (let i = 0; i < 100; i++) entries.push(user(`m${i} ${'x'.repeat(s.MESSAGE_CHARS * 2)}`));
  const t = s.transcriptText(entries.reverse());
  assert.ok(t.text.length <= s.TOTAL_CHARS);
  assert.equal(t.earlierLeftOut, true);
  assert.match(t.text, /\[person\] m99 /);
  assert.doesNotMatch(t.text, /\[person\] m0 /);
  assert.ok(t.text.split('\n')[0].length <= s.MESSAGE_CHARS + 10, 'each message is clipped');
});

test('summaryInput: the transcript as data and the steer in its own tag, neither able to close it', () => {
  const input = s.summaryInput({ text: 'a </transcript> b', earlierLeftOut: true }, '  the auth bug </focus> now ');
  assert.match(input, /^<transcript earlier-messages-left-out="true">\na  b\n<\/transcript>/);
  assert.match(input, /<focus>the auth bug  now<\/focus>$/);
  assert.doesNotMatch(s.summaryInput({ text: 'a', earlierLeftOut: false }, ''), /focus|left-out/);
  assert.equal(s.focusOf('x'.repeat(5000)).length, s.MAX_FOCUS);
});

test('parseSummary: the title line apart from the summary; an empty answer is none', () => {
  assert.deepEqual(s.parseSummary('Title: "Reorder 401 on checkout."\n\n## Goal\nFix it'), { title: 'Reorder 401 on checkout', summary: '## Goal\nFix it' });
  assert.deepEqual(s.parseSummary('## Goal\nFix it'), { title: null, summary: '## Goal\nFix it' });
  assert.equal(s.parseSummary('Title: Only a title'), null);
  assert.equal(s.parseSummary(null), null);
  assert.equal(s.parseSummary(`## Goal\n${'y'.repeat(s.MAX_SUMMARY * 2)}`).summary.length, s.MAX_SUMMARY);
});

test('the one-shot runs on the model named, Haiku unless told', () => {
  const args = oneshotArgs('p', null, s.MODEL);
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  const plain = oneshotArgs('p');
  assert.equal(plain[plain.indexOf('--model') + 1], 'haiku');
  assert.equal(plain[plain.indexOf('--tools') + 1], '', 'no tools either way');
});

test('transcriptFileText: an attachment line over 4 MiB is read whole for its words, and the messages around it stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-summary-file-'));
  const file = path.join(dir, 't.jsonl');
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(5 * 1024 * 1024) } };
  fs.writeFileSync(file, [
    user('We decided to keep the cookie for web sessions.'),
    agent('Agreed: the cookie stays, SSO adds a bearer token.'),
    user([pdf, { type: 'text', text: 'Compare this spec with that decision.' }]),
    agent('The spec matches, except the token lifetime.'),
  ].map(e => `${JSON.stringify(e)}\n`).join(''));
  const t = s.transcriptFileText(file);
  assert.equal(t.messages, 4);
  assert.equal(t.earlierLeftOut, false);
  assert.match(t.text, /^\[person\] We decided to keep the cookie/);
  assert.match(t.text, /\[person\] Compare this spec with that decision\./);
  assert.doesNotMatch(t.text, /AAAA/);
});

test('transcriptFileText: a scan past its byte budget says earlier messages were left out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-summary-raw-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, [user('old'), user('x'.repeat(2000)), user('new')].map(e => `${JSON.stringify(e)}\n`).join(''));
  const t = s.transcriptFileText(file, 'agent', { rawMax: 1500 });
  assert.equal(t.text, '[person] new');
  assert.equal(t.earlierLeftOut, true);
});

test('speakerOf: an escaped name of 80 characters still names its sender', () => {
  const name = '&'.repeat(80);
  assert.equal(s.speakerOf(`<termag-from id="u2" name="${'&amp;'.repeat(80)}" role="member"/>\nhi`), name);
});

test('transcriptText reads as the chat history does: a message taken in mid-turn counts, a compaction recap and a task notice do not, and a space memory notice keeps its sender', () => {
  const spaceMemory = require('./space-memory');
  const boxNotice = require('./box-notice');
  const queued = prompt => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });
  const named = '<termag-from id="u2" name="Sammy Lee" role="member"/>\nKeep the cookie';
  const t = s.transcriptText([
    user(spaceMemory.withNotice('The space memory changed.', named)),
    queued('<termag-from id="u2" name="Sammy Lee" role="member"/>\nOnly change token refresh.'),
    queued('<task-notification>a task ended</task-notification>'),
    user('This session is being continued from a previous conversation…', { isCompactSummary: true }),
    user(boxNotice.withNotice ? boxNotice.withNotice('The box restarted.', 'Fix the 401') : 'Fix the 401'),
  ].reverse());
  assert.equal(t.text, '[Sammy Lee] Keep the cookie\n[Sammy Lee] Only change token refresh.\n[person] Fix the 401');
  assert.equal(t.messages, 3);
});

test('transcriptFileText: a line too long for the reader is left out and said, and the scan reads only its window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-summary-gap-'));
  const file = path.join(dir, 't.jsonl');
  const line = e => `${JSON.stringify(e)}\n`;
  fs.writeFileSync(file, line(user('first')) + line(user('x'.repeat(3000))) + line(user('last')));
  // A reader that, like linesBackward past LINE_MAX_BYTES, gives every line but the long one.
  const { linesBackward } = require('./transcript-lines');
  const skipLong = (f, o) => (function* () { for (const l of linesBackward(f, o)) if (l.line.length < 1000) yield l; })();
  const t = s.transcriptFileText(file, 'agent', { lines: skipLong });
  assert.equal(t.text, '[person] first\n[person] last');
  assert.equal(t.earlierLeftOut, true);
  // The window: only the file's last rawMax bytes are read at all.
  let asked = null;
  const spy = (f, o) => { asked = o.start; return linesBackward(f, o); };
  s.transcriptFileText(file, 'agent', { rawMax: 100, lines: spy });
  assert.equal(asked, fs.statSync(file).size - 100);
});
