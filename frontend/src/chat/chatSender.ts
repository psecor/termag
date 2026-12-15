// Who sent a message in a multiplayer chat: the box's
// runner opens each turn's prompt with a `<termag-from id="…" name="…" role="…"/>` line, and, when the chat's
// people changed, a `<termag-people …>` line. They are the agent's, not the person's words, so the transcript
// takes them off the text and keeps the sender beside it. Text a person typed can't open with either: the
// orchestrator defuses it, so only a line the runner wrote is read here.

export interface ChatSender {
  id: string;
  name: string;
  role: 'owner' | 'member' | 'share';
}

const FROM_LINE = /^<termag-from\b([^>\n]*?)\/>[ \t]*(?:\r?\n|$)/;
// A complete record only, self-closed or closed, so a message that merely mentions the tag is left as it is.
const PEOPLE_LINE = /^(?:<termag-people\b[^>\n]*\/>|<termag-people\b[^>\n]*>[^\n]*?<\/termag-people>)[ \t]*(?:\r?\n|$)/;
const ATTR = /([a-zA-Z]+)="([^"]*)"/g;

function unescape(v: string): string {
  return v.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function senderFrom(attrs: string): ChatSender | null {
  const a: Record<string, string> = {};
  for (const m of attrs.matchAll(ATTR)) a[m[1]] = unescape(m[2]);
  const role = a.role === 'owner' || a.role === 'member' || a.role === 'share' ? a.role : null;
  return a.id && a.name && role ? { id: a.id, name: a.name, role } : null;
}

/** A sender the orchestrator or box gave as a field (the history's `waiting[].from`), or null for anything else. */
export function senderField(v: unknown): ChatSender | null {
  const f = v as { id?: unknown; name?: unknown; role?: unknown } | null;
  if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id || typeof f.name !== 'string' || !f.name) return null;
  return f.role === 'owner' || f.role === 'member' || f.role === 'share' ? { id: f.id, name: f.name, role: f.role } : null;
}

/**
 * The message as the person wrote it, and who the runner's line says sent it (null without one). Only a whole,
 * well-formed sender line counts, and a people line only right after it, as the runner writes them; anything else
 * is the person's own text and is left exactly as it is.
 */
export function splitSender(text: string): { text: string; from: ChatSender | null; asides?: number } {
  const f = text.startsWith('<termag-from') ? FROM_LINE.exec(text) : null;
  const from = f ? senderFrom(f[1]) : null;
  if (!f || !from) return { ...splitAsides(text), from: null };
  let rest = text.slice(f[0].length);
  const p = PEOPLE_LINE.exec(rest);
  if (p) rest = rest.slice(p[0].length);
  return { ...splitAsides(rest), from };
}

// The people-only messages the orchestrator put ahead of a person's words for the agent (
// "People-only messages"; backend services/chatPeopleMessages.ts asideBlock). A typed one is defused, so only a block
// the orchestrator wrote opens the message this way; the people-only messages themselves are drawn from their list.
const ASIDE_BLOCK = /^<termag-aside n="(\d+)">\n[\s\S]*?\n<\/termag-aside>\n/;

/** The message without the people-only block, and how many messages the block held (absent with none). */
export function splitAsides(text: string): { text: string; asides?: number } {
  const a = text.startsWith('<termag-aside') ? ASIDE_BLOCK.exec(text) : null;
  const n = a ? Number(a[1]) || 0 : 0;
  return a ? { text: text.slice(a[0].length), ...(n > 0 ? { asides: n } : {}) } : { text };
}
