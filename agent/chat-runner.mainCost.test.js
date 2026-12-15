'use strict';
// A turn's main-thread cost: the main thread's own usage, priced at the rate Claude's own modelUsage puts
// on its model. The numbers are a real Claude Code 2.1.327 turn on Haiku 5.5 whose main thread ran a subagent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mainThreadCost, mainThreadUsage, parseTurnRecords } = require('./chat-runner');

const HAIKU = 'claude-haiku-5-5';
const reply = (model, parent = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { model, content: [] } });
const result = (usage, modelUsage, total) => ({ type: 'result', usage, modelUsage, total_cost_usd: total });
// What both results of the turn said: the main thread's usage each, and the session's modelUsage and total.
const MODEL_USAGE = {
  [HAIKU]: {
    inputTokens: 1230, outputTokens: 568, cacheReadInputTokens: 140419, cacheCreationInputTokens: 70384,
    cacheCreationEphemeral5mInputTokens: 33633, cacheCreationEphemeral1hInputTokens: 36751, costUSD: 0.013365515,
  },
};
const LOG = [
  reply(HAIKU),
  reply(HAIKU, 'toolu_01'), reply(HAIKU, 'toolu_01'),
  result({ input_tokens: 4, output_tokens: 212, cache_read_input_tokens: 62955, cache_creation_input_tokens: 36192, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 36192 } }, MODEL_USAGE, 0.013365515),
  reply(HAIKU),
  result({ input_tokens: 4, output_tokens: 25, cache_read_input_tokens: 49860, cache_creation_input_tokens: 559, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 559 } }, MODEL_USAGE, 0.013365515),
].map(e => JSON.stringify(e)).join('\n');

test('mainThreadUsage: every result\'s usage, which is the main thread\'s, and the model its own replies came from', () => {
  assert.deepEqual(mainThreadUsage(LOG), {
    tokens: { input: 8, output: 237, cacheRead: 112815, write5m: 0, write1h: 36751 },
    model: HAIKU,
  });
  // A subagent's reply never names the main model; a log with no result has nothing to tell.
  assert.equal(mainThreadUsage([reply('claude-opus-5-5', 'toolu_01'), result({ input_tokens: 1 }, {}, 0)].map(e => JSON.stringify(e)).join('\n')).model, null);
  assert.equal(mainThreadUsage(JSON.stringify(reply(HAIKU))), null);
});

test('mainThreadCost: the main thread at Claude\'s own rate; the rest of the turn is its subagents\'', () => {
  const main = mainThreadUsage(LOG);
  // The weights reproduce Claude's costUSD for all of the model's tokens exactly, so the rate is Claude's.
  assert.equal(mainThreadCost(main, MODEL_USAGE), 0.00859765);
  assert.equal(Math.round((0.013365515 - mainThreadCost(main, MODEL_USAGE)) * 1e9) / 1e9, 0.004767865);
});

test('mainThreadCost: a subagent on another model is all subagent; it can\'t be told without the main model\'s cost', () => {
  const main = mainThreadUsage(LOG);
  const two = { ...MODEL_USAGE, 'claude-opus-5-5': { inputTokens: 10, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 } };
  assert.equal(mainThreadCost(main, two), 0.00859765);
  // Two models and none named by the main thread's replies.
  assert.equal(mainThreadCost({ ...main, model: null }, two), null);
  assert.equal(mainThreadCost(main, { [HAIKU]: { ...MODEL_USAGE[HAIKU], costUSD: 0 } }), null);
  assert.equal(mainThreadCost(null, MODEL_USAGE), null);
  assert.equal(mainThreadCost(main, null), null);
});

test('parseTurnRecords keeps a record\'s mainCostUsd; an older agent\'s record has no key', () => {
  const text = [
    JSON.stringify({ turnId: 't1', sessionId: 's1', sessionCostUsd: 0.01, costUsd: 0.01 }),
    JSON.stringify({ turnId: 't2', sessionId: 's1', sessionCostUsd: 0.0134, costUsd: 0.0034, mainCostUsd: 0.002 }),
    JSON.stringify({ turnId: 't3', sessionId: 's1', sessionCostUsd: 0.02, costUsd: 0.0066, mainCostUsd: 'x' }),
  ].join('\n');
  const [a, b, c] = parseTurnRecords(text);
  assert.equal('mainCostUsd' in a, false);
  assert.equal(b.mainCostUsd, 0.002);
  assert.equal(c.mainCostUsd, null);
});

