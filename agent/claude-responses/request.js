'use strict';

const { pdfDocuments } = require('../codex-claude-pdf');
const { createHash } = require('node:crypto');
const { z } = require('zod');

const text = z.string();
const toolName = text.regex(/^[A-Za-z0-9_-]{1,64}$/);
const callId = text.regex(/^[A-Za-z0-9_-]{1,64}$/);
const jsonObject = z.record(text, z.json());
const namespace = text.min(1).max(256).optional();
const content = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('input_text'), text }),
  z.object({ type: z.literal('output_text'), text }),
  z.object({ type: z.literal('input_image'), image_url: text }),
]));
const items = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('message'), role: z.enum(['user', 'assistant', 'developer', 'system']), content }),
  z.object({ type: z.literal('function_call'), name: toolName, namespace, call_id: callId, arguments: text }),
  z.object({ type: z.literal('custom_tool_call'), name: toolName, namespace, call_id: callId, input: text }),
  z.object({ type: z.literal('function_call_output'), call_id: callId, output: z.union([text, content]) }),
  z.object({ type: z.literal('custom_tool_call_output'), call_id: callId, output: z.union([text, content]) }),
]));
const tool = z.discriminatedUnion('type', [
  z.object({ type: z.literal('function'), name: toolName, description: text.optional(), parameters: jsonObject, strict: z.boolean().nullish() }),
  z.object({ type: z.literal('custom'), name: toolName, description: text.optional(), format: z.discriminatedUnion('type', [
    z.object({ type: z.literal('text') }),
    z.object({ type: z.literal('grammar'), syntax: z.enum(['lark', 'regex']), definition: text }),
  ]).optional() }),
]);
const tools = z.array(z.union([tool, z.object({
  type: z.literal('namespace'), name: text.min(1).max(256), description: text.optional(), tools: z.array(tool),
})]));
// The pinned Claude profiles' output limits: Opus 5.5 and Sonnet 5.5 take 128K output tokens, Haiku 4.5 64K.
// Codex omits `max_output_tokens` on a model whose metadata it does not know
// (probed against Codex 0.172), so an absent field must get Claude's streaming default rather than a cap that
// truncates a normal coding turn.
const MAX_OUTPUT_TOKENS = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
const outputLimit = profile => /claude-haiku-4-5/.test(profile) ? 64_000 : MAX_OUTPUT_TOKENS;

const request = z.strictObject({
  model: text, stream: z.literal(true), store: z.literal(false), instructions: text.nullish(),
  input: z.union([text, items]), tools: tools.default([]), tool_choice: z.union([
    z.enum(['auto', 'none', 'required']),
    z.strictObject({ type: z.enum(['function', 'custom']), name: toolName, namespace: text.optional() }),
  ]).optional(),
  parallel_tool_calls: z.boolean().optional(), max_output_tokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS).optional(),
  truncation: z.literal('disabled').optional(),
  // Codex sends these hints even on providers without OpenAI reasoning or prompt caching.
  reasoning: z.object({ effort: text.nullish(), summary: text.nullish() }).nullish(),
  include: z.array(z.literal('reasoning.encrypted_content')).optional(),
  prompt_cache_key: text.nullish(),
  text: z.strictObject({
    verbosity: z.enum(['low', 'medium', 'high']).nullish(),
    format: z.strictObject({ type: z.literal('text') }).optional(),
  }).nullish(),
  client_metadata: z.record(text, text).optional(),
});

