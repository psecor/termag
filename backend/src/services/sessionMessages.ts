/**
 * `termag send`: the rules that need no database. A
 * message goes into one of the sender's own chat sessions as their own prompt,
 * framed as one `<termag-message>` element, so the agent and the chat can tell
 * it from typed text. Everything here is pure: the addresses a sender names, the
 * POST body, the element and its escaping, the label, and what the chat's send
 * answered.
 */
import { randomBytes } from 'crypto';
import { isMessageId, parseAskRef, parseAskSender, type AskRef, type AskSender } from './agentMessages';

/** POST /send's JSON limit: the text at its longest, as UTF-8 and JSON-escaped, with room to spare. */
export const SEND_BODY_LIMIT = '1mb';
/** The longest message text, in characters; the element around it must still fit one chat message. */
export const MAX_SEND_TEXT = 90_000;
/** The longest label (`--from`, or a session's title cut to fit). */
export const MAX_LABEL_CHARS = 80;

/** What a sender names: a session by box/project[@workstream], by workstream id, an ask thread's chat, or its own. */
export type SendAddress =
  | { kind: 'ref'; ref: AskRef }
  | { kind: 'ws'; workstreamId: string }
  | { kind: 'ask'; threadId: string }
  | { kind: 'self' };

/** cuid() ids, as Prisma makes them for workstreams and ask threads. */
const CUID = /^[a-z0-9]{8,40}$/;

/** `self`, `ws:<id>`, `ask:<thread>` or `<box>/<project>[@<workstream>]` (no `:<repo>`: a session is a workstream's). */
export function parseSendAddress(raw: unknown): SendAddress | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t === 'self') return { kind: 'self' };
  const prefixed = /^(ws|ask):(.*)$/.exec(t);
  if (prefixed) {
    if (!CUID.test(prefixed[2])) return null;
    return prefixed[1] === 'ws' ? { kind: 'ws', workstreamId: prefixed[2] } : { kind: 'ask', threadId: prefixed[2] };
  }
  const ref = parseAskRef(t);
  if (!ref || ref.repo) return null;
  return { kind: 'ref', ref };
}

/** A workstream's stable address, the form replies use. */
export const wsAddress = (workstreamId: string): string => `ws:${workstreamId}`;

/** A session's name as the sidebar's tooltip and `termag ask` write it. */
export function sessionName(box: string | null, project: string, workstream: string): string {
  return `${box ?? '?'}/${project}@${workstream}`;
}

export interface SendRequest {
  /** The CLI's id for the message (8-40 of [a-z0-9]), so a retry names the same one; null to have one made. */
  id: string | null;
  target: SendAddress;
  text: string;
  /** False for `--no-reply`. */
  replyExpected: boolean;
  /** `--re`: the message this one answers. */
  re: string | null;
  /** `--from`, cleaned (cleanLabel). */
  from: string | null;
  /** `--reply-to`: where a reply goes instead of the sending session. */
  replyTo: SendAddress | null;
  /** False for `--no-wake`: a parked box is refused, not started. */
  wake: boolean;
  /** The session the CLI runs in, as it saw it (parseAskSender); checked before it is believed. */
  sender: AskSender | null;
}

/**
 * A label on one line: control and format characters gone, whitespace runs
 * one space, at most MAX_LABEL_CHARS (a longer one is cut with an ellipsis).
 * Null when nothing is left.
 */
export function cleanLabel(raw: string): string | null {
  const one = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!one) return null;
  const chars = [...one];
  return chars.length <= MAX_LABEL_CHARS ? one : `${chars.slice(0, MAX_LABEL_CHARS - 1).join('').trimEnd()}…`;
}

