'use strict';
const { CODEX_ERGO_PROFILE, codexFireworksModel } = require('./chat-engines');
// A Codex chat turn's stream (codex-app.js's stdout: its own `termag` lines and Codex's app-server notifications)
// as the Claude stream-json subset the backend and the simple UI already read, so a turn on the codex engine
// (chat-engines.js, chat-codex-v2) looks like a Claude turn from the box on: system/init, stream_event (the words as
// they come), assistant (text, thinking, tool_use), user/tool_result and result. Pure: chat-turn.js feeds it the
// turn's stdout line by line and writes what comes back to events.jsonl (and, since the turn wrapper keeps the
// chat's transcript, to that transcript, which takes only assistant and user lines).
//
// App-server notifications (Codex 0.169.0, agent/fixtures/codex/0.169.0/), and what each becomes:
// - item/started agentMessage, item/agentMessage/delta, item/completed agentMessage: a streamed message, Claude's
//   partial-message events (message_start, content_block_start, text_delta, content_block_stop) under one message
//   id, then the whole message as `assistant` with that id, which takes the streamed text's place;
// - item/completed reasoning: a thinking block (its summary, else its raw text);
// - item/started and item/completed for a tool (commandExecution, fileChange, mcpToolCall, webSearch,
//   dynamicToolCall, collabAgentToolCall, imageView): its tool_use once it starts, named as Claude's tool of that
//   kind (Bash, Write, Edit, WebSearch, mcp__<server>__<tool>, …), and its tool_result once it completes; failed or
//   declined (and a command's non-zero exit) is an error. A tool first heard of complete gets both at once;
// - turn/plan/updated: a TodoWrite, Claude's own plan tool, with the plan's steps as its todos;
// - codex-app's question lines (request_user_input, chat-questions.js): the question-request event as it is (the chat's
//   question card), then at its answer the question-answer event and an AskUserQuestion tool_use with its tool_result,
//   so the transcript keeps what was asked and answered (never a secret answer);
// - an agentMessage with `delivery: "async"` (request_user_input_async, send_message_to_user_async): a message like
//   any other, its text Codex's own rendering of the questions; the person's reply is their next chat message;
// - everything else (the person's own message, token usage, reroutes): nothing.
// The turn ends on codex-app's result line.

const { randomUUID } = require('crypto');
const { refBlocks } = require('./chat-images');

/** The most of a tool's output kept as its result's text, as the chat shows a long one cut. */
const RESULT_MAX = 16 * 1024;
/** The model backend a Codex turn's tokens are billed on (the termag gateway's Bedrock route). */
const CODEX_BACKEND = 'bedrock';
/** The tool items, by Codex's type. */
const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall', 'collabAgentToolCall', 'imageView']);

function str(v) { return typeof v === 'string' ? v : undefined; }
function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }

