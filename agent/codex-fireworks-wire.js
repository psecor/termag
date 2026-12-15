'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { sseData } = require('./responses-sse');

function unsupported(message) {
  throw new Error(message);
}

// Namespaces are represented by stable, valid Chat Completions function names, including in old history.
function wireName(name, namespace) {
  if (typeof name !== 'string' || !name || (namespace != null && typeof namespace !== 'string')) unsupported('Invalid Fireworks function name');
  if (!namespace && /^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name;
  const stem = [namespace, name].filter(Boolean).join('__').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 39);
  const hash = createHash('sha256').update(JSON.stringify([namespace ?? null, name])).digest('hex').slice(0, 24);
  return `${stem}_${hash}`;
}

function contentPart(part) {
  if (part?.type === 'input_text' || part?.type === 'output_text') return { type: 'text', text: part.text };
  if (part?.type === 'input_image' && typeof part.image_url === 'string') {
    return { type: 'image_url', image_url: { url: part.image_url, ...(['auto', 'low', 'high'].includes(part.detail) && { detail: part.detail }) } };
  }
  return unsupported('Unsupported Fireworks message content');
}

function toolOutput(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const parts = output.map(contentPart);
    if (parts.every(part => part.type === 'text')) return parts.map(part => part.text).join('\n');
  }
  return unsupported('Fireworks requires text function results');
}

function chatMessages(input, instructions) {
  const messages = instructions ? [{ role: 'system', content: instructions }] : [];
  function assistant() {
    const last = messages.at(-1);
    if (last?.role === 'assistant') return last;
    const message = { role: 'assistant', content: null };
    messages.push(message);
    return message;
  }
  for (const item of input) {
    switch (item?.type) {
      case 'message': {
        const role = item.role === 'developer' ? 'system' : item.role;
        if (!['user', 'assistant', 'system'].includes(role) || !Array.isArray(item.content)) unsupported('Invalid Fireworks message');
        const parts = item.content.map(contentPart);
        const text = parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts;
        if (role === 'assistant') {
          if (typeof text !== 'string') unsupported('Fireworks requires text assistant history');
          const message = assistant();
          message.content = message.content == null ? text : `${message.content}\n${text}`;
        } else messages.push({ role, content: text });
        break;
      }
      case 'reasoning': {
        // These summaries came from this adapter's reasoning_content deltas. Keep them with the
        // assistant tool call for models that replay reasoning across a tool round trip.
        const reasoning = item.summary?.map(part => part.text).join('');
        if (reasoning) assistant().reasoning_content = reasoning;
        break;
      }
      case 'function_call':
        (assistant().tool_calls ??= []).push({
          id: item.call_id, type: 'function', function: { name: wireName(item.name, item.namespace), arguments: item.arguments },
        });
        break;
      case 'function_call_output':
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: toolOutput(item.output) });
        break;
      default:
        unsupported(`Unsupported Fireworks input item ${String(item?.type).slice(0, 40)}`);
    }
  }
  for (const message of messages) {
    if (message.role === 'assistant' && message.content == null && !message.tool_calls) message.content = '';
  }
  return messages;
}

function chatRequest(body, model, effort) {
  if (!body || body.model !== model || !Array.isArray(body.input) || body.previous_response_id != null) {
    unsupported('Fireworks needs the selected resource and full Responses input');
  }
  const names = new Map();
  const tools = [];
  function add(tool, namespace) {
    if (tool?.type !== 'function') unsupported('Fireworks requires client function tools');
    const name = wireName(tool.name, namespace);
    if (names.has(name)) unsupported('Duplicate Fireworks function name');
    names.set(name, { name: tool.name, ...(namespace && { namespace }) });
    tools.push({ type: 'function', function: { name, description: tool.description, parameters: tool.parameters, strict: tool.strict } });
  }
  for (const tool of body.tools ?? []) {
    if (tool.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
      for (const child of tool.tools) add(child, tool.name);
    } else add(tool);
  }
  const choice = body.tool_choice;
  let toolChoice;
  if (typeof choice === 'string' && ['auto', 'required', 'none'].includes(choice)) toolChoice = choice;
  else if (choice?.type === 'function') toolChoice = { type: 'function', function: { name: wireName(choice.name, choice.namespace) } };
  else if (choice != null) unsupported('Unsupported Fireworks tool choice');
  let responseFormat;
  if (body.text?.format?.type === 'json_schema') {
    const { type, name, description, schema, strict } = body.text.format;
    responseFormat = { type, json_schema: { name, description, schema, strict } };
  } else if (body.text?.format?.type === 'json_object') responseFormat = { type: 'json_object' };
  else if (body.text?.format && body.text.format.type !== 'text') unsupported('Unsupported Fireworks response format');
  return {
    names,
    payload: {
      model, messages: chatMessages(body.input, body.instructions), stream: true, stream_options: { include_usage: true },
      ...(tools.length && { tools, tool_choice: toolChoice, parallel_tool_calls: body.parallel_tool_calls }),
      ...(effort && { reasoning_effort: effort }),
      ...(responseFormat && { response_format: responseFormat }),
      ...(typeof body.prompt_cache_key === 'string' && { prompt_cache_key: body.prompt_cache_key }),
      ...(body.max_output_tokens != null && { max_tokens: body.max_output_tokens }),
    },
  };
}

