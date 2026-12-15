'use strict';
// pi's session files, for a chat on the pi engine (chat-runner.js): where
// one lives, moving it when the checkout moves, and its conversation as the
// entries chat-history returns for a Claude transcript.
//
// pi keeps a session at ~/.pi/agent/sessions/--<cwd>--/<timestamp>_<id>.jsonl
// (pi's docs/session-format.md, version 3), where <cwd> drops the leading
// separator and turns `/`, `\` and `:` into `-`. The runner leaves pi's
// default directory alone, so usage-scanner.js still counts these turns.
// `--session-id <id>` looks the id up only under the cwd's own directory and
// creates a new, empty session when it is not there: a checkout that moved (a
// rename) needs its file moved first, as rehomeTranscript does for Claude.

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { claudeBlocks, claudeUsage, contentText } = require('./pi-events');

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;
const sessionsRoot = home => path.join(home, '.pi/agent/sessions');

// The provider a managed pi turn runs (chat-runner.js piTurnArgs passes
// `--provider termag-selfhost`, pi-selfhost-provider.ts registers it).
// The value restored sessions record as each assistant turn's provider must be
// this one, not the interactive pane's `pi`: pi keys a session's usage
// by `message.provider/message.model`, so a restored chat attributed to another
// provider is not the session this provider serves.
const PI_PROVIDER = 'termag-selfhost';
/** A stored model string as this provider's model id (a stored `selfhost/x` names the pane's provider, not ours). */
function piProviderModel(model) {
  return model.replace(/^selfhost\//, '');
}

/** pi's directory name for a cwd. */
function piSessionSlug(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/** The session file of `sessionId`, in any cwd's directory; null when there is none. */
function findPiSession(home, sessionId, { readdir = fs.readdirSync } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
  const root = sessionsRoot(home);
  let dirs = [];
  try { dirs = readdir(root); } catch { return null; }
  const suffix = `_${sessionId}.jsonl`;
  for (const d of dirs) {
    let names = [];
    try { names = readdir(path.join(root, d)); } catch { continue; }
    const hit = names.find(n => n.endsWith(suffix));
    if (hit) return path.join(root, d, hit);
  }
  return null;
}

/** Move a session's file under `newCwd`'s directory so `--session-id` finds it there. A no-op when it is already there or there is none. */
function rehomePiSession(home, sessionId, newCwd, fsImpl = fs) {
  const file = findPiSession(home, sessionId, { readdir: fsImpl.readdirSync });
  if (!file) return;
  const dir = path.join(sessionsRoot(home), piSessionSlug(newCwd));
  if (path.dirname(file) === dir) return;
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.renameSync(file, path.join(dir, path.basename(file)));
  } catch { /* leave it; pi starts a new session, the turn still runs */ }
}

/** One session-file line as an object, or null. */
function entryOf(line) {
  if (!line || !line.trim()) return null;
  try {
    const e = JSON.parse(line);
    return e && typeof e === 'object' ? e : null;
  } catch { return null; }
}

/**
 * The conversation in a pi session file as chat-history's entries, the
 * shape historyEntries gives a Claude transcript ({type, uuid, timestamp,
 * message}), so the browser's one reducer reads both: a user prompt is a
 * user message of text, an assistant message keeps its text, tool calls
 * (tool_use) and thinking, and a tool result is a user message of one
 * tool_result. pi's system prompt and its model and thinking changes are
 * not conversation.
 */
function piHistoryEntries(jsonl, max = 600, { report = null } = {}) {
  const out = [];
  for (const line of String(jsonl || '').split('\n')) {
    const e = entryOf(line);
    if (!e || e.type !== 'message' || !e.message) continue;
    const m = e.message;
    const base = { uuid: typeof e.id === 'string' ? e.id : undefined, timestamp: typeof e.timestamp === 'string' ? e.timestamp : undefined };
    if (m.role === 'user') {
      const text = contentText(m.content);
      out.push({ type: 'user', ...base, message: { role: 'user', content: [{ type: 'text', text }] } });
    } else if (m.role === 'assistant') {
      const content = claudeBlocks(m.content);
      if (!content.length) continue;
      const usage = claudeUsage(m.usage);
      out.push({
        type: 'assistant', ...base,
        message: {
          id: base.uuid, role: 'assistant', ...(typeof m.model === 'string' && { model: m.model }), content,
          ...(usage && { usage: { input_tokens: usage.input_tokens, cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens } }),
        },
      });
    } else if (m.role === 'toolResult' && typeof m.toolCallId === 'string') {
      out.push({
        type: 'user', ...base,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: contentText(m.content), is_error: m.isError === true }] },
      });
    }
  }
  // report.cut: the cap left older entries out (as Claude's historyEntries says it), so history shows no earlier
  // session's entries above a cut one.
  if (report && out.length > max) report.cut = true;
  return out.slice(-max);
}

