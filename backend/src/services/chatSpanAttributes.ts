/**
 * The attributes a chat-history span carries (the `termag.box.rpc`
 * `chat-history` span and the `GET /api/projects/:id/chat` server span): how
 * big the transcript was and which engine answered. Never its content
 * (docs/agents/observability.md, "Chat loads"), so counts and ids only.
 */

/** The engines a chat runs on (providers/registry.ts ChatEngine); any other string is not recorded. */
const CHAT_ENGINES = new Set(['claude', 'pi', 'cursor', 'devin', 'codex']);

/** What a history reply says, as far as the spans record it. */
export interface ChatHistorySpanSource {
  entries?: unknown;
  more?: unknown;
  /** The session JSONL bytes the box read for the tail; an older agent reports no bytes, and none is recorded. */
  bytesRead?: unknown;
  stored?: unknown;
  engine?: unknown;
  /** Whether the box answered only what was appended since the browser's cursor; false is a whole read. */
  delta?: unknown;
  /** The box answered a version match (`chat-history-version-v1`): it read nothing and sent no transcript. */
  notModified?: unknown;
  /** The reply's size in bytes, where the caller has it without another pass. */
  replyBytes?: number;
}

/** The chat-history span's attributes for a reply: `termag.chat.*`, for what the reply says. */
export function chatHistorySpanAttributes(src: ChatHistorySpanSource): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (Array.isArray(src.entries)) out['termag.chat.entries'] = src.entries.length;
  const read = countOf(src.bytesRead);
  if (read != null) out['termag.chat.bytes_read'] = read;
  const reply = countOf(src.replyBytes);
  if (reply != null) out['termag.chat.reply_bytes'] = reply;
  if (typeof src.more === 'boolean') out['termag.chat.more'] = src.more;
  // false is a whole read: the open, or a cursor the box no longer matched. On every reply that read the
  // transcript, so the fallback rate is `termag.chat.delta=false` over those. A version
  // match reads nothing and is neither a delta nor a whole read, so it records none rather than counting as a fallback.
  if (src.notModified !== true && typeof src.delta === 'boolean') out['termag.chat.delta'] = src.delta;
  if (typeof src.stored === 'boolean') out['termag.chat.stored'] = src.stored;
  // Not `termag.agent`: that is the agent telemetry's agent id (`pi` for pi), and the chat engine
  // (`pi`) is a different value for the same run, so a group-by would miss or double-count one side.
  if (typeof src.engine === 'string' && CHAT_ENGINES.has(src.engine)) out['termag.chat.engine'] = src.engine;
  return out;
}

/** A non-negative byte count, rounded: span attributes are exported unchanged, so keep it a plain number. */
function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}
