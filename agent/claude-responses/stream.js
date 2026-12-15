'use strict';

const { randomUUID } = require('node:crypto');

async function* responsesEvents(model, source, identities) {
  const id = `resp_${randomUUID()}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const output = [];
  const blocks = new Map();
  // Tool blocks whose `*.done` events wait for the terminal stop reason: a turn
  // cut off at the output limit closes the block mid-call, and the truncated
  // payload can still parse, so only message_delta says whether the call is whole.
  const pendingTools = [];
  let nextIndex = 0;
  let sequence = 0;
  let reason;
  let stopped = false;
  let truncated = false;
  const tokens = {};
  const event = (type, fields) => ({ type, sequence_number: sequence++, ...fields });
  const response = (status, fields = {}) => ({
    id, object: 'response', created_at: createdAt, status, model, output, error: null, incomplete_details: null, usage: null, ...fields,
  });
  const item = (block, status) => {
    const common = { id: block.id, status };
    if (!block.tool) return { ...common, type: 'message', role: 'assistant', content: status === 'in_progress' ? [] : [part(block.text)] };
    const tool = { ...common, call_id: block.tool.id, name: block.tool.name, namespace: block.tool.namespace };
    if (!block.tool.custom) return { ...tool, type: 'function_call', arguments: block.text || (status === 'in_progress' ? '' : '{}') };
    if (status === 'in_progress') return { ...tool, type: 'custom_tool_call', input: '' };
    const input = customInput(block.text);
    // A turn cut off at the output limit stops mid-tool, so the buffered envelope
    // may not parse. Mark the item incomplete and let the terminal message_delta
    // decide whether that is truncation or corruption.
    if (input === null) return { ...tool, type: 'custom_tool_call', status: 'incomplete', input: '' };
    return { ...tool, type: 'custom_tool_call', input };
  };
  const part = (text) => ({ type: 'output_text', text, annotations: [] });
  const parseObject = (text) => {
    try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; }
    catch { return null; }
  };
  // A custom tool's input travels as the {"input": "..."} envelope the request side sends. A call
  // that takes nothing arrives with no deltas (an empty block) or as "{}"; that is an empty input,
  // not a broken turn (Cursor Bugbot #2366). Anything else must still be the envelope; null lets
  // the caller distinguish a truncated block from a corrupt one.
  const customInput = (text) => {
    if (!text.trim()) return '';
    const parsed = parseObject(text);
    if (!parsed) return null;
    // Only the bare `{}` envelope means "this call takes nothing"; any other object without an
    // `input` field is not the envelope, so it is corrupt input, not an empty call (Cursor Bugbot #2366).
    if (parsed.input === undefined) return Object.keys(parsed).length === 0 ? '' : null;
    return typeof parsed.input === 'string' ? parsed.input : null;
  };
  const open = (index, tool) => {
    if (!Number.isSafeInteger(index) || index < 0 || blocks.has(index) || reason) throw new Error('Unexpected content block start');
    const block = { id: `${tool ? 'call' : 'msg'}_${randomUUID()}`, index: nextIndex++, text: '', tool };
    blocks.set(index, block);
    return block;
  };
  yield event('response.created', { response: response('in_progress') });
  try {
    for await (const frame of source) {
      if (frame.type === 'ping') continue;
      if (stopped) throw new Error('Unexpected event after message stop');
      if (frame.type === 'message_start' && frame.message?.role === 'assistant') {
        Object.assign(tokens, frame.message.usage);
      } else if (frame.type === 'content_block_start') {
        const { index, content_block: content } = frame;
        if (content?.type === 'tool_use') {
          const identity = identities.get(content.name);
          if (!identity || typeof content.id !== 'string') throw new Error('Bedrock returned an unadvertised tool');
          const block = open(index, { id: content.id, ...identity });
          if (Object.keys(content.input ?? {}).length) block.text = JSON.stringify(content.input);
          yield event('response.output_item.added', { output_index: block.index, item: item(block, 'in_progress') });
        } else if (content?.type === 'text' && typeof content.text === 'string') {
          const block = open(index);
          yield event('response.output_item.added', { output_index: block.index, item: item(block, 'in_progress') });
          yield event('response.content_part.added', { output_index: block.index, item_id: block.id, content_index: 0, part: part('') });
          if (content.text) {
            block.text = content.text;
            yield event('response.output_text.delta', { output_index: block.index, item_id: block.id, content_index: 0, delta: content.text });
          }
        } else throw new Error('Unsupported Claude content block');
      } else if (frame.type === 'content_block_delta') {
        const { index, delta } = frame;
        const block = blocks.get(index);
        const type = block?.tool ? 'input_json_delta' : 'text_delta';
        const chunk = delta?.type === type ? (block?.tool ? delta.partial_json : delta.text) : null;
        if (!block || typeof chunk !== 'string') throw new Error('Unsupported content delta');
        block.text += chunk;
        const fields = { output_index: block.index, item_id: block.id, delta: chunk };
        if (!block.tool) yield event('response.output_text.delta', { ...fields, content_index: 0 });
        else if (!block.tool.custom) yield event('response.function_call_arguments.delta', fields);
      } else if (frame.type === 'content_block_stop') {
        const { index } = frame;
        const block = blocks.get(index);
        if (!block) throw new Error('Unexpected content block stop');
        const done = item(block, 'completed');
        const fields = { output_index: block.index, item_id: block.id };
        if (!block.tool) {
          yield event('response.output_text.done', { ...fields, content_index: 0, text: block.text });
          yield event('response.content_part.done', { ...fields, content_index: 0, part: part(block.text) });
        } else if (done.type === 'function_call' && !parseObject(done.arguments)) {
          // The block closed with arguments that do not parse: truncated if the
          // turn was cut off, corrupt if it claims to have finished.
          done.status = 'incomplete';
        }
        output[block.index] = done;
        blocks.delete(index);
        if (block.tool) pendingTools.push({ done, fields });
        else yield event('response.output_item.done', { output_index: block.index, item: done });
      } else if (frame.type === 'message_delta') {
        reason = frame.delta?.stop_reason ?? reason;
        Object.assign(tokens, frame.usage);
      } else if (frame.type === 'message_stop') {
        stopped = true;
      } else {
        throw new Error('Bedrock stream exception');
      }
    }
    if (!stopped || blocks.size || !reason || !Number.isSafeInteger(tokens.input_tokens) || !Number.isSafeInteger(tokens.output_tokens)) {
      throw new Error('Bedrock stream ended early');
    }
    // Now that the stop reason is known, settle every held tool block. A turn
    // that hit the output limit reports the call incomplete and emits no
    // `*.done`, so the harness compacts or retries instead of running a partial
    // tool call; a cut on a turn that claims to have finished is corruption.
    const cut = reason === 'max_tokens' || reason === 'model_context_window_exceeded';
    for (const { done, fields } of pendingTools) {
      if (cut) done.status = 'incomplete';
      else if (done.status === 'incomplete') truncated = true;
      else if (done.type === 'function_call') yield event('response.function_call_arguments.done', { ...fields, arguments: done.arguments });
      else if (done.type === 'custom_tool_call') {
        yield event('response.custom_tool_call_input.delta', { ...fields, delta: done.input });
        yield event('response.custom_tool_call_input.done', { ...fields, input: done.input });
      }
      yield event('response.output_item.done', { output_index: fields.output_index, item: done });
    }
    const cached = tokens.cache_read_input_tokens ?? 0;
    const written = tokens.cache_creation_input_tokens ?? 0;
    const input = tokens.input_tokens + cached + written;
    const out = tokens.output_tokens;
    const usage = { input_tokens: input, input_tokens_details: { cached_tokens: cached, cache_write_tokens: written }, output_tokens: out,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + out };
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') {
      yield event('response.incomplete', { response: response('incomplete', { usage, incomplete_details: { reason: reason === 'max_tokens' ? 'max_output_tokens' : 'context_length_exceeded' } }) });
    } else if (reason === 'guardrail_intervened' || reason === 'content_filtered' || reason === 'refusal') {
      yield event('response.incomplete', { response: response('incomplete', { usage, incomplete_details: { reason: 'content_filter' } }) });
    } else if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'tool_use') {
      if (truncated) throw new Error('Invalid tool arguments');
      yield event('response.completed', { response: response('completed', { usage }) });
    } else {
      throw new Error('Unsupported Bedrock finish reason');
    }
  } catch (error) {
    const quota = error?.code === 'rate_limit_exceeded';
    const code = quota ? 'rate_limit_exceeded' : 'bedrock_stream_error';
    const message = quota ? 'Bedrock limited the Claude request rate' : 'Bedrock did not complete the Claude response';
    yield event('response.failed', { response: response('failed', { error: { code, message } }) });
  }
}

module.exports = { responsesEvents };
