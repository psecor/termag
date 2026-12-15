/**
 * The version of a chat-history reply, so a reload that would answer the same
 * body can be answered `304` before the box builds it (routes/chat.ts
 * `chatHistoryFor`). Two halves, joined by a dot:
 *
 *   `<orchestrator>.<agent>`
 *
 * The orchestrator's half is a digest of the parts of the reply it owns: the
 * trust, the composer's capabilities, the held messages, the model the box
 * reports. The box's half is a digest of what `history()` answers from without
 * reading the transcript (agent/chat-runner.js `historyVersion`): the session
 * file's inode, size and mtime, the chat's state files, and the turn that is
 * live or lost (`chat-history-version-v1`).
 *
 * The reply goes `304` only when both halves match the client's ETag, so the
 * token has to cover everything the body depends on: a part left out is a view
 * that goes stale. The box's half is opaque here; the request only quotes it
 * back to the box when the orchestrator's half still matches.
 */

import { createHash } from 'crypto';

/** The box computes the token half a chat-history request may quote (agent/chat-runner.js). */
export const CHAT_HISTORY_VERSION_CAPABILITY = 'chat-history-version-v1';

/** base64url of a SHA-256 digest: no quotes, commas or dots, so it is safe in an ETag list. */
function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

/**
 * The orchestrator's half of the version: a digest of the reply's parts it
 * owns. Same parts, same token; any part changed, a new one.
 */
export function chatHistoryOwnVersion(parts: unknown): string {
  return digest(JSON.stringify(parts));
}

/** The ETag a reply carries: both halves, quoted, as `If-None-Match` sends it back. */
export function chatHistoryEtag(own: string, agent: string): string {
  return `"${own}.${agent}"`;
}

// The orchestrator's half is always a 32-byte digest (43 base64url characters);
// the box's half is opaque, so it is matched loosely. A tag that parses but
// whose first half is not the digest this reply computed is never a 304.
const ETAG_RE = /^"?([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{1,86})"?$/;

/**
 * The halves of the one ETag in `If-None-Match` that is ours: a browser may send
 * a list, and may weaken the tag (`W/`). Null for anything else, including the
 * weak hash Express computes for a reply this route did not version.
 */
export function parseChatHistoryEtag(header: string | undefined | null): { own: string; agent: string } | null {
  if (!header) return null;
  for (const entry of header.split(',')) {
    const tag = entry.trim().replace(/^W\//i, '');
    const match = ETAG_RE.exec(tag);
    if (match) return { own: match[1], agent: match[2] };
  }
  return null;
}

/**
 * The box's half to ask about, when the client's ETag still has the reply's
 * orchestrator half. Undefined otherwise: the reply is not the one the client
 * holds, so the box has nothing to compare and sends it whole.
 */
export function chatHistorySince(header: string | undefined | null, own: string): string | undefined {
  const quoted = parseChatHistoryEtag(header);
  return quoted && quoted.own === own ? quoted.agent : undefined;
}
