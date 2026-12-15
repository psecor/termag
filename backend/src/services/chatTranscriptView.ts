/**
 * What a stored chat transcript renders as: the
 * `chat-history` entries the simple UI's `fromHistory` reads, derived from
 * Claude Code's raw session JSONL on the orchestrator, with large parts cut
 * down. Pure: no Prisma, no crypto.
 *
 * The derivation follows the box runner's `historyEntries`
 * (agent/chat-runner.js) and adds one rule the box's reader doesn't have: a
 * slash command's output, which Claude Code writes as a `system` line with
 * subtype `local_command`, becomes a user-role entry with that content, the
 * shape `localCommand` (frontend/src/chat/sdkChat.ts) already renders as
 * "Ran /x: output".
 */

/** A tool call's input string longer than this keeps only its first TOOL_INPUT_KEEP bytes. */
export const TOOL_INPUT_MAX = 2048;
export const TOOL_INPUT_KEEP = 1024;
/** Tool result text longer than this keeps only its first RESULT_KEEP bytes: about the 20,000 characters the live chat shows. */
export const RESULT_MAX = 20 * 1024;
export const RESULT_KEEP = 16 * 1024;
/** Thinking longer than this keeps only its first THINKING_KEEP bytes. */
export const THINKING_MAX = 4096;
export const THINKING_KEEP = 2048;
/** Any other text block (the person's, Claude's reply, a slash command's output) is cut at this many bytes. */
export const BLOCK_MAX = 64 * 1024;
export const IMAGE_PLACEHOLDER = '[image]';

/** A goal as the transcript carries it (agent/chat-goals.js goalOf), which the browser folds into its goal chip. */
export interface ViewGoal { objective: string; status: string; reason?: string }

export interface ViewEntry {
  type: 'user' | 'assistant' | 'chat-goal';
  uuid?: string;
  timestamp?: string;
  isMeta?: true;
  cliHidden?: true;
  /** A prompt Claude took in while it worked (a `queued_command` attachment): never what started a turn. */
  queued?: true;
  /** The transcript line's own uuid, where `uuid` is the live source uuid the browser matches: what paging starts from. */
  anchor?: string;
  /** A user-role line Claude Code wrote itself (a background task's notification), never the person's bubble. */
  origin?: { kind: string };
  sourceToolUseID?: string;
  /**
   * A `chat-goal` entry's goal (null: cleared), which the browser folds into its goal chip (frontend sdkChat.ts).
   * The entry's `message` is empty, kept only so every entry has the same shape for `elideEntry`.
   */
  goal?: ViewGoal | null;
  message: { id?: string; role: unknown; model?: string; content: unknown };
}

/** The first `keep` bytes of `text` (never splitting a character), and a note of what was cut. */
export function cut(text: string, max: number, keep: number): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= max) return text;
  let head = Buffer.from(text, 'utf8').subarray(0, keep).toString('utf8');
  if (head.endsWith('\uFFFD')) head = head.slice(0, -1);
  return `${head}… [${bytes - Buffer.byteLength(head, 'utf8')} bytes elided]`;
}

function elideInput(value: unknown): unknown {
  if (typeof value === 'string') return cut(value, TOOL_INPUT_MAX, TOOL_INPUT_KEEP);
  if (Array.isArray(value)) return value.map(elideInput);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, elideInput(v)]));
  }
  return value;
}

function elideResultContent(content: unknown): unknown {
  if (typeof content === 'string') return cut(content, RESULT_MAX, RESULT_KEEP);
  if (!Array.isArray(content)) return content;
  return content.map(part => {
    if (!part || typeof part !== 'object') return part;
    const p = part as Record<string, unknown>;
    if (p.type === 'image') return { type: 'text', text: IMAGE_PLACEHOLDER };
    if (p.type === 'text' && typeof p.text === 'string') return { ...p, text: cut(p.text, RESULT_MAX, RESULT_KEEP) };
    return part;
  });
}

function elideBlock(block: unknown): unknown {
  if (!block || typeof block !== 'object') return block;
  const b = block as Record<string, unknown>;
  switch (b.type) {
    case 'image': return { type: 'text', text: IMAGE_PLACEHOLDER };
    case 'text': return typeof b.text === 'string' ? { ...b, text: cut(b.text, BLOCK_MAX, BLOCK_MAX) } : b;
    case 'tool_use': return { ...b, input: elideInput(b.input) };
    case 'tool_result': return { ...b, content: elideResultContent(b.content) };
    case 'thinking': {
      if (typeof b.thinking !== 'string') return b;
      const { signature: _signature, ...rest } = b;
      return { ...rest, thinking: cut(b.thinking, THINKING_MAX, THINKING_KEEP) };
    }
    case 'redacted_thinking': return { type: 'thinking', thinking: '' };
    default: return block;
  }
}