// A /context answer as Claude Code 2.1.327 stores it: a system line, its markdown in the content, its numbers in contextUsage.
const { contextUsageEntry, historyEntries } = require('./chat-runner');
const STORED = {
  type: 'system', subtype: 'local_command', uuid: '12e434e0-4025-428b-9ecc-8b13b6a23d86', timestamp: '2026-11-18T17:08:51.094Z',
  content: '<local-command-stdout>## Context Usage\n…</local-command-stdout>',
  contextUsage: {
    model: HAIKU, total_tokens: 52003, raw_max_tokens: 1000000, percentage: 5,
    categories: [{ name: 'System prompt', tokens: 3107, kind: 'used' }, { name: 'MCP tools (deferred)', tokens: 217884, kind: 'deferred' }, { name: 'Free space', tokens: 915000, kind: 'free' }],
    mcp_tools: [{ name: 'x', tokens: 1 }],
  },
};

test('contextUsageEntry: a stored /context answer as a context-usage entry, its numbers re-validated', () => {
  assert.deepEqual(contextUsageEntry(STORED), {
    type: 'context-usage', uuid: STORED.uuid, at: STORED.timestamp, timestamp: STORED.timestamp,
    usage: {
      model: HAIKU, totalTokens: 52003, maxTokens: 1000000, percentage: 5,
      categories: [{ name: 'System prompt', tokens: 3107, kind: 'used' }, { name: 'MCP tools (deferred)', tokens: 217884, kind: 'deferred' }, { name: 'Free space', tokens: 915000, kind: 'free' }],
    },
  });
  // A category that doesn't parse is left out; one with none left, or another system line, is no entry.
  const odd = { ...STORED, contextUsage: { ...STORED.contextUsage, categories: [{ name: 'x', tokens: -1 }, { tokens: 5 }, { name: 'Messages', tokens: 10 }] } };
  assert.deepEqual(contextUsageEntry(odd).usage.categories, [{ name: 'Messages', tokens: 10, kind: null }]);
  assert.equal(contextUsageEntry({ ...STORED, contextUsage: { categories: [] } }), null);
  assert.equal(contextUsageEntry({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>ok</local-command-stdout>' }), null);
  assert.equal(contextUsageEntry({ type: 'system', subtype: 'compact_boundary' }), null);
});

test('historyEntries passes a stored /context answer through, in its place among the turns', () => {
  const lines = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: '<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>' } },
    STORED,
  ].map(e => JSON.stringify(e)).join('\n');
  assert.deepEqual(historyEntries(lines).map(e => e.type), ['user', 'user', 'context-usage']);
});

test('turnRecord keeps the turn\'s main-thread tokens and model for the ring\'s Usage rows', () => {
  const { turnRecord } = require('./chat-runner');
  const usage = mainThreadUsage(LOG);
  const rec = turnRecord({ turnId: 't1', prompt: 'hi', sessionId: 's1', result: { total_cost_usd: 0.0134 }, startedAt: 0, endedAt: 1, exitCode: 0, main: usage });
  assert.deepEqual(rec.tokens, { input: 8, output: 237, cacheRead: 112815, cacheWrite: 36751 });
  assert.equal(rec.model, HAIKU);
  // Another engine's (a Codex turn's) tokens without a main thread to price.
  const codex = turnRecord({ turnId: 't2', prompt: 'hi', result: { usage: {} }, startedAt: 0, endedAt: 1, exitCode: 0, main: null, usage });
  assert.deepEqual(codex.tokens, rec.tokens);
  assert.equal(codex.mainCostUsd, null);
  const none = turnRecord({ turnId: 't3', prompt: '', result: null, startedAt: 0, endedAt: 1, exitCode: 1 });
  assert.equal(none.tokens, null);
  assert.equal(none.model, null);
});

