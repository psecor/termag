'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventStreamCodec } = require('@smithy/core/event-streams');
const { bedrockEvents } = require('./adapter');
const { toBedrockMessages } = require('./request');
const { responsesEvents } = require('./stream');

const model = 'us.anthropic.claude-sonnet-5-5';
const base = { model, input: 'synthetic', stream: true, store: false };
const fn = { type: 'function', name: 'probe', parameters: { type: 'object' }, strict: true };

async function* source(frames) { yield* frames; }
async function collect(frames, identities = new Map()) {
  const events = [];
  for await (const event of responsesEvents(model, source(frames), identities)) events.push(event);
  return events;
}

const start = { type: 'message_start', message: { role: 'assistant', usage: { input_tokens: 7, cache_read_input_tokens: 3 } } };
const finish = (reason = 'end_turn') => [
  { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } }, { type: 'message_stop' },
];

test('maps native instruction blocks, inline images, namespaces and parallel tool history', () => {
  const tools = [{ type: 'namespace', name: 'a', tools: [fn] }, { type: 'namespace', name: 'b', tools: [fn] }];
  const userImage = 'data:image/png;base64,YQ==';
  const { messagesRequest, identities } = toBedrockMessages({ ...base, tools, parallel_tool_calls: false, instructions: 'system prompt', input: [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer prompt' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: userImage }] },
    { type: 'function_call', name: 'probe', namespace: 'a', call_id: 'one', arguments: '{"check":true}' },
    { type: 'function_call', name: 'probe', namespace: 'b', call_id: 'two', arguments: '{}' },
    { type: 'function_call_output', call_id: 'one', output: [{ type: 'input_text', text: 'yes' }] },
    { type: 'function_call_output', call_id: 'two', output: 'no' },
  ] }, model);
  const [a, b] = [...identities.keys()];
  assert.notEqual(a, b);
  assert.deepEqual(messagesRequest.system, [
    { type: 'text', text: 'system prompt' }, { type: 'text', text: 'developer prompt' },
  ]);
  assert.deepEqual(messagesRequest.messages, [
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'one', name: a, input: { check: true } },
      { type: 'tool_use', id: 'two', name: b, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', content: [{ type: 'text', text: 'yes' }] },
      { type: 'tool_result', tool_use_id: 'two', content: [{ type: 'text', text: 'no' }] }] },
  ]);
  assert.deepEqual(messagesRequest.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.deepEqual(messagesRequest.tools[0], { name: a, description: 'probe', strict: true, input_schema: fn.parameters });
});