/** The id of the first user prompt in a slice of a session file (a turn's record keys on it, as on Claude's prompt uuid). */
function piUserEntryId(lines) {
  for (const raw of typeof lines === 'string' || lines == null ? String(lines || '').split('\n') : lines) {
    const e = entryOf(String(raw));
    if (e && e.type === 'message' && e.message && e.message.role === 'user' && typeof e.id === 'string') return e.id;
  }
  return null;
}

/** Claude's content (text, tool_use, thinking) as pi's blocks, remembering each tool call's name for its result. */
function piBlocks(content, toolNames) {
  const out = [];
  for (const part of Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }]) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') out.push({ type: 'text', text: part.text });
    else if (part.type === 'tool_use' && typeof part.id === 'string') {
      const name = typeof part.name === 'string' ? part.name : 'tool';
      toolNames.set(part.id, name);
      out.push({ type: 'toolCall', id: part.id, name, arguments: part.input && typeof part.input === 'object' ? part.input : {} });
    } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
      out.push({ type: 'thinking', thinking: part.thinking, thinkingSignature: 'reasoning' });
    }
  }
  return out;
}

/** A tool result's or a prompt's content as text (pi has no image blocks in a chat). */
function textOfContent(content) {
  return typeof content === 'string' ? content : contentText(content);
}

/** Claude's usage field names as pi's; null when there is none. */
function piUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = v => (Number.isFinite(v) ? v : 0);
  return { input: n(usage.input_tokens), output: n(usage.output_tokens), cacheRead: n(usage.cache_read_input_tokens), cacheWrite: n(usage.cache_creation_input_tokens) };
}

/**
 * A pi chat's stored transcript, Claude-shaped (chat-turn.js
 * createTranscriptTee, what the orchestrator backs up), as pi's own session
 * file (version 3), so a chat restored on a new box resumes in pi with its
 * conversation (chat-runner.js restoreSession). Claude's
 * lines are the person's prompt, each assistant message and each tool result;
 * pi's own system prompt, model and thinking-level entries are not in the
 * stored copy and are not needed, since pi builds them again at the turn's
 * start. Every entry gets a fresh id and a parent chain, so the last message
 * is the leaf pi goes on from.
 */
function piSessionFromClaude(jsonl, { sessionId, cwd, now = () => new Date(), id = () => randomUUID().replace(/-/g, '').slice(0, 8) } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) throw new Error('bad session id');
  if (typeof cwd !== 'string' || !cwd) throw new Error('bad cwd');
  const entries = [{ type: 'session', version: 3, id: sessionId, timestamp: now().toISOString(), cwd }];
  let parentId = null;
  const toolNames = new Map();
  const push = (entry) => { entries.push(entry); parentId = entry.id; };
  const timeOf = (line) => {
    const ms = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
    const at = Number.isFinite(ms) ? new Date(ms) : now();
    return { iso: at.toISOString(), ms: at.getTime() };
  };
  for (const raw of String(jsonl || '').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (!e || typeof e !== 'object' || !e.message || typeof e.message !== 'object') continue;
    if (e.type === 'assistant') {
      const content = piBlocks(e.message.content, toolNames);
      if (!content.length) continue;
      const t = timeOf(e);
      const usage = piUsage(e.message.usage);
      const model = typeof e.message.model === 'string' && e.message.model ? e.message.model : null;
      push({
        type: 'message', id: id(), parentId, timestamp: t.iso,
        message: {
          role: 'assistant', content, ...(model && { provider: PI_PROVIDER, model: piProviderModel(model) }), ...(usage && { usage }),
          // A turn that called a tool stops to wait for its result (pi's own sessions say `toolUse`); any other says `stop`.
          stopReason: content.some(b => b.type === 'toolCall') ? 'toolUse' : 'stop', timestamp: t.ms,
        },
      });
    } else if (e.type === 'user') {
      const parts = Array.isArray(e.message.content) ? e.message.content : null;
      const results = parts ? parts.filter(p => p && p.type === 'tool_result' && typeof p.tool_use_id === 'string' && p.tool_use_id) : [];
      if (results.length) {
        for (const part of results) {
          const t = timeOf(e);
          push({
            type: 'message', id: id(), parentId, timestamp: t.iso,
            message: {
              role: 'toolResult', toolCallId: part.tool_use_id,
              ...(toolNames.has(part.tool_use_id) && { toolName: toolNames.get(part.tool_use_id) }),
              content: [{ type: 'text', text: textOfContent(part.content) }], isError: part.is_error === true, timestamp: t.ms,
            },
          });
        }
        continue;
      }
      const text = textOfContent(e.message.content);
      if (!text) continue;
      const t = timeOf(e);
      push({ type: 'message', id: id(), parentId, timestamp: t.iso, message: { role: 'user', content: [{ type: 'text', text }], timestamp: t.ms } });
    }
  }
  return `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`;
}

module.exports = { findPiSession, piHistoryEntries, piSessionFromClaude, piSessionSlug, piUserEntryId, rehomePiSession };