/** The note `cut` appends when it kept only a text's head. */
const ELIDED = /… \[\d+ bytes elided\]$/;

/** Whether a user or assistant text block was cut by `cut`, so a text export is missing its tail. */
export function entryTextElided(entry: ViewEntry): boolean {
  if (entry.type !== 'user' && entry.type !== 'assistant') return false;
  // The text export leaves out meta and hidden lines and non-human origins (services/cliChatText.ts).
  if (entry.isMeta || entry.cliHidden || entry.origin || entry.message.model === '<synthetic>') return false;
  const content = entry.message.content;
  if (typeof content === 'string') return ELIDED.test(content);
  if (!Array.isArray(content)) return false;
  return content.some(part => part && typeof part === 'object'
    && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'
    && ELIDED.test((part as { text: string }).text));
}

/** One entry with its large parts cut down. */
export function elideEntry(entry: ViewEntry): ViewEntry {
  const content = entry.message.content;
  if (typeof content === 'string') return { ...entry, message: { ...entry.message, content: cut(content, BLOCK_MAX, BLOCK_MAX) } };
  if (!Array.isArray(content)) return entry;
  return { ...entry, message: { ...entry.message, content: content.map(elideBlock) } };
}

/**
 * What stands in for a transcript line too long for the box to read
 * (agent/transcript-lines.js LINE_MAX_BYTES). `<synthetic>` marks it as
 * Claude Code's, not the model's.
 */
export function tooLargeEntry(bytes: number): ViewEntry {
  const mb = Math.round(bytes / (1024 * 1024));
  return {
    type: 'assistant',
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: `[A message of ${mb} MB was too large to keep]` }] },
  };
}

const GOAL_STATUSES = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);

/** A goal as a `chat-goal` entry carries it (agent/chat-goals.js goalOf); a malformed value reads as a clear. */
export function viewGoal(value: unknown): ViewGoal | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.objective !== 'string' || !v.objective.trim() || !GOAL_STATUSES.has(String(v.status))) return null;
  return { objective: v.objective, status: String(v.status), ...(typeof v.reason === 'string' && { reason: v.reason }) };
}

/** A `chat-goal` entry. The empty message keeps `elideEntry`'s shape; the browser folds `goal` into the chip. */
function goalEntry(goal: unknown): ViewEntry {
  return { type: 'chat-goal', goal: viewGoal(goal), message: { role: 'system', content: '' } };
}

/** Claude Code's own `/goal clear` line (agent/chat-goals.js goalFromEntry), which the stored view would otherwise lose. */
function goalClear(e: Record<string, unknown>): boolean {
  const run = e.commandRun as Record<string, unknown> | undefined;
  return e.subtype === 'local_command' && run?.command === 'goal' && typeof run.args === 'string'
    && /^(clear|stop|off)$/i.test(run.args.trim()) && typeof e.content === 'string'
    && (e.content === '<local-command-stdout>No goal set</local-command-stdout>'
      || e.content.startsWith('<local-command-stdout>Goal cleared: '));
}