test('refuses unsupported shapes before a native request', () => {
  for (const change of [
    { model: 'us.anthropic.claude-opus-5-5' }, { store: true }, { stream: false }, { previous_response_id: 'resp_other' },
    { tools: [{ type: 'web_search' }] },
    { input: [{ type: 'function_call_output', call_id: 'missing', output: 'orphan' }] },
    { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/test.png' }] }] },
  ]) assert.throws(() => toBedrockMessages({ ...base, ...change }, model));
});

test('maps plain text and named tool choices without accepting server-side truncation', () => {
  const { messagesRequest } = toBedrockMessages({
    ...base, tools: [fn], text: { format: { type: 'text' } }, truncation: 'disabled',
    tool_choice: { type: 'function', name: fn.name }, max_output_tokens: 16384,
  }, model);
  assert.deepEqual(messagesRequest.tool_choice, { type: 'tool', name: messagesRequest.tools[0].name });
  assert.equal(messagesRequest.max_tokens, 16384);
  assert.throws(() => toBedrockMessages({ ...base, truncation: 'auto' }, model));
  assert.throws(() => toBedrockMessages({ ...base, tools: [fn], tool_choice: { type: 'custom', name: fn.name } }, model));
});

test('gives the output budget the profiles allow, not the old 8192 ceiling', () => {
  const haiku = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
  const maxTokens = (change, expected = model) => toBedrockMessages({ ...base, ...change }, expected).messagesRequest.max_tokens;
  // Codex omits max_output_tokens (its fallback metadata knows no Claude profile), so this is every real turn.
  assert.equal(maxTokens({}), 64_000);
  assert.equal(maxTokens({ max_output_tokens: 128_000 }), 128_000);
  assert.equal(maxTokens({ model: haiku, max_output_tokens: 64_000 }, haiku), 64_000);
  assert.throws(() => toBedrockMessages({ ...base, max_output_tokens: 128_001 }, model), /Unsupported Responses request shape at max_output_tokens/);
  assert.throws(() => toBedrockMessages({ ...base, model: haiku, max_output_tokens: 64_001 }, haiku), /output limit/);
});

test('invalid inline images preserve their diagnostic on the user message path', () => {
  const input = [{ type: 'message', role: 'user', content: [
    { type: 'input_text', text: 'Inspect this image' },
    { type: 'input_image', image_url: 'data:image/svg+xml;base64,YQ==' },
  ] }];
  assert.throws(() => toBedrockMessages({ ...base, input }, model), /Images must be inline PNG, JPEG, GIF or WebP/);
});

test('preserves raw custom tool input, namespace and native ID across result replay', async () => {
  const tools = [{ type: 'namespace', name: 'local', tools: [{ type: 'custom', name: 'edit', format: { type: 'text' } }] }];
  const { identities } = toBedrockMessages({ ...base, tools }, model);
  const name = [...identities.keys()][0];
  const events = await collect([
    start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_test', name, input: {} } },
    ...['{"input":"example', ' edit"}'].map(partial_json => ({
      type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json },
    })),
    { type: 'content_block_stop', index: 0 }, ...finish('tool_use'),
  ], identities);
  const call = events.find(event => event.type === 'response.output_item.done').item;
  assert.equal(call.type, 'custom_tool_call');
  assert.equal(call.input, 'example edit');
  assert.equal(call.namespace, 'local');
  const { messagesRequest } = toBedrockMessages({ ...base, tools, input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'test' }] }, call,
    { type: 'custom_tool_call_output', call_id: 'toolu_test', output: 'done' },
  ] }, model);
  assert.deepEqual(messagesRequest.messages[1].content, [{ type: 'tool_use', id: 'toolu_test', name, input: { input: 'example edit' } }]);
});

test('a custom tool call that takes nothing is an empty input, not a failed turn', async () => {
  const tools = [{ type: 'namespace', name: 'local', tools: [{ type: 'custom', name: 'edit', format: { type: 'text' } }] }];
  const { identities } = toBedrockMessages({ ...base, tools }, model);
  const name = [...identities.keys()][0];
  // Bedrock opens the block with no input and streams no deltas (or sends "{}"): the call is empty.
  for (const input of [undefined, {}]) {
    const events = await collect([
      start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_empty', name, ...(input === undefined ? {} : { input }) } },
      { type: 'content_block_stop', index: 0 }, ...finish('tool_use'),
    ], identities);
    const call = events.find(event => event.type === 'response.output_item.done').item;
    assert.equal(call.type, 'custom_tool_call');
    assert.equal(call.input, '');
    assert.equal(events.at(-1).type, 'response.completed');
  }
});

test('a custom tool payload that omits `input` but is not {} is corrupt, not an empty call', async () => {
  const tools = [{ type: 'namespace', name: 'local', tools: [{ type: 'custom', name: 'edit', format: { type: 'text' } }] }];
  const { identities } = toBedrockMessages({ ...base, tools }, model);
  const name = [...identities.keys()][0];
  const frames = reason => [
    start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"unexpected":true}' } },
    { type: 'content_block_stop', index: 0 }, ...finish(reason),
  ];
  // A finished turn carrying an object that is not the {input} envelope is corrupt, not an empty call.
  assert.equal((await collect(frames('tool_use'), identities)).at(-1).type, 'response.failed');
  // A cut turn reports it incomplete, with no runnable item.
  const cut = await collect(frames('max_tokens'), identities);
  assert.equal(cut.at(-1).type, 'response.incomplete');
  const call = cut.find(event => event.type === 'response.output_item.done' && event.item.type === 'custom_tool_call');
  assert.equal(call.item.status, 'incomplete');
});