function cut(text) {
  return text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n… (cut)` : text;
}

/** `/bin/zsh -lc 'ls -1'` as the command the model wrote, `ls -1`: Codex's own parse when it has one, else the wrapper off. */
function commandText(item) {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  if (actions.length === 1 && str(actions[0] && actions[0].command)) return actions[0].command;
  const raw = str(item.command) || '';
  const m = /^\/(?:usr\/)?bin\/(?:ba|z)?sh -l?c '([\s\S]*)'$/.exec(raw);
  return m ? m[1].replace(/'\\''/g, "'") : raw;
}

/** A tool item's name: Claude's for its kind, so the chat draws it as it draws Claude's. */
function nameOf(item) {
  switch (item.type) {
    case 'commandExecution': return 'Bash';
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return changes.length === 1 && obj(changes[0].kind).type === 'add' ? 'Write' : 'Edit';
    }
    case 'mcpToolCall': return `mcp__${str(item.server) || 'mcp'}__${str(item.tool) || 'tool'}`;
    case 'webSearch': return 'WebSearch';
    case 'imageView': return 'Read';
    case 'collabAgentToolCall': return str(item.tool) || 'Collaboration';
    case 'dynamicToolCall': return str(item.tool) || 'Tool';
    default: return 'Tool';
  }
}

/** A tool item's input in the shape Claude's tool of that name takes. */
function inputOf(item) {
  switch (item.type) {
    case 'commandExecution': return { command: commandText(item) };
    case 'fileChange': {
      const changes = (Array.isArray(item.changes) ? item.changes : []).filter(c => c && typeof c.path === 'string');
      const first = changes[0] || {};
      if (changes.length === 1 && obj(first.kind).type === 'add') return { file_path: first.path, content: str(first.diff) || '' };
      return {
        file_path: first.path || '',
        ...(changes.length > 1 && { files: changes.map(c => c.path) }),
        ...(changes.length === 1 && str(first.diff) && { diff: first.diff }),
      };
    }
    case 'mcpToolCall': {
      const a = item.arguments;
      return a && typeof a === 'object' && !Array.isArray(a) ? { ...a } : (a == null ? {} : { arguments: a });
    }
    case 'webSearch': {
      const action = obj(item.action);
      return { query: str(item.query) || str(action.query) || str(action.url) || '' };
    }
    case 'imageView': return { file_path: str(item.path) || '' };
    case 'collabAgentToolCall': return { description: str(item.prompt) || str(item.tool) || '' };
    case 'dynamicToolCall': {
      const a = item.arguments;
      return a && typeof a === 'object' && !Array.isArray(a) ? { ...a } : {};
    }
    default: return {};
  }
}

/** Whether a finished tool item failed. */
function failedOf(item) {
  if (item.status === 'failed' || item.status === 'declined') return true;
  if (item.type === 'commandExecution' && Number.isInteger(item.exitCode) && item.exitCode !== 0) return true;
  if (item.type === 'mcpToolCall' && item.error) return true;
  if (item.type === 'dynamicToolCall' && item.success === false) return true;
  return false;
}

/** What a finished tool item returned, as Claude's tool_result text. */
function resultText(item) {
  switch (item.type) {
    case 'commandExecution': {
      const out = str(item.aggregatedOutput) || '';
      if (item.status === 'declined') return 'Declined: Codex did not run it';
      return cut(Number.isInteger(item.exitCode) && item.exitCode !== 0 ? `${out.replace(/\n+$/, '')}${out ? '\n' : ''}exit ${item.exitCode}` : out);
    }
    case 'fileChange': {
      if (item.status === 'declined') return 'Declined: Codex did not run it';
      const paths = (Array.isArray(item.changes) ? item.changes : []).map(c => c && c.path).filter(p => typeof p === 'string');
      return item.status === 'failed' ? `Could not edit ${paths.join(', ')}` : `Edited ${paths.join(', ')}`;
    }
    case 'mcpToolCall': {
      if (item.error) return cut(str(obj(item.error).message) || 'The tool failed');
      const content = Array.isArray(obj(item.result).content) ? item.result.content : [];
      const text = content.map(c => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
      return cut(text || JSON.stringify(obj(item.result).structuredContent ?? ''));
    }
    case 'dynamicToolCall': {
      const content = Array.isArray(item.contentItems) ? item.contentItems : [];
      return cut(content.map(c => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n'));
    }
    case 'webSearch': return 'Searched';
    default: return '';
  }
}

/** The thinking a reasoning item carries: its summary, else its raw text. */
function thinkingOf(item) {
  const parts = (Array.isArray(item.summary) && item.summary.length ? item.summary : Array.isArray(item.content) ? item.content : [])
    .filter(s => typeof s === 'string' && s.trim());
  return parts.join('\n\n');
}

/**
 * Codex's usage for the turn (codex-app.js sums its requests') as Claude's: its input counts the cached part,
 * Claude's doesn't — neither the read nor the written part. Both come out of the input: the written tokens are
 * also reported as `cache_creation_input_tokens`, and counting them in both would price them twice (Bugbot on
 * #2366: the claude-responses adapter adds cache writes to the Responses API's `input_tokens`).
 */
function usageOf(u) {
  if (!u || typeof u !== 'object') return undefined;
  const num = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const cached = num(u.cachedInputTokens);
  const written = num(u.cacheWriteInputTokens);
  return {
    input_tokens: Math.max(0, num(u.inputTokens) - cached - written),
    output_tokens: num(u.outputTokens),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: written,
  };
}

/** US CRIS Standard, including 30-minute writes, at all context lengths. Keep aligned with the pricing table (services/modelPricing.ts). */
function ergoRunEstimate(u, usage) {
  if (!ergoUsageKnown(u)) return null;
  // The output count already includes reasoning. Rates are dollars per million tokens.
  return (usage.input_tokens * 1.10 + usage.output_tokens * 3.30
    + usage.cache_read_input_tokens * 0.033 + usage.cache_creation_input_tokens * 1.375) / 1e6;
}

function ergoUsageKnown(u) {
  return Boolean(u && [u.inputTokens, u.outputTokens, u.cachedInputTokens, u.cacheWriteInputTokens]
    .every(n => Number.isSafeInteger(n) && n >= 0)
    && u.cachedInputTokens + u.cacheWriteInputTokens <= u.inputTokens);
}

/** The last request's footprint and Codex's effective window, including the cached part once. */
function codexContext(tokenUsage, model, sessionId) {
  const tokens = tokenUsage?.last?.totalTokens;
  const window = tokenUsage?.modelContextWindow;
  if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isSafeInteger(window) || window <= 0) return null;
  return { type: 'system', subtype: 'codex_context', tokens, window, model, session_id: sessionId };
}

/** How a turn's status reads as Claude's result. */
function resultOf(status) {
  if (status === 'completed') return { subtype: 'success', isError: false };
  return { subtype: 'error_during_execution', isError: true };
}

const PLAN_STATUS = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' };

/**
 * A normaliser for one turn: `push(line)` returns the Claude-shaped events a line of the turn's stream makes (often
 * none), `end()` what the turn still needs once it is gone (a message or a tool a stop cut off).
 */
function createCodexNormalizer({ now = () => Date.now(), turnTag = randomUUID().slice(0, 8) } = {}) {
  let sessionId = null;
  let model = null;
  const billingBackend = () => codexFireworksModel(model) ? 'fireworks' : CODEX_BACKEND;
  let lastCompletedText = '';
  let lastPartialText = '';
  // A steer cut the running message off; close it when the next one starts.
  let steerPending = false;
  let context = null;
  let contextTurn = null;
  let compacting = false;
  let compactionTurn = null;
  let compactContext = null;
  let n = 0;
  let plans = 0;
  // By Codex's item id: the streamed message's id, the text so far, and whether it was ended.
  const messages = new Map();
  // By Codex's item id: { item, used, resulted }.
  const tools = new Map();
  const children = new Map();
  // By question id (q1, …): the questions codex-app put to the person, for the transcript's AskUserQuestion at its answer.
  const asked = new Map();
  // Unique across the session's turns, not just this one: the chat keys an assistant message by its id, and each turn
  // is a new normaliser counting from one (as cursor-events.js and devin-events.js do).
  const msgId = () => `codex-${turnTag}-${(++n).toString(36)}`;
  const stamp = () => new Date(now()).toISOString();
  const base = () => (sessionId ? { session_id: sessionId } : {});
  const assistant = (content, id = msgId()) => ({
    type: 'assistant',
    message: { id, role: 'assistant', ...(model ? { model } : {}), content },
    ...base(),
    timestamp: stamp(),
  });
  const stream = event => ({ type: 'stream_event', event, ...base() });
  const toolResult = (id, content, isError) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }] },
    ...base(),
    timestamp: stamp(),
  });

  const startMessage = (itemId) => {
    if (messages.has(itemId)) return [];
    // Only a steer cuts a stream off without an item/completed. Without one, an
    // item/started beside an open message is an interleaved message whose own
    // completion still carries its text: leave it open, or that text is lost.
    const out = steerPending ? closeOpen() : [];
    const m = { id: msgId(), text: '', open: true };
    messages.set(itemId, m);
    return [
      ...out,
      stream({ type: 'message_start', message: { id: m.id, role: 'assistant', ...(model ? { model } : {}), content: [] } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ];
  };
  const endMessage = (itemId, text) => {
    const m = messages.get(itemId);
    const out = [];
    let id;
    if (m && m.open) {
      m.open = false;
      id = m.id;
      out.push(stream({ type: 'content_block_stop', index: 0 }));
    } else if (m) {
      return [];
    }
    const words = typeof text === 'string' ? text : (m ? m.text : '');
    if (!m) messages.set(itemId, { id: null, text: words, open: false });
    if (words.trim()) {
      // Heard of only complete, never started: anything still open began first,
      // so close it now and keep the transcript in the order the person saw.
      if (!m) out.push(...closeOpen());
      out.push(assistant([{ type: 'text', text: words }], id));
      if (typeof text === 'string') lastCompletedText = words;
      else lastPartialText = words;
    }
    return out;
  };
  // A steer cuts the running message off without an item/completed. Close it
  // before the next one starts, so the transcript and chat keep the same order.
  const closeOpen = () => {
    const out = [];
    for (const [id, m] of messages) if (m.open) out.push(...endMessage(id));
    steerPending = false;
    return out;
  };
  const useTool = (item) => {
    const t = tools.get(item.id) || { used: false, resulted: false };
    t.item = { ...obj(t.item), ...item };
    tools.set(item.id, t);
    if (t.used) return [];
    t.used = true;
    return [assistant([{ type: 'tool_use', id: item.id, name: nameOf(t.item), input: inputOf(t.item) }])];
  };
  const finishTool = (item) => {
    const out = useTool(item);
    const t = tools.get(item.id);
    if (t.resulted) return out;
    t.resulted = true;
    out.push(toolResult(item.id, resultText(t.item), failedOf(t.item)));
    return out;
  };

  // The parent's activity items name the child. Child turns have an independent
  // stream, including their own tool call ids and final answer.
  const childEvents = (c, events) => events.map(e => ({ ...e, ...base(), parent_tool_use_id: c.callId, termag_agent_id: c.id }));
  const finishChild = (c, status, error, durationMs) => {
    if (c.done) return [];
    c.done = true;
    // The child's Agent call is settled below: the parent's flush must not also
    // report it as a tool that stopped before it finished.
    const callTool = tools.get(c.callId);
    if (callTool) callTool.resulted = true;
    const tail = childEvents(c, c.normalizer.end());
    const usage = [c.tokens && `total_tokens: ${c.tokens}`, Number.isFinite(durationMs) && `duration_ms: ${durationMs}`].filter(Boolean).join(' ');
    const body = status === 'completed'
      ? `The report follows:\n${cut(c.report).split('\n').map(s => `  ${s}`).join('\n')}\nagentId: ${c.id}${usage ? `\n<usage>${usage}</usage>` : ''}`
      : cut(error || `Subagent ${status}`);
    const result = toolResult(c.callId, body, status !== 'completed');
    return [...tail, result];
  };
  const activity = item => {
    const id = str(item.agentThreadId);
    if (!id || !/^[0-9a-f-]{36}$/i.test(id) || !str(item.id)) return [];
    const c = children.get(id);
    if (item.kind === 'interrupted') return c ? finishChild(c, item.kind) : [];
    // Codex emits `completed` for a failed child's turn too, so it is not a
    // success verdict: the child's own turn/completed carries the status and
    // settles the call (and a flush settles it if that never arrives).
    if (item.kind === 'completed') return [];
    if (!['started', 'interacted'].includes(item.kind) || (c && (!c.done || c.callId === item.id))) return [];
    const child = { id, callId: item.id, normalizer: createCodexNormalizer({ now }), tokens: 0, report: '', done: false };
    children.set(id, child);
    // Register the Agent call so a stop or a parent end settles it with a
    // tool_result (finishChild does, via flush), as every other tool is.
    tools.set(item.id, { used: true, resulted: false, item: { id: item.id } });
    child.normalizer.push(JSON.stringify({ termag: 'ready', sessionId: id, model: item.model || model }));
    const description = str(item.agentPath)?.split('/').filter(Boolean).pop()?.replace(/_/g, ' ') || 'Codex subagent';
    return [assistant([{ type: 'tool_use', id: item.id, name: 'Agent', input: {
      description, subagent_type: 'Codex', codexThreadId: id, model: item.model || model,
    } }])];
  };
  const onNotification = (method, p) => {
    if (p.threadId && sessionId && p.threadId !== sessionId) {
      const c = children.get(p.threadId);
      if (!c || c.done) return [];
      if (method === 'turn/completed') return finishChild(c, p.turn?.status, str(p.turn?.error?.message), p.turn?.durationMs);
      const tokens = p.tokenUsage?.last?.totalTokens;
      if (method === 'thread/tokenUsage/updated' && Number.isFinite(tokens)) c.tokens += tokens;
      if (method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) c.report = p.item.text;
      return childEvents(c, c.normalizer.push(JSON.stringify({ method, params: p })));
    }
    if (p.item?.type === 'subAgentActivity' && (method === 'item/started' || method === 'item/completed')) return activity(p.item);
    const item = obj(p.item);
    switch (method) {
      case 'thread/tokenUsage/updated': {
        const event = codexContext(p.tokenUsage, model, sessionId);
        if (!event) return [];
        if (compacting) {
          if (p.turnId === compactionTurn) compactContext = event;
          else if (!context) context = event; // A resumed thread can replay its pre-compact reading here.
          return [];
        }
        context = event;
        contextTurn = p.turnId;
        return [event];
      }
      case 'item/started':
        if (item.type === 'contextCompaction') {
          compacting = true;
          compactionTurn = p.turnId;
          compactContext = null;
          return [{ type: 'system', subtype: 'status', status: 'compacting', ...base() }];
        }
        if (item.type === 'agentMessage' && str(item.id)) return startMessage(item.id);
        if (TOOL_TYPES.has(item.type) && str(item.id)) return useTool(item);
        return [];
      case 'item/agentMessage/delta': {
        const id = str(p.itemId);
        const delta = str(p.delta);
        if (!id || !delta) return [];
        const out = startMessage(id);
        const m = messages.get(id);
        if (!m.open) return out;
        m.text += delta;
        out.push(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }));
        return out;
      }
      case 'item/completed':
        if (item.type === 'contextCompaction') {
          // Without an item/started some servers deliver the new measurement immediately before
          // item/completed. A replayed reading from the old turn cannot supply post-compact fill.
          const measured = compactContext || (!compacting && p.turnId && p.turnId === contextTurn ? context : null);
          const pre = measured === context ? null : context?.tokens ?? null;
          const boundary = { type: 'system', subtype: 'compact_boundary', uuid: randomUUID(), timestamp: stamp(), compact_metadata: { pre_tokens: pre }, ...base() };
          compacting = false;
          context = measured;
          contextTurn = p.turnId;
          compactContext = null;
          return context ? [boundary, context] : [boundary];
        }
        if (item.type === 'agentMessage' && str(item.id)) return endMessage(item.id, str(item.text));
        if (item.type === 'reasoning') {
          const thinking = thinkingOf(item);
          return thinking ? [assistant([{ type: 'thinking', thinking }])] : [];
        }
        if (TOOL_TYPES.has(item.type) && str(item.id)) return finishTool(item);
        return [];
      case 'turn/plan/updated': {
        const steps = Array.isArray(p.plan) ? p.plan.filter(s => s && typeof s.step === 'string') : [];
        if (!steps.length) return [];
        const id = `codex-plan-${turnTag}-${(++plans).toString(36)}`;
        const todos = steps.map(s => ({ content: s.step, status: PLAN_STATUS[s.status] || 'pending', activeForm: s.step }));
        return [assistant([{ type: 'tool_use', id, name: 'TodoWrite', input: { todos } }]), toolResult(id, 'Plan updated', false)];
      }
      case 'error': {
        // Codex retrying (a dropped connection, a 5xx: `willRetry`, and unbounded_connection_retries keeps at it) says
        // so as Claude Code says its own API retries, so the chat shows it instead of a silent "thinking". A final
        // error ends the turn, and turn/completed carries it.
        const message = str(obj(p.error).message);
        if (p.willRetry !== true) return [];
        return [{ type: 'system', subtype: 'api_retry', engine: 'codex', ...(message && { error: message.slice(0, 300) }), ...base() }];
      }
      default:
        return [];
    }
  };
  const question = (ev) => {
    if (ev.type === 'question-request' && str(ev.id) && Array.isArray(ev.questions)) {
      asked.set(ev.id, ev.questions);
      return [ev];
    }
    if (ev.type !== 'question-answer' || !str(ev.id)) return [];
    const qs = asked.get(ev.id);
    if (!qs) return [ev];
    asked.delete(ev.id);
    const id = `codex-question-${turnTag}-${ev.id}`;
    const input = { questions: qs.map(q => ({ question: q.question, header: q.header, options: q.options.map(o => ({ label: o.label, description: o.description })), multiSelect: false })) };
    const answers = obj(ev.answers);
    const said = qs.map((q) => {
      const a = Array.isArray(answers[q.id]) ? answers[q.id].join(', ') : null;
      return `"${q.question}"="${q.secret && ev.by === 'person' ? '(a secret answer)' : (a ?? '(no answer)')}"`;
    }).join(' ');
    const why = {
      person: 'The person answered in the chat:',
      skipped: 'The person skipped the question.',
      timeout: 'No answer came within 15 minutes.',
      stopped: 'The turn was stopped before the person answered.',
      ended: 'The turn ended before the person answered.',
      cancelled: 'Codex withdrew the question.',
      superseded: 'The person sent a message instead of answering; it follows.',
    }[ev.by] || 'The person answered in the chat:';
    // The tool call and result are the transcript's, not the turn's word: a question-answer with `waiting` still open
    // must keep the session waiting on the person, so these carry no status (backend/src/services/chatRunner.ts statusForChatEvent).
    const quietAssistant = { ...assistant([{ type: 'tool_use', id, name: 'AskUserQuestion', input }]), statusQuiet: true };
    const quietResult = { ...toolResult(id, ev.by === 'person' ? `${why} ${said}` : why, false), statusQuiet: true };
    return [ev, quietAssistant, quietResult];
  };
  /**
   * Whatever a stop cut off: a child still working (its own normalizer flushes
   * its partial message, so the saved transcript keeps it), a message still
   * streaming, and a tool that never finished. Idempotent: every flush after
   * the first finds nothing open.
   */
  let retainedTools = new Set();
  const flush = ({ background = false } = {}) => {
    const out = [];
    for (const c of children.values()) if (!c.done) out.push(...finishChild(c, 'interrupted'));
    for (const [itemId, m] of messages) if (m.open) out.push(...endMessage(itemId));
    for (const t of tools.values()) {
      if (t.resulted || (background && retainedTools.has(t.item.id))) continue;
      t.resulted = true;
      out.push(toolResult(t.item.id, 'Stopped before it finished', true));
    }
    return out;
  };

  return {
    push(line) {
      let e;
      try { e = JSON.parse(line); } catch { return []; }
      if (!e || typeof e !== 'object') return [];
      if (e.termag === 'ready') {
        if (typeof e.sessionId === 'string') sessionId = e.sessionId;
        model = str(e.model) || null;
        // backend is the inference billing route, independent of the Codex runner.
        return [{ type: 'system', subtype: 'init', session_id: e.sessionId, ...(str(e.cwd) && { cwd: e.cwd }), ...(model && { model }), engine: 'codex', backend: billingBackend() }];
      }
      if (e.termag === 'steered') {
        // A message steered in with images (chat-codex-images-v1): their references, as the box keeps them, then its text.
        const pictures = refBlocks(e.images);
        const content = pictures.length ? [...pictures, ...(e.text ? [{ type: 'text', text: e.text }] : [])] : e.text;
        // The running agent message this interrupts may never complete: close it
        // when the model's next message starts (startMessage, endMessage).
        steerPending = true;
        return [{ type: 'user', isReplay: true, midTurn: true, uuid: e.uuid, timestamp: stamp(), message: { role: 'user', content }, ...base() }];
      }
      if (e.termag === 'question') return question(obj(e.event));
      if (e.termag === 'goal') return [{ type: 'chat-goal', goal: e.goal }];
      if (e.termag === 'goal-error') return [{ type: 'chat-goal-error', message: str(e.message) }];
      if (e.termag === 'approval') {
        // A declined approval's item completes as declined, which says so; nothing to add.
        return [];
      }
      if (e.termag === 'background-tasks') {
        const tasks = Array.isArray(e.tasks) ? e.tasks : [];
        retainedTools = new Set(tasks.map(task => task.task_id));
        return [{ type: 'system', subtype: 'background_tasks_changed', tasks }];
      }
      if (e.termag === 'background-wake') return [{ type: 'system', subtype: 'task_notification', engine: 'codex' }];
      if (e.termag === 'user-stop') return [{ type: 'user-stop', scope: 'turn' }];
      if (e.termag === 'result') {
        const r = resultOf(e.status);
        const out = flush({ background: e.background === true });
        const usage = usageOf(e.usage);
        const estimate = model === CODEX_ERGO_PROFILE && !e.usageIncomplete ? ergoRunEstimate(e.usage, usage) : null;
        out.push({
          type: 'result',
          subtype: r.subtype,
          is_error: r.isError,
          result: e.status === 'interrupted' ? 'Interrupted' : (str(e.error) || lastCompletedText || lastPartialText),
          ...base(),
          ...(usage && { usage }),
          ...(estimate != null && { estimated_run_cost_usd: estimate }),
          // A stop's synthetic verdict carries the finished requests' usage, not Codex's answer: an ask's reply
          // keeps its last message (ask-chat.js turnResult) while the chat still prices the turn.
          ...(e.usageOnly === true && { usageOnly: true }),
          // The inference billing route (Bedrock, or Fireworks for a Fireworks model), independent of the runner.
          backend: billingBackend(),
          ...(model && { model }),
        });
        return out;
      }
      if (typeof e.method === 'string' && e.params && typeof e.params === 'object') return onNotification(e.method, e.params);
      return [];
    },
    end() {
      return flush();
    },
  };
}

module.exports = { codexContext, CODEX_BACKEND, createCodexNormalizer, commandText, nameOf, inputOf, usageOf, ergoUsageKnown, RESULT_MAX };