test('parseTurnRecords keeps tokens whole or not at all; an older agent\'s record has no key', () => {
  const [a, b, c] = parseTurnRecords([
    JSON.stringify({ turnId: 't1', tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, model: HAIKU }),
    JSON.stringify({ turnId: 't2', tokens: { input: 1, output: -2, cacheRead: 3, cacheWrite: 4 }, model: 7 }),
    JSON.stringify({ turnId: 't3' }),
  ].join('\n'));
  assert.deepEqual(a.tokens, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
  assert.equal(a.model, HAIKU);
  assert.equal(b.tokens, null);
  assert.equal(b.model, null);
  assert.equal('tokens' in c, false);
  assert.equal('model' in c, false);
});

// Claude Code 2.1.330's get_context_usage answer (trimmed: the real one also lists every tool, skill and
// agent by name, about 70 KB), as the ring's breakdown event and the turn record's `context`.
const CONTEXT_REPLY = {
  type: 'control_response',
  response: {
    subtype: 'success', request_id: 'termag-context-1',
    response: {
      categories: [
        { id: 'system_prompt', name: 'System prompt', tokens: 3278, color: 'promptBorder', kind: 'used' },
        { id: 'system_tools', name: 'System tools', tokens: 9357, color: 'inactive', kind: 'used' },
        { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 2313, color: 'inactive', isDeferred: true, kind: 'deferred' },
        { id: 'skills', name: 'Skills', tokens: 2316, color: 'warning', kind: 'used' },
        { id: 'messages', name: 'Messages', tokens: 4020, color: 'purple_FOR_SUBAGENTS_ONLY', kind: 'used' },
        { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33000, color: 'inactive', kind: 'buffer' },
        { id: 'free_space', name: 'Free space', tokens: 947312, color: 'promptBorder', kind: 'free' },
      ],
      totalTokens: 19688, maxTokens: 1000000, rawMaxTokens: 1000000, percentage: 2, model: HAIKU,
      gridRows: [[{ color: 'promptBorder', isFilled: true }]],
      mcpTools: [{ name: 'mcp__x__y', serverName: 'x', tokens: 152, isLoaded: true }],
      autoCompactThreshold: 967000, isAutoCompactEnabled: true,
      messageBreakdown: { toolCallTokens: 0, toolResultTokens: 0, attachmentTokens: 3100, assistantMessageTokens: 4, userMessageTokens: 6, toolCallsByType: [], attachmentsByType: [] },
      apiUsage: { input_tokens: 2, output_tokens: 4, cache_creation_input_tokens: 7351, cache_read_input_tokens: 12335 },
    },
  },
};

test('contextBreakdownEvent: get_context_usage\'s answer as the ring\'s breakdown, about 1 KB of it, re-validated', () => {
  const { contextBreakdownEvent } = require('./chat-runner');
  const ev = contextBreakdownEvent(CONTEXT_REPLY);
  assert.deepEqual(ev, {
    type: 'context-breakdown', model: HAIKU, totalTokens: 19688, maxTokens: 1000000, percentage: 2, autoCompactThreshold: 967000,
    categories: [
      { name: 'System prompt', tokens: 3278, kind: 'used', id: 'system_prompt' },
      { name: 'System tools', tokens: 9357, kind: 'used', id: 'system_tools' },
      { name: 'MCP tools (deferred)', tokens: 2313, kind: 'deferred', id: 'mcp_tools_deferred' },
      { name: 'Skills', tokens: 2316, kind: 'used', id: 'skills' },
      { name: 'Messages', tokens: 4020, kind: 'used', id: 'messages' },
      { name: 'Autocompact buffer', tokens: 33000, kind: 'buffer', id: 'autocompact_buffer' },
      { name: 'Free space', tokens: 947312, kind: 'free', id: 'free_space' },
    ],
    messages: { toolCalls: 0, toolResults: 0, attachments: 3100, assistant: 4, user: 6 },
  });
  assert.ok(JSON.stringify(ev).length < 1500);
  // A failed answer says only that; any other control response (an MCP reload's) is not one.
  assert.deepEqual(contextBreakdownEvent({ type: 'control_response', response: { subtype: 'error', request_id: 'termag-context-2', error: 'nope' } }), { type: 'context-breakdown', unavailable: true });
  assert.equal(contextBreakdownEvent({ type: 'control_response', response: { subtype: 'success', request_id: 'termag-mcp-reload-1', response: {} } }), null);
  assert.equal(contextBreakdownEvent({ type: 'result' }), null);
});

test('turnRecord keeps the turn\'s newest breakdown, and parseTurnRecords only the chat\'s newest', () => {
  const { turnRecord, contextBreakdownOf } = require('./chat-runner');
  const breakdown = contextBreakdownOf(CONTEXT_REPLY.response.response);
  const rec = turnRecord({ turnId: 't1', prompt: '', result: null, startedAt: 0, endedAt: 1, exitCode: 0, context: breakdown });
  assert.deepEqual(rec.context, breakdown);
  assert.equal('context' in turnRecord({ turnId: 't2', prompt: '', result: null, startedAt: 0, endedAt: 1, exitCode: 0 }), false);
  const [a, b, c] = parseTurnRecords([JSON.stringify(rec), JSON.stringify({ ...rec, turnId: 't2' }), JSON.stringify({ turnId: 't3', context: { categories: 'x' } })].join('\n'));
  assert.equal('context' in a, false, 'an older breakdown is dropped');
  assert.deepEqual(b.context, breakdown);
  assert.equal('context' in c, false, 'one that doesn\'t parse is none');
});
