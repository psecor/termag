function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

interface ChatText {
  role: 'user' | 'assistant';
  text: string;
}

// Older stored views did not keep the provider's synthetic and summary markers.
// Those are user-role lines Claude Code wrote; only there is the prefix a marker,
// so an assistant reply that quotes the markup stays.
const INTERNAL_PREFIX = /^\s*(?:<(?:system-reminder|task-notification|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|space-memory-notice|termag-box-notice)\b|\[Request interrupted\b|This session is being continued from a previous conversation\b)/i;

function visibleText(entry: Record<string, unknown>): ChatText | null {
  const role = entry.type;
  if (role !== 'user' && role !== 'assistant') return null;
  if (entry.cliHidden || entry.isMeta || entry.isSynthetic || entry.isSidechain || entry.isCompactSummary || entry.isVisibleInTranscriptOnly || entry.parent_tool_use_id) return null;
  if (entry.origin && record(entry.origin).kind !== 'human') return null;
  const message = record(entry.message);
  if (message.role !== role || message.model === '<synthetic>') return null;
  const content = message.content;
  const parts = typeof content === 'string' ? [content] : Array.isArray(content)
    ? content.flatMap(rawPart => {
      const part = record(rawPart);
      return part.type === 'text' && typeof part.text === 'string' ? [part.text] : [];
    }) : [];
  const text = parts.filter(part => role !== 'user' || !INTERNAL_PREFIX.test(part)).join('\n');
  return text.trim() ? { role, text } : null;
}

/** The web history separates a running (or interrupted) turn from its transcript prefix. */
function appendReplay(messages: ChatText[], turn: Record<string, unknown>): boolean {
  const head = Array.isArray(turn.head) ? turn.head : [];
  const events = Array.isArray(turn.events) ? turn.events.map(frame => record(frame).event) : [];
  let prompt: string | null = null;
  const userIds = new Set<unknown>();
  for (const raw of [...head, ...events]) {
    const event = record(raw);
    if (event.type === 'turn-start') {
      const text = visibleText({ type: 'user', message: { role: 'user', content: event.text } });
      if (text && !event.compact) { messages.push(text); prompt = text.text; }
      continue;
    }
    const text = visibleText(event);
    if (!text) continue;
    if (text.role === 'user') {
      if (event.uuid && userIds.has(event.uuid)) continue;
      if (event.uuid) userIds.add(event.uuid);
      // The provider may replay the prompt that turn-start already carries.
      if (prompt === text.text && !event.midTurn && !event.queued) { prompt = null; continue; }
    }
    messages.push(text);
  }
  return head.length > 0;
}

/**
 * The uuid a page before this history starts from. A mid-turn entry's `uuid`
 * is the source uuid of the live message it showed, which is not a transcript
 * line's: only the box's `anchor` (its raw line uuid) can be paged from.
 */
function pagingUuid(entry: Record<string, unknown>): string | null {
  const uuid = typeof entry.anchor === 'string' ? entry.anchor : entry.uuid;
  return typeof uuid === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(uuid) ? uuid : null;
}

/** Export conversation text only. Tool I/O, provider metadata and queued prompts are excluded. */
export function chatTextPage(body: unknown, earlier: boolean) {
  const page = record(body);
  const entries = Array.isArray(page.entries) ? page.entries.map(record) : [];
  const messages = entries.map(visibleText).filter((entry): entry is ChatText => entry !== null);
  const replayWasCut = !earlier && appendReplay(messages, record(page.turn));
  const more = earlier ? page.done === false : page.more === true;
  // The oldest entry with one, dividers aside: where the page before this page starts.
  const oldest = entries.find(entry => entry.type !== 'context-cleared' && entry.type !== 'context-compacted' && pagingUuid(entry) != null);
  const before = oldest ? pagingUuid(oldest) : null;
  // A mid-turn entry an older box gave no raw anchor cannot be paged from: asking
  // before its display uuid returns nothing and a done page would read as complete.
  const pageable = !oldest || oldest.queued !== true || typeof oldest.anchor === 'string';
  const cursor = earlier && typeof page.cursor === 'string' ? page.cursor : null;
  const mayBeLimited = !earlier && !more && typeof page.entriesMax === 'number' && entries.length >= page.entriesMax;
  const next = more && typeof before === 'string' && pageable ? { before, ...(cursor ? { cursor } : {}) } : null;
  return { messages, stored: page.stored === true, next, incomplete: replayWasCut || page.historyIncomplete === true || mayBeLimited || (more && !next) };
}