function viewEntry(e: Record<string, unknown>, boxNotices: boolean): ViewEntry | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  // A goal: Codex's own `chat-goal` line (agent/chat-turn.js writes it to the runner transcript), or Claude's
  // `goal_status` attachment. A live chat gets the goal from the box's answer; a stored transcript has only these.
  if (e.type === 'chat-goal') return goalEntry(e.goal);
  if (e.type === 'attachment') {
    const a = e.attachment as Record<string, unknown> | undefined;
    // A message Claude took in while it worked: the transcript keeps no user line
    // for it, only this attachment (agent/chat-runner.js queuedCommandEntry).
    if (!e.isSidechain && a?.type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string' && a.prompt) {
      const anchor = str(e.uuid);
      const uuid = typeof a.source_uuid === 'string' ? a.source_uuid : anchor;
      return {
        type: 'user',
        uuid,
        ...(anchor !== undefined && { anchor }),
        timestamp: str(e.timestamp),
        ...(/^\s*<task-notification>/.test(a.prompt) && { origin: { kind: 'task-notification' } }),
        queued: true,
        message: { role: 'user', content: a.prompt },
      };
    }
    if (e.isSidechain || a?.type !== 'goal_status' || typeof a.met !== 'boolean' || typeof a.condition !== 'string') return null;
    if (a.met && a.sentinel) return goalEntry(null);
    return goalEntry({ objective: a.condition, status: a.failed ? 'blocked' : a.met ? 'complete' : 'active', ...(typeof a.reason === 'string' && { reason: a.reason }) });
  }
  if (e.type === 'system') {
    if (goalClear(e)) return goalEntry(null);
    if (e.subtype !== 'local_command' || typeof e.content !== 'string') return null;
    return { type: 'user', uuid: str(e.uuid), timestamp: str(e.timestamp), message: { role: 'user', content: e.content } };
  }
  if (e.type !== 'user' && e.type !== 'assistant') return null;
  const message = e.message as Record<string, unknown> | undefined;
  if (e.isSidechain || !message || typeof message !== 'object') return null;
  // Claude Code's meta lines stay out, except those a tool call added (a
  // skill's SKILL.md after its Skill call), which the browser folds into it.
  const toolMeta = e.isMeta === true && e.type === 'user' && typeof e.sourceToolUseID === 'string';
  if (e.isMeta && !toolMeta) return null;
  return {
    type: e.type,
    uuid: str(e.uuid),
    timestamp: str(e.timestamp),
    ...(toolMeta && { isMeta: true as const, sourceToolUseID: e.sourceToolUseID as string }),
    ...(e.isSynthetic || e.isCompactSummary || e.isVisibleInTranscriptOnly || e.parent_tool_use_id || e.origin && (e.origin as { kind?: string }).kind !== 'human' ? { cliHidden: true as const } : {}),
    message: {
      id: str(message.id),
      role: message.role,
      // `<synthetic>` marks a message Claude Code wrote itself (a refused command), not the model.
      ...(typeof message.model === 'string' && { model: message.model }),
      content: e.type === 'user' ? withoutSpaceMemoryNotice(boxNotices ? withoutBoxNotice(message.content) : message.content) : message.content,
    },
  };
}

// The runner's note of what happened to the box (agent/box-notice.js) leads a
// user message's text; the person never typed it, so the view leaves it out.
// A runner that inserts notices (chat-box-notice-v1) defuses sender text that
// opens with the tag, so a leading block is always one it inserted. From a
// runner that inserts none, nothing is stripped: a leading block there is the
// sender's own.
const BOX_NOTICE = /^<termag-box-notice>[\s\S]*?<\/termag-box-notice>\n*/;

// Space memory's notice of a change (agent/space-memory.js) comes next, ahead
// of the person's text; the runner strips it from everything it sends
// (stripNotice), so the stored view does too.
const SPACE_MEMORY_NOTICE = /^<space-memory-notice>[\s\S]*?<\/space-memory-notice>\n*/;

/** A user message's content without a leading block `re` matches: a string, or its first text block. */
function withoutLeading(content: unknown, re: RegExp): unknown {
  if (typeof content === 'string') return content.replace(re, '');
  if (!Array.isArray(content)) return content;
  const i = content.findIndex(p => p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && typeof (p as { text?: unknown }).text === 'string');
  if (i < 0) return content;
  const block = content[i] as { text: string };
  if (!re.test(block.text)) return content;
  const text = block.text.replace(re, '');
  if (!text && content.length > 1) return content.filter((_, j) => j !== i);
  return content.map((p, j) => (j === i ? { ...block, text } : p));
}

/** A user message's content without the box notice: a string, or its first text block. */
export function withoutBoxNotice(content: unknown): unknown {
  return withoutLeading(content, BOX_NOTICE);
}

/** A user message's content without space memory's notice, which follows any box notice. */
export function withoutSpaceMemoryNotice(content: unknown): unknown {
  return withoutLeading(content, SPACE_MEMORY_NOTICE);
}

/** The elided entries whole JSONL lines render as. Lines that don't parse are skipped. */
/** `boxNotices`: the lines come from a runner with chat-box-notice-v1, whose leading notices are its own. */
export function transcriptEntries(jsonl: string, { boxNotices = true }: { boxNotices?: boolean } = {}): ViewEntry[] {
  const out: ViewEntry[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let e: unknown;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const entry = viewEntry(e as Record<string, unknown>, boxNotices);
    if (entry) out.push(elideEntry(entry));
  }
  return out;
}
