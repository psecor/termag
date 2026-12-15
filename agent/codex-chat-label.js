'use strict';

// A text-only side request on the chat's existing Bedrock Responses route.
// Content and credentials stay on that route. The model is given no tools or thread.
const MAX_RESPONSE_BYTES = 128 * 1024;

async function codexChatLabel({ gateway, model, instructions, input, token, timeoutMs, fetchImpl = fetch }) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${gateway}/responses`, {
      method: 'POST',
      redirect: 'error',
      signal: abort.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model, instructions, input, store: false, stream: true, tools: [], max_output_tokens: 1024 }),
    });
    if (!response.ok || !response.body) return null;
    const decoder = new TextDecoder();
    let bytes = 0;
    let rest = '';
    let output = '';
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return null;
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        const event = JSON.parse(data);
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') output += event.delta;
        if (event.type === 'response.completed') return output || null;
        if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') return null;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

module.exports = { codexChatLabel };
