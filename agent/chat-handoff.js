'use strict';
/**
 * Hand off a simple-UI chat (chat-handoff-ui-enabled):
 * the chat's agent writes a handoff in a turn of its own, then its context is cleared and the next turn starts from
 * that handoff.
 *
 *   - The write turn's prompt is requestPrompt: a fixed request, inside <termag-handoff-request id="…">, with the
 *     person's note. The browser draws a message that opens with the tag as a "Writing a handoff" divider, not as the
 *     person's words, and the turn's answer as the handoff's card. Sender text that opens with the tag is defused as
 *     it comes in (defuseSent), as box-notice.js does its own, so only a request this runner made reads as one.
 *   - Its answer (the turn's `result` text, resultOf) is the handoff, kept in `<chat>.handoff.json` (0600) once the
 *     turn ends, with the context cleared as chat-reset clears it.
 *   - The next turn is told it (readInNotice) inside the box notice ahead of the person's text (box-notice.js
 *     withNotice), which every engine's history and live events already strip: the agent reads it, the person never
 *     sees it as their message. Told once: taken (takePending) when that turn starts.
 */
const fs = require('fs');
const path = require('path');

const CAPABILITY = 'chat-handoff-v1';
/** Hand off with Restart: the continuation's first message, sent once the handoff is written (handoffOf `to`, `next`). */
const RESTART_CAPABILITY = 'chat-handoff-restart-v1';
const REQUEST_TAG = 'termag-handoff-request';
const REQUEST_CLOSE = `</${REQUEST_TAG}>`;
const ID_RE = /^ho_[a-z0-9]{8,40}$/;
/** The person's note: a line or two for the writer, shown on the card. */
const MAX_NOTE = 2000;
/** The handoff the next turn is told, as the pane handoff caps its body. */
const MAX_BODY = 32 * 1024;
const MODES = ['clear', 'restart'];
const CHAT_KEY_RE = /^[A-Za-z0-9_-]{1,80}--[A-Za-z0-9_-]{1,80}$/;
/** Ahead of sender text that opens with the tag, so it is never read as a request this runner made. */
const DEFUSE = '​';

/**
 * A send's `handoff` as the runner takes it: `{ id, mode }`, or null for anything else. A Restart also names
 * the session it continues in (`to`: its workstream; `next`: its chat on this box, `{ chatKey }`), where the handoff
 * waits for the owner's first message, as a Clear's waits in place. Nothing is sent there for them: a turn with the
 * owner's authority starts only when a person sends it (Security Agent, #2339).
 */
function handoffOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  if (!MODES.includes(raw.mode)) return null;
  if (raw.mode === 'clear') return { id: raw.id, mode: raw.mode };
  const to = raw.to && typeof raw.to === 'object' ? raw.to : null;
  const next = raw.next && typeof raw.next === 'object' ? raw.next : null;
  if (!to || typeof to.workstream !== 'string' || !to.workstream || typeof to.workstreamId !== 'string' || !to.workstreamId) return null;
  if (!next || typeof next.chatKey !== 'string' || !CHAT_KEY_RE.test(next.chatKey)) return null;
  return { id: raw.id, mode: raw.mode, to: { workstream: to.workstream.slice(0, 120), workstreamId: to.workstreamId.slice(0, 80) }, next: { chatKey: next.chatKey } };
}

/** The note as it may go in the request: trimmed, capped, never closing the tag. */
function noteOf(note) {
  if (typeof note !== 'string') return '';
  return note.split(REQUEST_CLOSE).join('').trim().slice(0, MAX_NOTE);
}

/** The write turn's prompt. Fixed text but for the id, the mode and the person's note. */
function requestPrompt(id, note, mode = 'clear') {
  const n = noteOf(note);
  return [
    `<${REQUEST_TAG} id="${id}">`,
    mode === 'restart'
      ? 'Write a handoff for the agent that continues this work in a new session, in this same checkout, possibly another agent or model. It starts with none of this conversation: only your handoff and the checkout. Write it from what you know now; don\'t change anything.'
      : 'Write a handoff for the agent that continues this work once this chat\'s context is cleared. It starts with none of this conversation: only your handoff and the checkout. Write it from what you know now; don\'t change anything.',
    // Said, as a read-only turn must be (gotcha chat-open-mode-own-tree): on Claude Code this turn has no shell, edits or MCP.
    'This turn is only for writing the handoff: you may read files to check something, but don\'t run commands, edit anything or use other tools.',
    '',
    'Reply with the handoff only, in Markdown, under these headings:',
    '## Goal: 1–3 lines',
    '## State: done, in progress or blocked, with the branch, commit and PR',
    '## Decisions: each with a one-line why; mark the person\'s own',
    '## Open questions: and what each is waiting on',
    '## Gotchas: traps you found',
    '## Next steps: what the next agent should do first',
    '## Refs: files, PRs, tickets, docs',
    ...(n ? ['', `The person's note for it: ${n}`] : []),
    REQUEST_CLOSE,
  ].join('\n');
}

/** Sender text as it may enter a turn: unchanged, unless it opens with the request's tag. */
function defuseSent(text) {
  return typeof text === 'string' && text.startsWith(`<${REQUEST_TAG}`) ? `${DEFUSE}${text}` : text;
}

