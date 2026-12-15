'use strict';
// codex-events.js: Codex 0.169.0's recorded app-server stream (fixtures/codex/0.169.0/) as Claude's stream-json.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCodexNormalizer, commandText, nameOf, inputOf, usageOf } = require('./codex-events');

const recording = name => fs.readFileSync(path.join(__dirname, 'fixtures/codex/0.169.0', `${name}.jsonl`), 'utf8').split('\n').filter(Boolean);
function normalise(lines, opts = {}) {
  const n = createCodexNormalizer({ now: () => Date.parse('2026-11-17T19:00:00Z'), turnTag: 't1', ...opts });
  const out = [];
  for (const l of lines) out.push(...n.push(l));
  out.push(...n.end());
  return out;
}
const blocks = events => events.filter(e => e.type === 'assistant').flatMap(e => e.message.content);
const results = events => events.filter(e => e.type === 'user').flatMap(e => e.message.content);

test('a late steer preserves the interrupted text before the completed replacement', () => {
  const n = createCodexNormalizer();
  const push = (method, params) => n.push(JSON.stringify({ method, params }));
  const start = id => push('item/started', { item: { type: 'agentMessage', id } });
  const delta = (itemId, text) => push('item/agentMessage/delta', { itemId, delta: text });
  const complete = (id, text) => push('item/completed', { item: { type: 'agentMessage', id, text } });
  const [original] = start('original');
  delta('original', 'original partial');
  n.push(JSON.stringify({ termag: 'steered', text: 'replace the answer', uuid: 'steer' }));
  const [stop, partial, replacement] = start('replacement');
  assert.equal(stop.event.type, 'content_block_stop');
  assert.equal(partial.message.id, original.event.message.id);
  assert.equal(partial.message.content[0].text, 'original partial');
  assert.equal(replacement.event.type, 'message_start');
  delta('replacement', 'replacement answer');
  const answer = complete('replacement', 'replacement answer');
  assert.deepEqual(blocks(answer), [{ type: 'text', text: 'replacement answer' }]);

  const result = n.push(JSON.stringify({ termag: 'result', status: 'completed' }));
  assert.equal(result.length, 1);
  assert.equal(result[0].result, 'replacement answer');
  assert.deepEqual(n.end(), []);
});

test('a successful turn with only partial text still preserves it as the result', () => {
  const events = normalise([
    JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'partial', delta: 'words so far' } }),
    JSON.stringify({ termag: 'result', status: 'completed' }),
  ]);
  assert.deepEqual(blocks(events), [{ type: 'text', text: 'words so far' }]);
  assert.equal(events.at(-1).result, 'words so far');
});

test('flushing partial text cannot overwrite a replacement reported only as completed', () => {
  const events = normalise([
    JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'original', delta: 'original partial' } }),
    JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'replacement', text: 'replacement answer' } } }),
    JSON.stringify({ termag: 'result', status: 'completed' }),
  ]);
  assert.equal(events.at(-1).result, 'replacement answer');
  // And the replacement follows the partial it replaced, not the other way
  // round: the transcript saves the assistant lines in this order.
  assert.deepEqual(blocks(events).filter(b => b.type === 'text').map(b => b.text), ['original partial', 'replacement answer']);
});

