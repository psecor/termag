'use strict';
/**
 * Who said what, for the agent.
 *
 * In a chat with people in it besides its owner, the orchestrator's chat-send carries the sender
 * (`from: { id, name, role }`) and the chat's people (`people: [{ id, name, role }]`). The turn's message
 * then opens with
 *
 *   <termag-from id="u2" name="Sammy Lee" role="member"/>
 *
 * on its own first line, and, the first turn after the people changed, a <termag-people> line naming
 * everyone in the chat. Both go after any box notice or space memory notice (box-notice.js, space-memory.js),
 * which are stripped from the front, so the sender line is the first line of what the person sent: the
 * browser reads the sender from it and draws the name from the chat's people.
 *
 * Only a line this runner writes is one. Either tag anywhere in what a person typed is defused
 * (defuseSent: the tag's hyphen becomes U+2011, a non-breaking hyphen, so it reads the same, is the same
 * length, and is no tag). The orchestrator does the same (backend services/chatSender.ts defuseSenderLine).
 *
 * The people line is recorded as heard (`peopleFile`) only once its message reaches the engine (a turn
 * starts with it, or it goes into a live turn's inbox: notePeopleSent), so a message refused, stopped or
 * dropped from the queue never keeps the next one from carrying it.
 */

const fs = require('fs');
const path = require('path');

const CAPABILITY = 'chat-sender-v1';
const ROLES = new Set(['owner', 'member', 'share']);
/** At most this many people on a <termag-people> line: a chat takes up to 20 invites, and its owner. */
const PEOPLE_MAX = 32;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Anywhere in what the person typed, in any case, with any spacing or zero-width characters after the angle bracket:
// a look-alike after a no-break space, a form feed or mid-line reads as one to the engine as much as one at a line's
// start, and the runner writes its own lines only after this, so none in the person's text is real (the Security Agent, #2688).
const TAG_RE = /<([\s\u200b-\u200d\u2060]*)termag-(from|people)/gi;

/** An attribute's value as XML takes it: no quote, angle bracket, ampersand or line break can end it early. */
function attr(s) {
  return String(s).replace(/[\r\n\t]+/g, ' ').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A person as a send names them, or null for anything else. */
function personOf(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || !ID_RE.test(p.id) || !ROLES.has(p.role)) return null;
  const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 80) : p.id;
  return { id: p.id, name, role: p.role };
}

/** The chat's people as a send names them, each once, or null. */
function peopleOf(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const raw of list.slice(0, PEOPLE_MAX)) {
    const p = personOf(raw);
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out.length ? out : null;
}

function fromLine(from) {
  return `<termag-from id="${attr(from.id)}" name="${attr(from.name)}" role="${from.role}"/>`;
}

function peopleLine(people) {
  return `<termag-people>${people.map(p => `<person id="${attr(p.id)}" name="${attr(p.name)}" role="${p.role}"/>`).join('')}</termag-people>`;
}

/** Sender text as it may enter a turn: unchanged, but for either tag anywhere in it, whose hyphen becomes U+2011 (same length). */
function defuseSent(text) {
  return typeof text === 'string' ? text.replace(TAG_RE, '<$1termag\u2011$2') : text;
}

/** A stable key for the chat's people, so the line is written only when they change. */
function peopleKey(people) {
  return people.map(p => `${p.id}:${p.role}:${p.name}`).sort().join('|');
}

/** A send's sender and people as withSender takes them (the job keeps them, not the lines), or null for a send with no valid sender. */
function senderOf(from, people) {
  const who = personOf(from);
  if (!who) return null;
  const all = peopleOf(people);
  return { from: who, ...(all ? { people: all } : {}) };
}

/**
 * The message a turn runs on, made where it reaches the engine (a turn's start, which knows whether it resumes the
 * session, or a live turn's inbox), never at send time: a queued message keeps only what the person typed, so one
 * dropped from the queue goes back as they typed it, and a turn that starts a new session hears the people again
 * (Bugbot, #2688). `text`, the person's text (defused) after the sender line, and the people line
 * when they changed since the chat's last one the engine heard (`peopleFile`). `peopleSent` is that line's key
 * when it was written, for notePeopleSent once the message reaches the engine, else null. A send with no sender
 * is as before, as is a slash command, whose text must stay first for the engine to read it.
 */