/**
 * The handoff a write turn answered with: its last successful `result` text, from the turn's events.jsonl, capped.
 * Null when it failed, was stopped or answered nothing.
 */
function resultOf(eventsJsonl) {
  let text = null;
  for (const line of String(eventsJsonl || '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && e.type === 'result') text = e.is_error === true || typeof e.result !== 'string' ? null : e.result;
  }
  const body = text && text.trim();
  return body ? body.slice(0, MAX_BODY) : null;
}

/** What the turn after the clear (or a Restart's first turn) is told, inside the box notice: the handoff, which never closes that block. */
function readInNotice(id, body, from = null) {
  const safe = String(body || '').split('</termag-box-notice>').join('').slice(0, MAX_BODY);
  const lead = from
    ? `This session continues another one by a handoff (${id}). The agent there wrote this handoff for you; continue the work from it, in the same checkout.`
    : `This chat's context was cleared by a handoff (${id}). The agent before you wrote this handoff for you; continue the work from it.`;
  return `${lead}\n\n${safe}`;
}

function handedOffFile(root, chatKey) {
  return path.join(root, `${chatKey}.handed-off.json`);
}

/** A Restart's source: the session it continued in, for the source's history and its composer's note. Written 0600. */
function keepHandedOff(root, chatKey, record) {
  const file = handedOffFile(root, chatKey);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Where this chat's session continued (a Restart), or null. */
function handedOffOf(root, chatKey) {
  let h;
  try { h = JSON.parse(fs.readFileSync(handedOffFile(root, chatKey), 'utf8')); } catch { return null; }
  if (!h || typeof h.id !== 'string' || !ID_RE.test(h.id) || !h.to || typeof h.to.workstream !== 'string') return null;
  return h;
}

/**
 * Where a Restart's continuation records the handoff it started from, apart from the pending one (`handoffFile`): a
 * Clear of its own later replaces that, and must not leave the continuation looking as if it still waited (Devin, #2340).
 */
function startedFromFile(root, chatKey) {
  return path.join(root, `${chatKey}.handoff-from.json`);
}

/** The handoff a Restart's continuation started from, for its history's card. Written 0600, as the pending one is. */
function keepStartedFrom(root, chatKey, record) {
  const file = startedFromFile(root, chatKey);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The handoff a Restart's continuation started from, for its history's card: kept with the session it came from. */
function startedFromOf(root, chatKey) {
  let h;
  try { h = JSON.parse(fs.readFileSync(startedFromFile(root, chatKey), 'utf8')); } catch { return null; }
  if (!h || typeof h.id !== 'string' || !ID_RE.test(h.id) || !h.from || typeof h.from.workstream !== 'string') return null;
  // A Restart whose write turn wrote no handoff: the continuation says so rather than waiting for one (Bugbot, #2339).
  if (h.failed === true) return { id: h.id, at: h.at, from: h.from, failed: true };
  return typeof h.body === 'string' ? h : null;
}

/** A Restart's write turn wrote no handoff: kept for its continuation, which has nothing to start from. */
function keepFailedStart(root, chatKey, record) {
  keepStartedFrom(root, chatKey, { ...record, failed: true });
}

function handoffFile(root, chatKey) {
  return path.join(root, `${chatKey}.handoff.json`);
}

/** Keep a written handoff for the next turn. Written 0600: it may name the person's work in detail. */
function keepPending(root, chatKey, handoff) {
  const file = handoffFile(root, chatKey);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...handoff, pending: true }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The handoff the chat's next turn is to be told, or null. */
function pendingOf(root, chatKey) {
  let h;
  try { h = JSON.parse(fs.readFileSync(handoffFile(root, chatKey), 'utf8')); } catch { return null; }
  if (!h || h.pending !== true || typeof h.id !== 'string' || !ID_RE.test(h.id) || typeof h.body !== 'string' || !h.body) return null;
  return h;
}

/** Take the pending handoff for a turn that starts now: it is told once. The file stays, no longer pending. */
function takePending(root, chatKey, at) {
  const h = pendingOf(root, chatKey);
  if (!h) return null;
  const file = handoffFile(root, chatKey);
  fs.writeFileSync(file, JSON.stringify({ ...h, pending: false, readAt: at }), { mode: 0o600 });
  return h;
}

/** A Resume undid the clear: the old session is back, so nothing is to be told. */
function dropPending(root, chatKey) {
  const h = pendingOf(root, chatKey);
  if (!h) return false;
  fs.writeFileSync(handoffFile(root, chatKey), JSON.stringify({ ...h, pending: false }), { mode: 0o600 });
  return true;
}

module.exports = {
  CAPABILITY, RESTART_CAPABILITY, REQUEST_TAG, MAX_NOTE, MAX_BODY,
  handoffOf, noteOf, requestPrompt, defuseSent, resultOf, readInNotice, keepPending, pendingOf, takePending, dropPending,
  keepHandedOff, handedOffOf, keepStartedFrom, startedFromOf, keepFailedStart, handoffFile, handedOffFile, startedFromFile,
};