class RequestError extends Error {
  constructor(message, status = 400, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function block(part) {
  if (part.type !== 'input_image') return { type: 'text', text: part.text };
  const image = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.image_url);
  if (!image) throw new RequestError('Images must be inline PNG, JPEG, GIF or WebP data URLs');
  return { type: 'image', source: { type: 'base64', media_type: `image/${image[1]}`, data: image[2] } };
}

function argumentsObject(value) {
  try { return jsonObject.parse(JSON.parse(value)); }
  catch { throw new RequestError('Function arguments must be a JSON object'); }
}

function bedrockName(name, namespace) {
  if (!namespace) return name;
  const hash = createHash('sha256').update(JSON.stringify([namespace, name])).digest('hex').slice(0, 24);
  return `${name.slice(0, 38)}_${hash}`;
}

function toBedrockMessages(body, expectedProfile, pdfConfig) {
  const parsed = request.safeParse(body);
  if (!parsed.success) {
    const where = parsed.error.issues[0].path.join('.') || 'body';
    throw new RequestError(`Unsupported Responses request shape at ${where}`);
  }
  const req = parsed.data;
  if (req.model !== expectedProfile) throw new RequestError('The gateway does not allow this Claude profile', 403, 'model_not_allowed');
  const maxTokens = req.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (maxTokens > outputLimit(req.model)) {
    throw new RequestError(`max_output_tokens exceeds the Claude profile's ${outputLimit(req.model)} token output limit`);
  }
  const documents = pdfDocuments(pdfConfig);
  const identities = new Map();
  const define = (definition, namespace, description) => {
    const name = bedrockName(definition.name, namespace);
    if (identities.has(name)) throw new RequestError('Tool names must be unique');
    identities.set(name, { name: definition.name, namespace, custom: definition.type === 'custom' });
    const about = [description, definition.description || definition.name].filter(Boolean);
    if (definition.type === 'function') return { name, description: about.join('\n'),
      input_schema: definition.parameters, ...(definition.strict ? { strict: true } : {}) };
    about.push('Pass the raw tool input verbatim in the input string.');
    if (definition.format?.type === 'grammar') about.push(`${definition.format.syntax} grammar:\n${definition.format.definition}`);
    return { name, description: about.join('\n'),
      input_schema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false } };
  };
  const definitions = req.tools.flatMap(entry => entry.type === 'namespace'
    ? entry.tools.map(definition => define(definition, entry.name, entry.description))
    : [define(entry)]);
  const system = req.instructions ? [{ type: 'text', text: req.instructions }] : [];
  const messages = [];
  const pending = new Map();
  const calls = new Set();
  const append = (role, blocks) => {
    if (!blocks.length) return;
    const previous = messages[messages.length - 1];
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  const input = typeof req.input === 'string'
    ? items.parse([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: req.input }] }]) : req.input;
  for (const item of input) {
    if (item.type === 'message') {
      if (pending.size && (item.role !== 'assistant' || messages[messages.length - 1]?.role !== 'assistant')) {
        throw new RequestError('Tool calls must be followed by their results');
      }
      if (item.role === 'developer' || item.role === 'system') {
        for (const part of item.content) {
          if (part.type !== 'input_text') throw new RequestError('Instructions must be text');
          if (part.text) system.push({ type: 'text', text: part.text });
        }
      } else if (item.role === 'user') {
        append('user', item.content.flatMap(part => {
          if (part.type !== 'input_text') return [block(part)];
          try { return documents(part.text); }
          catch { throw new RequestError('A PDF attachment is unavailable or exceeds the Claude attachment limits'); }
        }));
      } else append(item.role, item.content.filter(part => part.type === 'input_image' || part.text).map(block));
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (calls.has(item.call_id)) throw new RequestError('Duplicate tool call id');
      if (pending.size && messages[messages.length - 1]?.role !== 'assistant') {
        throw new RequestError('Tool calls must be followed by their results');
      }
      calls.add(item.call_id);
      pending.set(item.call_id, item.type);
      append('assistant', [{ type: 'tool_use', id: item.call_id, name: bedrockName(item.name, item.namespace),
        input: item.type === 'function_call' ? argumentsObject(item.arguments) : { input: item.input } }]);
    } else {
      const expected = item.type === 'function_call_output' ? 'function_call' : 'custom_tool_call';
      if (pending.get(item.call_id) !== expected) throw new RequestError('Tool result has no matching call');
      pending.delete(item.call_id);
      const output = typeof item.output === 'string' ? [{ type: 'text', text: item.output || '(empty output)' }]
        : item.output.map(block).filter(part => part.type !== 'text' || part.text);
      append('user', [{ type: 'tool_result', tool_use_id: item.call_id,
        content: output.length ? output : [{ type: 'text', text: '(empty output)' }] }]);
    }
  }
  if (pending.size || messages[0]?.role !== 'user') throw new RequestError('Expected a conversation starting with a user and with no pending tool calls');
  if (req.tool_choice === 'required' && !definitions.length) throw new RequestError('Required tool choice needs tools');
  if (calls.size && (!definitions.length || req.tool_choice === 'none')) {
    throw new RequestError('Conversation history with tool calls requires enabled tools');
  }
  let toolChoice = { type: req.tool_choice === 'required' ? 'any' : 'auto' };
  if (req.tool_choice && typeof req.tool_choice === 'object') {
    const { name, namespace, type } = req.tool_choice;
    const nativeName = bedrockName(name, namespace);
    const identity = identities.get(nativeName);
    if (!identity || identity.custom !== (type === 'custom')) throw new RequestError('Named tool choice needs a matching tool');
    toolChoice = { type: 'tool', name: nativeName };
  }
  const messagesRequest = {
    anthropic_version: 'bedrock-2023-05-31', messages, ...(system.length && { system }),
    max_tokens: maxTokens,
    ...(definitions.length && req.tool_choice !== 'none' && { tools: definitions, tool_choice: {
      ...toolChoice,
      ...(req.parallel_tool_calls === false && { disable_parallel_tool_use: true }),
    } }),
  };
  return { messagesRequest, identities };
}

module.exports = { RequestError, toBedrockMessages };