test('the saved transcript keeps the original partial before the replacement reported only as completed', () => {
  const os = require('node:os');
  const { createTranscriptTee } = require('./chat-turn');
  const session = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const n = createCodexNormalizer({ turnTag: 't1' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tee-order-'));
  try {
    const tee = createTranscriptTee(dir, 'replace the answer');
    const feed = events => { for (const ev of events) tee.push(ev); };
    feed(n.push(JSON.stringify({ termag: 'ready', sessionId: session })));
    feed(n.push(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'original', delta: 'original partial' } })));
    feed(n.push(JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'replacement', text: 'replacement answer' } } })));
    feed(n.push(JSON.stringify({ termag: 'result', status: 'completed' })));
    const lines = fs.readFileSync(path.join(dir, `${session}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.filter(l => l.type === 'assistant').map(l => l.message.content[0].text), ['original partial', 'replacement answer']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('two messages that overlap without a steer each keep their completed text, in order', () => {
  // Codex can interleave agent messages on one thread (an async delivery beside
  // the answer). Without a steer, a later item/started is not a cut-off: the
  // earlier message's own item/completed still carries its full text.
  const n = createCodexNormalizer({ turnTag: 't1' });
  const events = [];
  const push = (method, params) => events.push(...n.push(JSON.stringify({ method, params })));
  push('item/started', { item: { type: 'agentMessage', id: 'first' } });
  push('item/agentMessage/delta', { itemId: 'first', delta: 'first partial' });
  push('item/started', { item: { type: 'agentMessage', id: 'second' } });
  push('item/agentMessage/delta', { itemId: 'second', delta: 'second partial' });
  push('item/completed', { item: { type: 'agentMessage', id: 'first', text: 'first answer' } });
  push('item/completed', { item: { type: 'agentMessage', id: 'second', text: 'second answer' } });
  events.push(...n.end());
  assert.deepEqual(blocks(events).filter(b => b.type === 'text').map(b => b.text), ['first answer', 'second answer']);
  // The chat keys each streamed item and its completed replacement by the message_start id
  // (frontend/src/chat/sdkChat.ts, streamEvent/assistantEvent), so the two replies must be
  // distinct streams and each completion must carry only its own text: an index-0 delta alone
  // can never say which reply it belongs to, and only the ids keep the final bubbles apart.
  const starts = events.filter(e => e.type === 'stream_event' && e.event.type === 'message_start');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].event.message.id, starts[1].event.message.id);
  const answers = events.filter(e => e.type === 'assistant');
  assert.deepEqual(answers.map(a => [a.message.id, a.message.content[0].text]), [
    [starts[0].event.message.id, 'first answer'],
    [starts[1].event.message.id, 'second answer'],
  ]);
});

test('a full-access turn: init on the codex engine, thinking, Bash and Write with their results, the answer streamed and then whole, the result', () => {
  const events = normalise(recording('full-tools'));
  const init = events[0];
  assert.deepEqual(init, { type: 'system', subtype: 'init', session_id: '01a1eae7-dd4b-71d0-a5bb-5974b4b852df', cwd: '/w/p1', model: 'gpt-6.1-sol', engine: 'codex', backend: 'bedrock' });
  const content = blocks(events);
  assert.equal(content[0].type, 'thinking');
  assert.match(content[0].thinking, /Looking at the checkout/);
  const tools = content.filter(b => b.type === 'tool_use');
  assert.deepEqual(tools.map(t => [t.name, t.input]), [
    ['Bash', { command: 'ls -1' }],
    ['Write', { file_path: '/w/p1/NOTES.md', content: '# Notes\nhello\n' }],
  ]);
  const outs = results(events);
  assert.deepEqual(outs.map(r => [r.tool_use_id, r.content, r.is_error === true]), [
    [tools[0].id, 'README\n', false],
    [tools[1].id, 'Edited /w/p1/NOTES.md', false],
  ]);
  // The answer: Claude's partial-message events, then the same message whole, under one id.
  const streamed = events.filter(e => e.type === 'stream_event');
  assert.equal(streamed[0].event.type, 'message_start');
  const id = streamed[0].event.message.id;
  assert.equal(streamed[1].event.content_block.type, 'text');
  const deltas = streamed.filter(e => e.event.type === 'content_block_delta').map(e => e.event.delta.text);
  assert.ok(deltas.length > 3, 'word by word');
  assert.equal(deltas.join(''), 'The folder has a README, and I added NOTES.md with a heading.');
  assert.equal(streamed.at(-1).event.type, 'content_block_stop');
  const whole = events.filter(e => e.type === 'assistant' && e.message.id === id);
  assert.equal(whole.length, 1);
  assert.deepEqual(whole[0].message.content, [{ type: 'text', text: deltas.join('') }]);
  assert.ok(events.indexOf(whole[0]) > events.indexOf(streamed.at(-1)));
  const result = events.at(-1);
  assert.deepEqual(result, {
    type: 'result', subtype: 'success', is_error: false, result: deltas.join(''), session_id: init.session_id,
    usage: { input_tokens: 400, output_tokens: 60, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 },
    // Billed on Bedrock (the gateway's route), never OpenAI: what the pricing table prices it by.
    backend: 'bedrock', model: 'gpt-6.1-sol',
  });
  // Every event of the turn names the session, as Claude's do.
  assert.ok(events.every(e => e.session_id === init.session_id));
});

test('an automatic or manual compaction records one boundary and then its new context size', () => {
  const n = createCodexNormalizer();
  const push = (method, params) => n.push(JSON.stringify({ method, params }));
  const usage = tokens => push('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: tokens }, total: { totalTokens: 3000000 }, modelContextWindow: 258400 } });
  const item = { item: { type: 'contextCompaction', id: 'cmp-1' } };
  assert.equal(usage(120000)[0].tokens, 120000);
  assert.equal(push('item/started', item)[0].status, 'compacting');
  assert.deepEqual(usage(5000), []);
  const [boundary, context] = push('item/completed', item);
  assert.equal(boundary.subtype, 'compact_boundary');
  assert.equal(boundary.compact_metadata.pre_tokens, 120000);
  assert.equal(context.tokens, 5000);
  assert.equal(context.window, 258400);
});

test("a Codex compact transcript carries its reading's own threshold through history", () => {
  const { createTranscriptTee } = require('./chat-turn');
  const { historyEntries } = require('./chat-runner');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'codex-compact-context-'));
  try {
    const session = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
    const model = 'us.amazon.ergo-1.0';
    const n = createCodexNormalizer();
    const tee = createTranscriptTee(dir, '', { compactWindow: 150_000 });
    const push = frame => n.push(JSON.stringify(frame)).forEach(ev => tee.push(ev));
    push({ termag: 'ready', sessionId: session, model });
    const params = { threadId: session, turnId: 'compact', item: { type: 'contextCompaction', id: 'cmp' } };
    push({ method: 'item/started', params });
    push({ method: 'thread/tokenUsage/updated', params: {
      threadId: session, turnId: 'compact',
      tokenUsage: { last: { totalTokens: 45_000 }, total: { totalTokens: 290_000 }, modelContextWindow: 996_139 },
    } });
    push({ method: 'item/completed', params });
    const entries = historyEntries(fs.readFileSync(tee.file(), 'utf8'));
    assert.equal(entries[0].type, 'context-compacted');
    assert.deepEqual(entries[1], {
      type: 'system', subtype: 'codex_context', tokens: 45_000, window: 996_139, model, compactWindow: 150_000,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a resume reading delivered during a compact supplies only the pre-compact size', () => {
  const n = createCodexNormalizer();
  const item = { turnId: 'new', item: { type: 'contextCompaction', id: 'cmp' } };
  const push = (method, params) => n.push(JSON.stringify({ method, params }));
  push('item/started', item);
  push('thread/tokenUsage/updated', { turnId: 'previous', tokenUsage: { last: { totalTokens: 90_000 }, modelContextWindow: 996_139 } });
  const events = push('item/completed', item);
  assert.deepEqual(events.map(e => e.subtype), ['compact_boundary']);
  assert.equal(events[0].compact_metadata.pre_tokens, 90_000);
});

test('message ids are unique across a session\'s turns: each turn is a new normaliser with its own tag', () => {
  const a = normalise(recording('full-tools'), { turnTag: 'aaaa' }).filter(e => e.type === 'assistant').map(e => e.message.id);
  const b = normalise(recording('resume-read'), { turnTag: 'bbbb' }).filter(e => e.type === 'assistant').map(e => e.message.id);
  assert.equal(new Set([...a, ...b]).size, a.length + b.length);
});

test('a read-only turn Codex refused: no tool shows (none ran), the answer and result do', () => {
  const events = normalise(recording('read-only-refused'));
  assert.equal(blocks(events).filter(b => b.type === 'tool_use').length, 0);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).is_error, false);
});

test('a stop mid-command: the words so far, the command, and its result as stopped; no result line (the wrapper says stopped)', () => {
  const events = normalise(recording('stop-mid-command'));
  const tool = blocks(events).find(b => b.type === 'tool_use');
  assert.deepEqual([tool.name, tool.input], ['Bash', { command: 'sleep 30; echo finished' }]);
  const r = results(events).find(x => x.tool_use_id === tool.id);
  assert.deepEqual([r.content, r.is_error], ['Stopped before it finished', true]);
  assert.ok(!events.some(e => e.type === 'result'));
});

test("an interrupted or failed turn's result is an error, with Codex's message", () => {
  const ready = JSON.stringify({ termag: 'ready', sessionId: '01a1eae7-dd4b-71d0-a5bb-5974b4b852df' });
  const stopped = normalise([ready, JSON.stringify({ termag: 'result', status: 'interrupted' })]).at(-1);
  assert.deepEqual([stopped.subtype, stopped.is_error, stopped.result], ['error_during_execution', true, 'Interrupted']);
  const failed = normalise([ready, JSON.stringify({ termag: 'result', status: 'failed', error: 'stream disconnected before completion' })]).at(-1);
  assert.deepEqual([failed.is_error, failed.result], [true, 'stream disconnected before completion']);
});

test('the other tools: an MCP call, a web search, a declined command, a failed one, a multi-file patch, and a plan as TodoWrite', () => {
  const th = { threadId: '01a1eae7-dd4b-71d0-a5bb-5974b4b852df', turnId: 'u' };
  const note = (method, params) => JSON.stringify({ method, params: { ...th, ...params } });
  const events = normalise([
    JSON.stringify({ termag: 'ready', sessionId: '01a1eae7-dd4b-71d0-a5bb-5974b4b852df' }),
    note('item/completed', { item: { type: 'mcpToolCall', id: 'm1', server: 'example-org', tool: 'get-flags', status: 'completed', arguments: { projectKey: 'termag' }, result: { content: [{ type: 'text', text: '3 flags' }], structuredContent: null }, error: null } }),
    note('item/started', { item: { type: 'webSearch', id: 'w1', query: 'codex app-server' } }),
    note('item/completed', { item: { type: 'webSearch', id: 'w1', query: 'codex app-server' } }),
    note('item/completed', { item: { type: 'commandExecution', id: 'c1', command: "/bin/bash -lc 'rm -rf build'", commandActions: [], status: 'declined', aggregatedOutput: null, exitCode: null } }),
    note('item/completed', { item: { type: 'commandExecution', id: 'c2', command: 'npm test', commandActions: [{ type: 'unknown', command: 'npm test' }], status: 'completed', aggregatedOutput: '1 failing\n', exitCode: 1 } }),
    note('item/completed', { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: '/w/a.js', kind: { type: 'update', move_path: null }, diff: '@@' }, { path: '/w/b.js', kind: { type: 'delete' }, diff: '' }] } }),
    note('turn/plan/updated', { explanation: null, plan: [{ step: 'Read the code', status: 'completed' }, { step: 'Fix it', status: 'inProgress' }] }),
  ]);
  const tools = blocks(events).filter(b => b.type === 'tool_use');
  assert.deepEqual(tools.map(t => t.name), ['mcp__example-org__get-flags', 'WebSearch', 'Bash', 'Bash', 'Edit', 'TodoWrite']);
  assert.deepEqual(tools[0].input, { projectKey: 'termag' });
  assert.deepEqual(tools[1].input, { query: 'codex app-server' });
  assert.deepEqual(tools[2].input, { command: 'rm -rf build' });
  assert.deepEqual(tools[4].input, { file_path: '/w/a.js', files: ['/w/a.js', '/w/b.js'] });
  assert.deepEqual(tools[5].input.todos, [
    { content: 'Read the code', status: 'completed', activeForm: 'Read the code' },
    { content: 'Fix it', status: 'in_progress', activeForm: 'Fix it' },
  ]);
  const byId = Object.fromEntries(results(events).map(r => [r.tool_use_id, r]));
  assert.equal(byId.m1.content, '3 flags');
  assert.equal(byId.w1.content, 'Searched');
  assert.deepEqual([byId.c1.content, byId.c1.is_error], ['Declined: Codex did not run it', true]);
  assert.deepEqual([byId.c2.content, byId.c2.is_error], ['1 failing\nexit 1', true]);
  assert.equal(byId.f1.content, 'Edited /w/a.js, /w/b.js');
  // One tool_use per tool, whether it was heard of started or only complete.
  assert.equal(tools.filter(t => t.id === 'w1').length, 1);
});

test('the helpers: a login shell wrapper comes off the command, names and inputs per kind, usage without the cached part', () => {
  assert.equal(commandText({ command: "/bin/zsh -lc 'echo '\\''hi'\\'''", commandActions: [] }), "echo 'hi'");
  assert.equal(commandText({ command: '/bin/zsh -lc \'ls\'', commandActions: [{ type: 'listFiles', command: 'ls -1' }] }), 'ls -1');
  assert.equal(commandText({ command: 'git status', commandActions: [] }), 'git status');
  assert.equal(nameOf({ type: 'imageView', path: '/w/a.png' }), 'Read');
  assert.deepEqual(inputOf({ type: 'imageView', path: '/w/a.png' }), { file_path: '/w/a.png' });
  assert.equal(nameOf({ type: 'collabAgentToolCall', tool: 'wait' }), 'wait');
  assert.deepEqual(usageOf({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 }), { input_tokens: 6, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 });
  // A cache write counts in neither the input nor the read: it is its own count, priced once (Bugbot on #2366).
  assert.deepEqual(usageOf({ inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 3, outputTokens: 2 }), { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 });
  assert.equal(usageOf(null), undefined);
});

test('nothing but the turn: the person\'s own message, token usage and lines that aren\'t JSON make no events', () => {
  const n = createCodexNormalizer({ turnTag: 't' });
  assert.deepEqual(n.push('not json'), []);
  assert.deepEqual(n.push(JSON.stringify({ method: 'item/completed', params: { item: { type: 'userMessage', id: 'u', content: [] } } })), []);
  assert.deepEqual(n.push(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { tokenUsage: {} } })), []);
  assert.deepEqual(n.push(JSON.stringify({ termag: 'approval', method: 'item/commandExecution/requestApproval', allowed: false })), []);
});

test("a turn whose model API is unreachable: each of Codex's `error` notices with willRetry is an api_retry, so the chat shows it retrying; a final error is left to the result", () => {
  // Recorded with the provider's base_url on a closed port: Codex reconnects for ever (unbounded_connection_retries).
  const events = normalise(recording('reconnecting'));
  const retries = events.filter(e => e.type === 'system' && e.subtype === 'api_retry');
  assert.equal(retries.length, 3);
  assert.deepEqual(retries[0], { type: 'system', subtype: 'api_retry', engine: 'codex', error: 'Reconnecting... waiting for network', session_id: '01a1eb2f-fa30-73c0-811b-6cfda35ba916' });
  assert.deepEqual(normalise(['{"method":"error","params":{"error":{"message":"stream ended"},"willRetry":false}}']), []);
});

test('compact completion without item start keeps a reading only from its own turn', () => {
  for (const turnId of ['old', 'current']) {
    const n = createCodexNormalizer();
    const push = (method, params) => n.push(JSON.stringify({ method, params }));
    push('thread/tokenUsage/updated', { turnId, tokenUsage: { last: { totalTokens: 5000 }, modelContextWindow: 258400 } });
    const events = push('item/completed', { turnId: 'current', item: { type: 'contextCompaction', id: 'cmp' } });
    assert.equal(events[0].subtype, 'compact_boundary');
    assert.equal(events[1]?.tokens, turnId === 'current' ? 5000 : undefined);
  }
});

// Recorded from Codex 0.170.0 against a local Responses endpoint: a child reads GUIDE.md,
// reports back, and the parent finishes its wait and answers independently.
test('native child work stays in its own transcript, and only a spawn makes an Agent row', () => {
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/codex/0.170.0/subagent.jsonl'), 'utf8').trim().split('\n');
  const events = normalise(lines);
  const parent = events.filter(e => !e.parent_tool_use_id);
  const tools = blocks(parent).filter(b => b.type === 'tool_use');
  assert.deepEqual(tools.map(b => b.name), ['Agent', 'wait']);
  const [agent] = tools;
  assert.equal(agent.input.description, 'review guide');
  const child = events.filter(e => e.parent_tool_use_id === agent.id);
  assert.ok(child.every(e => e.termag_agent_id === agent.input.codexThreadId));
  assert.ok(blocks(child).some(b => b.name === 'Bash' && b.input.command.includes('GUIDE.md')));
  assert.match(results(parent).find(r => r.tool_use_id === agent.id).content, /The guide opens with installation steps/);
  assert.equal(parent.filter(e => e.type === 'result').length, 1);
});

test('a foreign thread cannot inject messages, and a child failure never settles its parent', () => {
  const parent = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const id = '01a1f5ff-40ea-7391-9606-88fe6febe8b1';
  const n = createCodexNormalizer();
  n.push(JSON.stringify({ termag: 'ready', sessionId: parent }));
  const note = (threadId, method, params) => n.push(JSON.stringify({ method, params: { threadId, ...params } }));
  assert.deepEqual(note(id, 'item/completed', { item: { type: 'agentMessage', id: 'x', text: 'other thread' } }), []);
  const item = { type: 'subAgentActivity', kind: 'started', id: 'spawn-1', agentThreadId: id };
  assert.equal(note(parent, 'item/started', { item }).length, 1);
  assert.deepEqual(note(parent, 'item/completed', { item }), []);
  const ended = note(id, 'turn/completed', { turn: { status: 'failed', error: { message: 'Child model unavailable' } } });
  assert.deepEqual(results(ended), [{ type: 'tool_result', tool_use_id: 'spawn-1', content: 'Child model unavailable', is_error: true }]);
  assert.deepEqual(note(parent, 'item/completed', { item: { ...item, kind: 'completed' } }), []);
  assert.equal(n.push(JSON.stringify({ termag: 'result', status: 'completed' })).at(-1).is_error, false);
});

// A stop can land while a native child is still streaming. Nothing from the
// child had completed, so before the flush only its normalizer held the words.
test('stopping while a child streams keeps its words and settles the Agent call', () => {
  const parent = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const id = '01a1f5ff-40ea-7391-9606-88fe6febe8b1';
  const open = (n) => {
    const note = (threadId, method, params) => n.push(JSON.stringify({ method, params: { threadId, ...params } }));
    n.push(JSON.stringify({ termag: 'ready', sessionId: parent }));
    const item = { type: 'subAgentActivity', kind: 'started', id: 'spawn-1', agentThreadId: id };
    assert.equal(note(parent, 'item/started', { item }).length, 1);
    note(id, 'item/started', { item: { type: 'agentMessage', id: 'child-msg' } });
    note(id, 'item/agentMessage/delta', { itemId: 'child-msg', delta: 'Findings so far' });
    return n;
  };
  // The wrapper's result line after a stop flushes the turn.
  const stopped = open(createCodexNormalizer());
  const fromResult = stopped.push(JSON.stringify({ termag: 'result', status: 'interrupted' }));
  // As does the wrapper's end() when the process is gone without one.
  const fromEnd = open(createCodexNormalizer()).end();
  for (const events of [fromResult, fromEnd]) {
    const child = events.filter(e => e.parent_tool_use_id === 'spawn-1' && e.termag_agent_id === id);
    assert.ok(child.some(e => e.type === 'assistant' && e.message.content.some(c => c.type === 'text' && c.text === 'Findings so far')),
      "the child's partial message, which the transcript tee persists");
    const agentResults = results(events).filter(r => r.tool_use_id === 'spawn-1');
    assert.deepEqual(agentResults, [{ type: 'tool_result', tool_use_id: 'spawn-1', content: 'Subagent interrupted', is_error: true }],
      'the Agent call is settled once, as interrupted, not left open or named as a plain stopped tool');
  }
});

test("a parent's `completed` activity that arrives before a failed child's turn does not report success", () => {
  const parent = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const id = '01a1f5ff-40ea-7391-9606-88fe6febe8b1';
  const n = createCodexNormalizer();
  const note = (threadId, method, params) => n.push(JSON.stringify({ method, params: { threadId, ...params } }));
  n.push(JSON.stringify({ termag: 'ready', sessionId: parent }));
  const item = { type: 'subAgentActivity', kind: 'started', id: 'spawn-1', agentThreadId: id };
  note(parent, 'item/started', { item });
  note(id, 'item/agentMessage/delta', { itemId: 'child-msg', delta: 'Findings so far' });
  // Codex emits this kind even for a child whose turn failed: it is not the verdict.
  assert.deepEqual(note(parent, 'item/completed', { item: { ...item, kind: 'completed' } }), []);
  const failed = note(id, 'turn/completed', { turn: { status: 'failed', error: { message: 'Child model unavailable' } } });
  assert.ok(failed.some(e => e.type === 'assistant' && e.message.content.some(c => c.type === 'text' && c.text === 'Findings so far')));
  assert.deepEqual(results(failed).filter(r => r.tool_use_id === 'spawn-1'), [
    { type: 'tool_result', tool_use_id: 'spawn-1', content: 'Child model unavailable', is_error: true },
  ]);
  // Nothing settles it a second time.
  assert.deepEqual(note(parent, 'item/completed', { item: { ...item, kind: 'completed' } }), []);
  assert.deepEqual(n.end().filter(e => e.type === 'user'), []);
});

test("a stopped child's partial message reaches the transcript tee, which is the saved history", () => {
  const os = require('node:os');
  const { createTranscriptTee } = require('./chat-turn');
  const parent = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const id = '01a1f5ff-40ea-7391-9606-88fe6febe8b1';
  const n = createCodexNormalizer({ turnTag: 't1' });
  const note = (threadId, method, params) => n.push(JSON.stringify({ method, params: { threadId, ...params } }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tee-'));
  const tee = createTranscriptTee(dir, 'Read the guide');
  for (const ev of n.push(JSON.stringify({ termag: 'ready', sessionId: parent }))) tee.push(ev);
  note(parent, 'item/started', { item: { type: 'subAgentActivity', kind: 'started', id: 'spawn-1', agentThreadId: id } });
  note(id, 'item/agentMessage/delta', { itemId: 'child-msg', delta: 'Findings so far' });
  for (const ev of n.end()) tee.push(ev);
  const lines = fs.readFileSync(path.join(dir, parent, 'subagents', `agent-${id}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(lines.some(l => l.type === 'assistant' && l.message.content.some(c => c.type === 'text' && c.text === 'Findings so far')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a child thread's context reading and compaction are its own transcript, never the parent's", () => {
  const os = require('node:os');
  const { createTranscriptTee } = require('./chat-turn');
  const parent = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const child = '01a1f5ff-40ea-7391-9606-88fe6febe8b1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tee-context-'));
  try {
    const tee = createTranscriptTee(dir, 'Read the guide');
    tee.push({ type: 'system', subtype: 'init', session_id: parent, cwd: dir, model: 'gpt-6.1-sol' });
    const childLine = { parent_tool_use_id: 'call_1', termag_agent_id: child };
    tee.push({ type: 'system', subtype: 'codex_context', tokens: 9_000, window: 258_400, model: 'gpt-6.1-sol', ...childLine });
    tee.push({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', compact_metadata: { pre_tokens: 8_000 }, ...childLine });
    const parentLines = fs.readFileSync(path.join(dir, `${parent}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(!parentLines.some(l => l.subtype === 'codex_context' || l.subtype === 'compact_boundary'), "the parent's transcript takes neither");
    const childLines = fs.readFileSync(path.join(dir, parent, 'subagents', `agent-${child}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(childLines.map(l => l.subtype), ['codex_context', 'compact_boundary']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('chat-codex-images-v1: the transcript keeps image and named PDF references on first and steered messages', () => {
  const os = require('node:os');
  const { createTranscriptTee } = require('./chat-turn');
  const session = '01a1f5ff-409c-7e93-9e29-d07a733d7837';
  const id = 'a'.repeat(64);
  const ref = { id, mediaType: 'image/png', path: `~/.termag/chat-images/p1--main/${id}.png` };
  const block = { type: 'image', source: { type: 'termag', media_type: 'image/png', id, path: ref.path } };
  const pdf = { id: 'b'.repeat(64), mediaType: 'application/pdf', path: '~/x.pdf', name: 'fixture.pdf' };
  const document = { type: 'document', source: { type: 'termag', media_type: pdf.mediaType, id: pdf.id, path: pdf.path }, title: pdf.name };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tee-images-'));
  try {
    const n = createCodexNormalizer({ turnTag: 't1' });
    const tee = createTranscriptTee(dir, 'what is this?', { images: [ref, pdf, { id: '../x', mediaType: 'image/png', path: '~/y' }] });
    for (const ev of n.push(JSON.stringify({ termag: 'ready', sessionId: session }))) tee.push(ev);
    const steered = n.push(JSON.stringify({ termag: 'steered', text: 'and this', uuid: 'u1', images: [ref, pdf] }));
    assert.deepEqual(steered[0].message.content, [block, document, { type: 'text', text: 'and this' }]);
    for (const ev of steered) tee.push(ev);
    // An image alone: no empty text block.
    assert.deepEqual(n.push(JSON.stringify({ termag: 'steered', text: '', uuid: 'u2', images: [ref] }))[0].message.content, [block]);
    // No images: the text as it was.
    assert.equal(n.push(JSON.stringify({ termag: 'steered', text: 'plain', uuid: 'u3' }))[0].message.content, 'plain');
    const lines = fs.readFileSync(path.join(dir, `${session}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines[0].message.content, [block, document, { type: 'text', text: 'what is this?' }]);
    assert.deepEqual(lines[1].message.content, [block, document, { type: 'text', text: 'and this' }]);
    // An image-only first message still makes its user line.
    const solo = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tee-solo-'));
    const tee2 = createTranscriptTee(solo, '', { images: [ref] });
    tee2.push({ type: 'system', subtype: 'init', session_id: session });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(solo, `${session}.jsonl`), 'utf8').trim()).message.content, [block]);
    fs.rmSync(solo, { recursive: true, force: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const recording170 = name => fs.readFileSync(path.join(__dirname, 'fixtures/codex/0.170.0', `${name}.jsonl`), 'utf8').split('\n').filter(Boolean);

test("a question Codex asked (request_user_input, recorded on 0.170.0): the chat's card events, then AskUserQuestion with the person's answer for the transcript", () => {
  const events = normalise(recording170('question'));
  const request = events.find(e => e.type === 'question-request');
  assert.equal(request.id, 'q1');
  assert.deepEqual(request.questions[0].options.map(o => o.label), ['Blue (Recommended)', 'Green']);
  const at = events.indexOf(request);
  const answer = events.findIndex(e => e.type === 'question-answer');
  assert.ok(answer > at);
  assert.deepEqual(events[answer], { type: 'question-answer', id: 'q1', by: 'person', answers: { color: ['Green'] }, waiting: 0 });
  // Right after the answer: the tool call and its result, so history keeps the question and the answer.
  assert.equal(events[answer + 1].statusQuiet, true, 'says nothing of the turn\'s status: another question may still wait');
  assert.equal(events[answer + 2].statusQuiet, true);
  const use = events[answer + 1].message.content[0];
  assert.equal(use.name, 'AskUserQuestion');
  assert.equal(use.id, 'codex-question-t1-q1');
  assert.equal(use.input.questions[0].question, 'Which color should the button be?');
  const result = events[answer + 2].message.content[0];
  assert.equal(result.tool_use_id, use.id);
  assert.equal(result.content, 'The person answered in the chat: "Which color should the button be?"="Green"');
  // Then the model's reply, and the turn's result.
  assert.deepEqual(blocks(events).filter(b => b.type === 'text').map(b => b.text), ['Thanks, got your answer.']);
  assert.equal(events.at(-1).type, 'result');
});

test("a question settled without the person's answer says why, and never shows a secret answer", () => {
  const n = createCodexNormalizer({ turnTag: 't' });
  const ask = { type: 'question-request', id: 'q1', engine: 'codex', questions: [{ id: 'k', header: 'Key', question: 'Key?', options: [], secret: true }] };
  n.push(JSON.stringify({ termag: 'ready', sessionId: '01a1fb94-28e0-7303-a725-55ab70d7a0cb' }));
  assert.deepEqual(n.push(JSON.stringify({ termag: 'question', event: ask })), [ask]);
  const person = n.push(JSON.stringify({ termag: 'question', event: { type: 'question-answer', id: 'q1', by: 'person', waiting: 0 } }));
  assert.equal(person[2].message.content[0].content, 'The person answered in the chat: "Key?"="(a secret answer)"');
  n.push(JSON.stringify({ termag: 'question', event: { ...ask, id: 'q2' } }));
  const stopped = n.push(JSON.stringify({ termag: 'question', event: { type: 'question-answer', id: 'q2', by: 'superseded', waiting: 0 } }));
  assert.equal(stopped[2].message.content[0].content, 'The person sent a message instead of answering; it follows.');
});

test("request_user_input_async and send_message_to_user_async (recorded on 0.170.0): Codex's own words, as messages; the reply is the person's next message", () => {
  const events = normalise(recording170('async-messages'));
  const texts = blocks(events).filter(b => b.type === 'text').map(b => b.text);
  assert.deepEqual(texts, [
    'Which color should the button be?\n- Blue\n- Green\n\nAny other notes?',
    '**Blocker:** the build is red on main.',
    'Carrying on meanwhile.',
  ]);
  assert.equal(events.some(e => e.type === 'question-request'), false, 'nothing waits on the person');
});