test('reports a tool call cut off at the output limit as incomplete, not failed', async () => {
  const cases = [
    { tools: [fn], partial: '{"command":"rm -rf /tmp', type: 'function_call' },
    { tools: [{ type: 'namespace', name: 'local', tools: [{ type: 'custom', name: 'edit', format: { type: 'text' } }] }], partial: '{"input":"example', type: 'custom_tool_call' },
  ];
  for (const { tools, partial, type } of cases) {
    const { identities } = toBedrockMessages({ ...base, tools }, model);
    const name = [...identities.keys()][0];
    const frames = reason => [
      start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_test', name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: partial } },
      { type: 'content_block_stop', index: 0 }, ...finish(reason),
    ];
    const truncated = await collect(frames('max_tokens'), identities);
    assert.equal(truncated.at(-1).type, 'response.incomplete');
    assert.equal(truncated.at(-1).response.incomplete_details.reason, 'max_output_tokens');
    const call = truncated.find(event => event.type === 'response.output_item.done').item;
    assert.equal(call.type, type);
    assert.equal(call.status, 'incomplete');
    assert.equal(truncated.filter(event => event.type.endsWith('.done') && event.type !== 'response.output_item.done' && event.type !== 'response.content_part.done').length, 0);
    // The same partial arguments on a turn that claims to have finished are corruption.
    assert.equal((await collect(frames('tool_use'), identities)).at(-1).type, 'response.failed');
  }
});

test('a cut-off tool call whose payload still parses is incomplete, not runnable', async () => {
  const cases = [
    { tools: [fn], partial: '{"command":"ls"}', type: 'function_call' },
    { tools: [{ type: 'namespace', name: 'local', tools: [{ type: 'custom', name: 'edit', format: { type: 'text' } }] }], partial: '{"input":"example edit"}', type: 'custom_tool_call' },
  ];
  for (const { tools, partial, type } of cases) {
    const { identities } = toBedrockMessages({ ...base, tools }, model);
    const name = [...identities.keys()][0];
    const frames = reason => [
      start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_test', name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: partial } },
      { type: 'content_block_stop', index: 0 }, ...finish(reason),
    ];
    // The buffered payload parses, but the turn hit max_tokens: the call was cut
    // off mid-tool and must not reach the harness as a runnable one.
    const truncated = await collect(frames('max_tokens'), identities);
    assert.equal(truncated.at(-1).type, 'response.incomplete');
    const call = truncated.find(event => event.type === 'response.output_item.done').item;
    assert.equal(call.type, type);
    assert.equal(call.status, 'incomplete');
    assert.equal(truncated.filter(event => event.type.endsWith('.done') && event.type !== 'response.output_item.done' && event.type !== 'response.content_part.done').length, 0);
    // The same whole payload on a turn that finished normally still completes.
    const complete = await collect(frames('tool_use'), identities);
    assert.equal(complete.at(-1).type, 'response.completed');
    assert.equal(complete.filter(event => event.type === 'response.output_item.done').length, 1);
  }
});

test('allows Bedrock keep-alives after message stop without accepting trailing content', async () => {
  const ping = { type: 'ping' };
  const complete = await collect([ping, start, ...finish(), ping]);
  assert.equal(complete.at(-1).type, 'response.completed');
  const invalid = await collect([start, ...finish(), ping, { type: 'message_stop' }]);
  assert.equal(invalid.at(-1).type, 'response.failed');
});

test('classifies incomplete and corrupt terminal streams without sending the upstream private error', async () => {
  for (const [reason, expected] of [['max_tokens', 'max_output_tokens'], ['refusal', 'content_filter']]) {
    const { type, response } = (await collect([start, ...finish(reason)])).at(-1);
    assert.equal(type, 'response.incomplete');
    assert.equal(response.incomplete_details.reason, expected);
    assert.equal(response.usage.input_tokens, 10);
  }
  assert.equal((await collect([start])).at(-1).type, 'response.failed');
  const codec = new EventStreamCodec(data => Buffer.from(data).toString('utf8'), value => Buffer.from(value));
  const frame = codec.encode({ headers: {
    ':message-type': { type: 'string', value: 'exception' },
    ':exception-type': { type: 'string', value: 'throttlingException' },
  }, body: Buffer.from('private upstream error') });
  const corrupt = Buffer.from(frame);
  corrupt[corrupt.length - 1] ^= 1;
  for (const [parts, expected] of [
    [[frame.subarray(0, 3), frame.subarray(3)], 'rate_limit_exceeded'],
    [[frame.subarray(0, 4)], 'bedrock_stream_error'],
    [[corrupt], 'bedrock_stream_error'],
  ]) {
    const events = [];
    for await (const event of responsesEvents(model, bedrockEvents(source(parts)), new Map())) events.push(event);
    assert.equal(events.at(-1).response.error.code, expected);
    assert.doesNotMatch(JSON.stringify(events), /private upstream error/);
  }
});