function withSender(text, { from, people, peopleFile, session = null, fsImpl = fs } = {}) {
  const sent = defuseSent(text);
  const who = personOf(from);
  // A slash command as the engine and chat-goals.js read it, leading whitespace and all (Bugbot, #2688).
  if (!who || typeof sent !== 'string' || sent.trimStart().startsWith('/')) return { text: sent, peopleSent: null };
  const lines = [fromLine(who)];
  let peopleSent = null;
  const all = peopleOf(people);
  if (all && peopleFile) {
    // A new session (the chat was cleared, or its engine switched) hears who is in it again. A line heard before the
    // chat had a session is bound to the one its turn started at that turn's init (bindPeopleSession).
    const key = `${session || ''}|${peopleKey(all)}`;
    let last = null;
    try { last = JSON.parse(fsImpl.readFileSync(peopleFile, 'utf8')).key; } catch { /* none yet */ }
    if (last !== key) {
      lines.push(peopleLine(all));
      peopleSent = key;
    }
  }
  return { text: `${lines.join('\n')}\n${sent}`, peopleSent };
}

/**
 * A turn named its session (its init): a people line heard before the chat had one was heard by this session, so
 * it is recorded under it. Any other record is left as it is: one under another session (an engine switch, a clear)
 * no longer counts, and the next message carries the line (Devin, #2688).
 */
function bindPeopleSession(peopleFile, sessionId, fsImpl = fs) {
  if (!peopleFile || typeof sessionId !== 'string' || !sessionId) return;
  try {
    const { key } = JSON.parse(fsImpl.readFileSync(peopleFile, 'utf8'));
    if (typeof key === 'string' && key.startsWith('|')) fsImpl.writeFileSync(peopleFile, JSON.stringify({ key: `${sessionId}${key}` }), { mode: 0o600 });
  } catch { /* none heard yet */ }
}

/** The engine heard the people line with this key (withSender's peopleSent): later messages leave it out until the people or session change. */
function notePeopleSent(peopleFile, key, fsImpl = fs) {
  if (typeof key !== 'string' || !peopleFile) return;
  try {
    fsImpl.mkdirSync(path.dirname(peopleFile), { recursive: true });
    fsImpl.writeFileSync(peopleFile, JSON.stringify({ key }), { mode: 0o600 });
  } catch { /* the next message carries it again */ }
}

/**
 * A message that carried the people line with this key never reached the engine (a live turn's unread inbox entry):
 * unheard again. A key written before the chat had a session (`|…`) may since have been bound to the one its turn
 * started (bindPeopleSession: `<session>|…`), and is the same line (Bugbot, #2688).
 */
function forgetPeopleSent(peopleFile, key, fsImpl = fs) {
  if (typeof key !== 'string' || !peopleFile) return;
  try {
    const stored = JSON.parse(fsImpl.readFileSync(peopleFile, 'utf8')).key;
    if (typeof stored !== 'string') return;
    const bound = key.startsWith('|') && stored.endsWith(key) && !stored.slice(0, stored.length - key.length).includes('|');
    if (stored === key || bound) fsImpl.rmSync(peopleFile, { force: true });
  } catch { /* nothing recorded */ }
}

/** The sender line's lines at the front of a user message's text, for what only wants what the person typed (titles, digests). */
const SENDER_RE = /^(?:<termag-from [^\n]*\/>\n)(?:<termag-people>[^\n]*<\/termag-people>\n)?/;

// The people-only block the orchestrator puts ahead of a person's words (backend services/chatPeopleMessages.ts
// asideBlock): what the people said to each other, not the person's own words, so a title never reads it.
const ASIDE_RE = /^<termag-aside n="\d+">\n[\s\S]*?\n<\/termag-aside>\n/;

function stripSender(text) {
  return typeof text === 'string' ? text.replace(SENDER_RE, '').replace(ASIDE_RE, '') : text;
}

/**
 * Who answered an approval, as the orchestrator says it (routes/chat.ts chatApprovalFor), for the
 * permission-answer event: { userId, name, role }, or null.
 */
function answeredByOf(v) {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.userId !== 'string' || !ID_RE.test(v.userId) || (v.role !== 'owner' && v.role !== 'member')) return null;
  const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, 80) : v.userId;
  return { userId: v.userId, name, role: v.role };
}

module.exports = { CAPABILITY, withSender, senderOf, notePeopleSent, forgetPeopleSent, bindPeopleSession, defuseSent, stripSender, personOf, peopleOf, answeredByOf, fromLine, peopleLine };