/** POST /send's body, checked: the request, or why it can't be one. */
export function parseSendBody(raw: unknown): SendRequest | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'expected a JSON object' };
  const b = raw as Record<string, unknown>;
  const target = parseSendAddress(b.target);
  if (!target) return { error: 'target must be <box>/<project>[@<workstream>], ws:<id>, ask:<thread> or self' };
  if (typeof b.text !== 'string' || !b.text.trim()) return { error: 'text must be a non-empty string' };
  if (b.text.length > MAX_SEND_TEXT) return { error: `text is over ${MAX_SEND_TEXT} characters` };
  if (b.id !== undefined && b.id !== null && !isMessageId(b.id)) return { error: 'id must be 8-40 of [a-z0-9]' };
  if (b.re !== undefined && b.re !== null && !isMessageId(b.re)) return { error: 're must be a message id' };
  if (b.reply !== undefined && typeof b.reply !== 'boolean') return { error: 'reply must be a boolean' };
  if (b.wake !== undefined && typeof b.wake !== 'boolean') return { error: 'wake must be a boolean' };
  let from: string | null = null;
  if (b.from !== undefined && b.from !== null) {
    if (typeof b.from !== 'string') return { error: 'from must be a string' };
    if ([...b.from.trim()].length > MAX_LABEL_CHARS) return { error: `from is over ${MAX_LABEL_CHARS} characters` };
    from = cleanLabel(b.from);
    if (!from) return { error: 'from must not be empty' };
  }
  let replyTo: SendAddress | null = null;
  if (b.replyTo !== undefined && b.replyTo !== null) {
    replyTo = parseSendAddress(b.replyTo);
    if (!replyTo) return { error: 'replyTo must be <box>/<project>[@<workstream>], ws:<id>, ask:<thread> or self' };
  }
  return {
    id: (b.id as string | null | undefined) ?? null,
    target,
    text: b.text,
    replyExpected: b.reply !== false,
    re: (b.re as string | null | undefined) ?? null,
    from,
    replyTo,
    wake: b.wake !== false,
    sender: parseAskSender(b.sender),
  };
}

/** A message id the CLI didn't pick: 24 of [a-z0-9]. */
export function newMessageId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(24)].map(b => alphabet[b % alphabet.length]).join('');
}

// ---- The element ----------------------------------------------------------

/**
 * The tag names a body must not open or close: `<` before one, opening or
 * closing, in any case and with spaces or a `/` between, is escaped. A name
 * followed by a letter or digit (`<bodyguard>`) is someone else's tag.
 */
const RESERVED = String.raw`\s*\/?\s*(?:termag-message|body|reply-with)(?![A-Za-z0-9_])`;
const LT_BEFORE = new RegExp(`<(?=${RESERVED})`, 'gi');
const ENTITY_LT_BEFORE = new RegExp(`&((?:amp;)*)(lt);(?=${RESERVED})`, 'gi');
const ESCAPED_LT_BEFORE = new RegExp(`&lt;(?=${RESERVED})`, 'gi');
const ESCAPED_ENTITY_LT_BEFORE = new RegExp(`&amp;((?:amp;)*)(lt);(?=${RESERVED})`, 'gi');

/**
 * A body that can't close the element early or fake one: every `<` before a
 * reserved name becomes `&lt;`, and an `&lt;` (or `&amp;lt;`, …) already there
 * before one gains an `amp;`, so unescapeBody gives back exactly what was
 * sent. Nothing else changes: code and markup arrive as written.
 */
export function escapeBody(body: string): string {
  return body.replace(ENTITY_LT_BEFORE, '&amp;$1$2;').replace(LT_BEFORE, '&lt;');
}

/** escapeBody undone. */
export function unescapeBody(body: string): string {
  return body.replace(ESCAPED_LT_BEFORE, '<').replace(ESCAPED_ENTITY_LT_BEFORE, '&$1$2;');
}

/** An attribute value: `&`, `"`, `<` and `>` as entities, on one line. */
export function escapeAttr(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export interface MessageElement {
  id: string;
  /** Who it is from: the label. */
  from: string;
  /** Where a reply goes (`ws:<id>`); null for none, and then reply="none". */
  sender: string | null;
  replyExpected: boolean;
  /** `--re`, and the first message of the conversation; both null for a first message. */
  re: string | null;
  conversation: string | null;
  body: string;
}

/** Whether a reply is asked for: only when one is expected and there's somewhere to send it. */
export function replyState(m: Pick<MessageElement, 'replyExpected' | 'sender'>): 'expected' | 'none' {
  return m.replyExpected && m.sender ? 'expected' : 'none';
}

/** The exact command that answers a message. */
export function replyCommand(sender: string, id: string): string {
  return `termag send ${sender} --re ${id} "<your reply>"`;
}

/**
 * The prompt a message goes in as: one `<termag-message>` element.
 * Trailing
 * whitespace of the body is dropped; the rest is kept as sent, escaped.
 */
export function messageElement(m: MessageElement): string {
  const reply = replyState(m);
  const attrs: Array<[string, string]> = [['id', m.id], ['from', m.from]];
  if (m.sender) attrs.push(['sender', m.sender]);
  attrs.push(['reply', reply]);
  if (m.re) {
    attrs.push(['re', m.re]);
    if (m.conversation) attrs.push(['conversation', m.conversation]);
  }
  const lines = [
    `<termag-message ${attrs.map(([k, v]) => `${k}="${escapeAttr(v)}"`).join(' ')}>`,
    '<body>',
    escapeBody(m.body.replace(/\s+$/, '')),
    '</body>',
  ];
  if (reply === 'expected') lines.push(`<reply-with>${replyCommand(m.sender!, m.id)}</reply-with>`);
  lines.push('</termag-message>');
  return lines.join('\n');
}

/** A `<termag-message>` element as the chat reads it back: its attributes, its body unescaped, its reply command. */
export interface ParsedMessage {
  id: string;
  from: string;
  sender: string | null;
  reply: 'expected' | 'none';
  re: string | null;
  conversation: string | null;
  body: string;
  replyWith: string | null;
}

const ELEMENT = /^<termag-message((?:\s+[a-z]+="[^"]*")*)\s*>\n<body>\n([\s\S]*?)\n<\/body>\n(?:<reply-with>([^\n]*)<\/reply-with>\n)?<\/termag-message>$/;
const ATTR = /([a-z]+)="([^"]*)"/g;

