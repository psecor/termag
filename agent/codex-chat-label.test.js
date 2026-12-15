'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { codexChatLabel } = require('./codex-chat-label');

const options = {
  gateway: 'https://fixture.example/openai/v1', model: 'us.openai.gpt-6.2-sol',
  token: 'fixture', instructions: 'Write a title', input: 'Inspect webhook delivery', timeoutMs: 1000,
};

function streamed(...pieces) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  }));
}

test('a label request stays on the selected gateway and model, with no tools, stored response or redirects', async () => {
  const title = await codexChatLabel({ ...options, fetchImpl: async (url, request) => {
    assert.equal(url, 'https://fixture.example/openai/v1/responses');
    assert.equal(request.headers.authorization, 'Bearer fixture');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), {
      model: options.model, instructions: options.instructions, input: options.input,
      store: false, stream: true, tools: [], max_output_tokens: 1024,
    });
    return streamed('event: response.output_text.delta\r\ndata: {"type":"response.output_',
      'text.delta","delta":"Inspect webhook "}\r\n\r\n',
      'data: {"type":"response.output_text.delta","delta":"delivery"}\n\ndata: {"type":"response.completed"}\n\n');
  } });
  assert.equal(title, 'Inspect webhook delivery');
});

test('truncated and failed label responses use the chat fallback', async () => {
  const delta = 'data: {"type":"response.output_text.delta","delta":"partial text"}\n\n';
  for (const tail of ['', 'data: {"type":"response.failed"}\n\n', 'data: bad JSON\n\n']) {
    assert.equal(await codexChatLabel({ ...options, fetchImpl: async () => streamed(delta, tail) }), null);
  }
});