function responseUsage(usage) {
  if (!Number.isFinite(usage?.prompt_tokens) || !Number.isFinite(usage?.total_tokens)) return undefined;
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens ?? usage.total_tokens - usage.prompt_tokens,
    total_tokens: usage.total_tokens,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens_details: { reasoning_tokens: (usage.completion_tokens_details ?? usage.output_tokens_details)?.reasoning_tokens ?? 0 },
  };
}

async function* responseEvents(body, names) {
  const id = `resp_${randomUUID()}`;
  let next = 0;
  let sequence = 0;
  const event = (type, details) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...details })}\n\n`;
  const added = (item, output_index) => event('response.output_item.added', { output_index, item });
  const done = (item, output_index) => event('response.output_item.done', { output_index, item });
  const callItem = (call, args = call.args) => ({ type: 'function_call', id: call.itemId, call_id: call.id, ...call.tool, arguments: args });
  const calls = new Map();
  let message, thought, finish, usage, servingModel, ended;
  yield event('response.created', { response: { id, status: 'in_progress' } });
  try {
    for await (const data of sseData(body, 'Fireworks')) {
      if (data === '[DONE]') { ended = true; break; }
      const chunk = JSON.parse(data);
      if (chunk.error) {
        const code = chunk.error.code ?? chunk.error.type ?? 'server_error';
        const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message;
        yield event('response.failed', { response: { id, status: 'failed', error: { code: String(code), message: message ?? 'Fireworks stream failed' } } });
        return;
      }
      if (chunk.usage) usage = responseUsage(chunk.usage);
      // The Responses API names the model that served the turn. Codex through
      // 0.175 reads only the `openai-model` response header, and does not
      // record a serving model on its handle_responses span, so this field
      // informs clients but does not price Auto in the analytics source yet.
      if (typeof chunk.model === 'string' && chunk.model) servingModel = chunk.model;
      for (const choice of chunk.choices ?? []) {
        if (choice.index !== 0) unsupported('Unexpected Fireworks choice index');
        const delta = choice.delta ?? {};
        if (delta.reasoning_content) {
          if (!thought) {
            const item = { id: `rs_${id}`, type: 'reasoning', summary: [] };
            thought = { item, index: next++, text: '' };
            yield added(item, thought.index);
            yield event('response.reasoning_summary_part.added', { item_id: item.id, output_index: thought.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
          }
          thought.text += delta.reasoning_content;
          yield event('response.reasoning_summary_text.delta', { item_id: thought.item.id, output_index: thought.index, summary_index: 0, delta: delta.reasoning_content });
        }
        if (delta.content) {
          if (!message) {
            const item = { id: `msg_${id}`, type: 'message', role: 'assistant', content: [] };
            message = { item, index: next++, text: '' };
            yield added(item, message.index);
            yield event('response.content_part.added', { item_id: item.id, output_index: message.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
          }
          message.text += delta.content;
          yield event('response.output_text.delta', { item_id: message.item.id, output_index: message.index, content_index: 0, delta: delta.content });
        }
        for (const part of delta.tool_calls ?? []) {
          if (!Number.isInteger(part.index) || part.index < 0) unsupported('Invalid Fireworks tool index');
          let call = calls.get(part.index);
          if (!call) {
            // Its output_index is assigned when the item is announced, so announced items number in the order they are
            // sent even when one waits for the stream to end (Bugbot on #2366).
            call = { itemId: `fc_${id}_${part.index}`, index: -1, id: '', name: '', args: '', pending: [] };
            calls.set(part.index, call);
          }
          call.id += part.id ?? '';
          call.name += part.function?.name ?? '';
          const args = part.function?.arguments;
          if (args) call.pending.push(args);
          // A call commits on its first argument chunk, as before. A name that matches is not enough: a streamed name
          // may pass through a shorter tool (`read` on its way to `read_file`), so a no-argument call is committed once
          // the stream has ended (below), when the name is final (Bugbot on #2366).
          if (!call.tool && call.id && names.has(call.name) && call.pending.length) {
            call.tool = names.get(call.name);
            call.index = next++;
            yield added(callItem(call), call.index);
          }
          if (call.tool) {
            for (const arg of call.pending.splice(0)) {
              call.args += arg;
              yield event('response.function_call_arguments.delta', { item_id: call.itemId, output_index: call.index, delta: arg });
            }
          }
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    }
    if (!ended || !finish) unsupported('Fireworks stream ended before completion');
    if (finish === 'length' || finish === 'content_filter') {
      const output = message ? [{ ...message.item, status: 'incomplete', content: [{ type: 'output_text', text: message.text, annotations: [] }] }] : [];
      const reason = finish === 'length' ? 'max_output_tokens' : finish;
      yield event('response.incomplete', { response: { id, status: 'incomplete', ...(servingModel && { model: servingModel }), usage, output, incomplete_details: { reason } } });
      return;
    }
    if (!['stop', 'tool_calls', 'function_call'].includes(finish) || (finish !== 'stop' && !calls.size)) {
      unsupported(`Fireworks stopped with ${String(finish).slice(0, 40)}`);
    }
    // A call that takes nothing, or whose name completed after its first argument chunk, was never committed above:
    // commit it now that its name is final, and carry its argument deltas (none, for a no-argument call).
    const ids = new Set();
    for (const call of calls.values()) {
      if (!call.tool && call.id && names.has(call.name)) {
        call.tool = names.get(call.name);
        call.index = next++;
        yield added(callItem(call), call.index);
        for (const arg of call.pending.splice(0)) {
          call.args += arg;
          yield event('response.function_call_arguments.delta', { item_id: call.itemId, output_index: call.index, delta: arg });
        }
      }
      if (!call.tool || !call.id || ids.has(call.id) || names.get(call.name) !== call.tool) {
        unsupported('Fireworks returned an unknown, duplicate or incomplete function call');
      }
      ids.add(call.id);
    }
    // Close every item in output_index order, whatever order the stream (or the end-of-stream commit) gave them. The
    // event strings are built as they are yielded, so `sequence_number` still increases in the order sent (Bugbot on
    // #2366).
    const closes = [];
    if (thought) closes.push([thought.index, () => [done({ ...thought.item, summary: [{ type: 'summary_text', text: thought.text }] }, thought.index)]]);
    if (message) {
      closes.push([message.index, () => [
        event('response.output_text.done', { item_id: message.item.id, output_index: message.index, content_index: 0, text: message.text }),
        done({ ...message.item, content: [{ type: 'output_text', text: message.text, annotations: [] }] }, message.index),
      ]]);
    }
    for (const call of calls.values()) {
      // A call that takes nothing arrives with no argument delta at all; the harness parses its arguments as JSON,
      // so the completed item says `{}` rather than an empty string (claude-responses/stream.js does the same).
      const args = call.args || '{}';
      closes.push([call.index, () => [
        event('response.function_call_arguments.done', { item_id: call.itemId, output_index: call.index, arguments: args }),
        done(callItem(call, args), call.index),
      ]]);
    }
    for (const [, build] of closes.sort((a, b) => a[0] - b[0])) for (const ev of build()) yield ev;
    yield event('response.completed', { response: { id, status: 'completed', ...(servingModel && { model: servingModel }), usage } });
  } catch (error) {
    yield event('response.failed', { response: { id, status: 'failed', error: { code: 'server_error', message: error.message } } });
  }
}

module.exports = { chatRequest, responseEvents };