/**
 * The element a prompt is, or null when it isn't one (surrounding whitespace
 * allowed). The frontend's copy (frontend/src/chat/sessionMessage.ts) draws the
 * bubble from it; this one pins the round trip in the tests.
 */
export function parseMessageElement(text: string): ParsedMessage | null {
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
  if (!id || !isMessageId(id) || from === undefined || (reply !== 'expected' && reply !== 'none')) return null;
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

// ---- The send's answer ----------------------------------------------------

/** What the chat's send did with a message (SessionMessage.outcome, but for `sending` and `refused`). */
export type SendOutcome = 'sent' | 'queued' | 'live' | 'held';

/**
 * The chat's own answer (routes/chat.ts chatSendFor) as an outcome, or the
 * refusal to pass on. A held send (its box is parked and starting) says
 * `held`; the box's answer says `live` (into the running turn) or `queued`
 * (behind it); anything else accepted started a turn.
 */
export function sendOutcome(r: { status: number; body: unknown }): { outcome: SendOutcome } | { refused: { status: number; error: string; code: string } } {
  const b = (r.body && typeof r.body === 'object' ? r.body : {}) as Record<string, unknown>;
  if (r.status >= 200 && r.status < 300) {
    if (b.held === true) return { outcome: 'held' };
    if (b.live === true) return { outcome: 'live' };
    if (b.queued === true) return { outcome: 'queued' };
    return { outcome: 'sent' };
  }
  return {
    refused: {
      status: r.status,
      error: typeof b.error === 'string' && b.error ? b.error : `The chat refused the message (${r.status})`,
      code: typeof b.code === 'string' && b.code ? b.code : 'refused',
    },
  };
}

/** Box states a `--no-wake` send refuses: the box is down or on its way down, so a send would start it. */
const PARKED = new Set(['stopping', 'stopped', 'hibernating', 'hibernated']);
/**
 * The only box states a `--no-wake` send goes to: up, or already coming up (an EC2 box launching or starting,
 * an external one waiting for its agent's first connect), so the send powers and makes nothing. Every other
 * status a box of the caller's can have (Instance.status) is parked (above) or gone: failed, quarantined,
 * terminated.
 */
const NO_WAKE_OK = new Set(['ready', 'starting', 'provisioning', 'awaiting-agent']);

/**
 * Why a `--no-wake` send can't go now, or null when it may. It goes only to a box that is up or already
 * coming up: a parked box would be started, and a chat with no box, or one whose box is terminated or
 * failed, may be continued on a new box (chatNewBox.ts sendPlanFor) — neither is what `--no-wake` asks.
 */
export function noWakeRefusal(wake: boolean, box: { name: string; status: string } | null): { status: 409; error: string; code: 'box_parked' | 'box_gone' } | null {
  if (wake) return null;
  if (!box) return { status: 409, error: 'The session has no box; send without --no-wake to continue it on a new one', code: 'box_gone' };
  if (PARKED.has(box.status)) return { status: 409, error: `${box.name} is ${box.status}; send without --no-wake to start it`, code: 'box_parked' };
  if (!NO_WAKE_OK.has(box.status)) return { status: 409, error: `${box.name} is ${box.status}; send without --no-wake to continue the chat on a new box`, code: 'box_gone' };
  return null;
}

/**
 * The label a message carries when `--from` didn't name one: the sending
 * session's title or name, else where the CLI runs.
 */
export function defaultLabel(o: { session: { title: string | null; name: string } | null; credential: 'box' | 'device'; boxName: string | null }): string {
  if (o.session) return cleanLabel(o.session.title ?? '') ?? cleanLabel(o.session.name) ?? 'a session';
  if (o.credential === 'device') return 'your laptop';
  return o.boxName ? `a CLI on ${cleanLabel(o.boxName) ?? 'a box'}` : 'a CLI on a box';
}
