// A `termag send` message in a chat: the user
// message is one `<termag-message>` element, and the chat draws it as a
// "Message from" bubble once the orchestrator confirms the id was sent into
// this session. Pure, no React.
//
// The parser is a copy of the backend's (backend/src/services/sessionMessages.ts
// parseMessageElement, unescapeBody), which writes the element; keep the two in
// step. Its tests pin the round trip there and the reading here.

export interface ParsedSessionMessage {
  id: string;
  from: string;
  /** Where a reply goes (`ws:<id>`); null when there is no address. */
  sender: string | null;
  reply: 'expected' | 'none';
  re: string | null;
  conversation: string | null;
  /** The message's own text, unescaped. */
  body: string;
  /** The exact command that answers it; null when no reply is expected. */
  replyWith: string | null;
}

const RESERVED = String.raw`\s*\/?\s*(?:termag-message|body|reply-with)(?![A-Za-z0-9_])`;
const ESCAPED_LT_BEFORE = new RegExp(`&lt;(?=${RESERVED})`, 'gi');
const ESCAPED_ENTITY_LT_BEFORE = new RegExp(`&amp;((?:amp;)*)(lt);(?=${RESERVED})`, 'gi');
const ELEMENT = /^<termag-message((?:\s+[a-z]+="[^"]*")*)\s*>\n<body>\n([\s\S]*?)\n<\/body>\n(?:<reply-with>([^\n]*)<\/reply-with>\n)?<\/termag-message>$/;
const ATTR = /([a-z]+)="([^"]*)"/g;
const ID = /^[a-z0-9]{8,40}$/;

/** The body as it was sent: what the backend's escapeBody did, undone. */
export function unescapeBody(body: string): string {
  return body.replace(ESCAPED_LT_BEFORE, '<').replace(ESCAPED_ENTITY_LT_BEFORE, '&$1$2;');
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** The element a user message is, or null when it is anything else. */
export function parseSessionMessage(text: string | null | undefined): ParsedSessionMessage | null {
  if (!text || !text.trimStart().startsWith('<termag-message ')) return null;
  const m = ELEMENT.exec(text.trim());
  if (!m) return null;
  const attrs = new Map<string, string>();
  for (const a of m[1].matchAll(ATTR)) {
    if (attrs.has(a[1])) return null;
    attrs.set(a[1], unescapeAttr(a[2]));
  }
  const id = attrs.get('id');
  const from = attrs.get('from');
  const reply = attrs.get('reply');
  if (!id || !ID.test(id) || from === undefined || (reply !== 'expected' && reply !== 'none')) return null;
  if ((reply === 'expected') !== (m[3] !== undefined)) return null;
  return {
    id, from, reply,
    sender: attrs.get('sender') ?? null,
    re: attrs.get('re') ?? null,
    conversation: attrs.get('conversation') ?? null,
    body: unescapeBody(m[2]),
    replyWith: m[3] ?? null,
  };
}

/** The orchestrator's record of a message sent into this chat (GET …/chat/session-messages). */
export interface SessionMessageRecord {
  id: string;
  label: string;
  reply: 'expected' | 'none';
  re: string | null;
  hop: number;
  /** SHA-256 (hex) of the prompt it went in as: a user message whose text doesn't hash to it isn't this message. */
  textSha256: string | null;
  /** The session it came from, for the person who sent it; null for anyone else, or none. */
  sender: { projectId: string; workstream: string; name: string; title: string | null } | null;
}

/** A record as the server sent it, or null when it isn't one. */
export function parseSessionMessageRecord(v: unknown): SessionMessageRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.label !== 'string' || (r.reply !== 'expected' && r.reply !== 'none')) return null;
  const s = r.sender as Record<string, unknown> | null | undefined;
  const sender = s && typeof s === 'object' && typeof s.projectId === 'string' && typeof s.workstream === 'string' && typeof s.name === 'string'
    ? { projectId: s.projectId, workstream: s.workstream, name: s.name, title: typeof s.title === 'string' ? s.title : null }
    : null;
  return {
    id: r.id, label: r.label, reply: r.reply, re: typeof r.re === 'string' ? r.re : null, hop: typeof r.hop === 'number' ? r.hop : 1,
    textSha256: typeof r.textSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.textSha256) ? r.textSha256 : null, sender,
  };
}

/** SHA-256 of a string's UTF-8, as lowercase hex (the backend's createHash('sha256').digest('hex')). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Whether a user message is the message the record is of: the same id is not enough, since a copy
 * of the element can reuse a real id with other text. Its text, trimmed, must hash to what the
 * orchestrator recorded it went in as; a record without a hash matches nothing.
 */
export async function isRecordedText(text: string, record: SessionMessageRecord): Promise<boolean> {
  if (!record.textSha256) return false;
  return (await sha256Hex(text.trim())) === record.textSha256;
}

/** The most ids one lookup asks for (backend chatSessionMessages.ts MAX_LOOKUP_IDS). */
export const LOOKUP_MAX = 100;

type Fetch = (projectId: string, workstream: string, ids: readonly string[]) => Promise<{ messages: unknown[] }>;

/**
 * One lookup per chat for every id that asks in the same tick, each id asked
 * once: what a long transcript's messages need is one request, not one each.
 * A failed lookup (the flag off, a network error) confirms nothing, so the
 * message stays plain text.
 */
export function createSessionMessageLookup(fetch: Fetch, delayMs = 30) {
  const known = new Map<string, Promise<SessionMessageRecord | null>>();
  const waiting = new Map<string, Map<string, (r: SessionMessageRecord | null) => void>>();
  const key = (projectId: string, workstream: string) => `${projectId}\0${workstream}`;

  function flush(projectId: string, workstream: string): void {
    const k = key(projectId, workstream);
    const batch = waiting.get(k);
    waiting.delete(k);
    if (!batch?.size) return;
    const ids = [...batch.keys()];
    // The route takes at most LOOKUP_MAX ids a request (backend MAX_LOOKUP_IDS).
    for (let i = 0; i < ids.length; i += LOOKUP_MAX) {
      const chunk = ids.slice(i, i + LOOKUP_MAX);
      fetch(projectId, workstream, chunk).then(({ messages }) => {
        const found = new Map<string, SessionMessageRecord>();
        for (const m of messages ?? []) {
          const r = parseSessionMessageRecord(m);
          if (r) found.set(r.id, r);
        }
        for (const id of chunk) batch.get(id)!(found.get(id) ?? null);
      }, () => { for (const id of chunk) batch.get(id)!(null); });
    }
  }

  return function lookup(projectId: string, workstream: string, id: string): Promise<SessionMessageRecord | null> {
    const k = `${key(projectId, workstream)}\0${id}`;
    const hit = known.get(k);
    if (hit) return hit;
    const p = new Promise<SessionMessageRecord | null>(resolve => {
      const bk = key(projectId, workstream);
      let batch = waiting.get(bk);
      if (!batch) {
        batch = new Map();
        waiting.set(bk, batch);
        setTimeout(() => flush(projectId, workstream), delayMs);
      }
      batch.set(id, resolve);
    });
    known.set(k, p);
    return p;
  };
}
