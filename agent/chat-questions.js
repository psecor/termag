'use strict';
// A chat turn's questions: what its agent asks the person and waits on (Codex's request_user_input, which reaches
// codex-app.js as the app-server request `item/tool/requestUserInput`), put to the person in the chat as a card with
// the agent's options and a free-text answer, and the turn waiting on the answer. The same files and the same
// runner-to-turn path as an approval (chat-approvals.js), with answers in place of Allow or Deny:
//
//   <turn dir>/approvals/<id>.json         the request, as the event drew it (the runner checks an answer names one)
//   <turn dir>/approvals/<id>.answer.json  { answers, at, by? }: written once (O_EXCL): the person's, or the turn's own
//                                         when it settled it first (a timeout, a stop, a message sent instead)
//
// Ids are `q<n>`, so an approval's answer (`p<n>`) can never land on a question, or the other way round.
//
// Events (one line each in events.jsonl):
//   { type: 'question-request', id, engine, questions: [{ id, header, question, options: [{ label, description }],
//     secret }], at, expiresAt }
//   { type: 'question-answer', id, by, answers?, waiting }   by: person | skipped | timeout | stopped | ended
//                                                           | cancelled | superseded;
//                                                           answers: the person's, but never a secret question's;
//                                                           waiting: how many of the turn's questions still wait
//
// No answer within QUESTION_WAIT_MS gives the agent none (`timeout`), as a stop does (`stopped`), the turn's end
// (`ended`), the agent withdrawing it (`cancelled`), and a chat message sent while it waits (`superseded`: the message
// reaches the agent instead, chat-steer). The agent reads an empty answer then, as the person skipping the question.
const fs = require('fs');
const path = require('path');
const { APPROVALS_DIR, writeOnce } = require('./chat-approvals');

const QUESTION_ID_RE = /^q[0-9]{1,6}$/;
/** As long as an approval waits (chat-approvals.js APPROVAL_WAIT_MS). */
const QUESTION_WAIT_MS = 15 * 60 * 1000;
const QUESTION_POLL_MS = 250;
/** The most questions one request may put; Codex's tool asks for one to three. */
const QUESTIONS_MAX = 10;
const OPTIONS_MAX = 10;
const HEADER_MAX = 60;
const TEXT_MAX = 2000;
const LABEL_MAX = 200;
const DESCRIPTION_MAX = 500;
/** The most an answer may hold: a few picks or one free-text reply per question. */
const ANSWERS_MAX = 10;
const ANSWER_MAX = 4000;
const ANSWERED_BY = new Set(['person', 'skipped', 'timeout', 'stopped', 'ended', 'cancelled', 'superseded']);

function isQuestionId(id) { return typeof id === 'string' && QUESTION_ID_RE.test(id); }
function requestFile(dir, id) { return path.join(dir, APPROVALS_DIR, `${id}.json`); }
function answerFile(dir, id) { return path.join(dir, APPROVALS_DIR, `${id}.answer.json`); }

function clip(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Codex's questions (ToolRequestUserInputQuestion: id, header, question, options, isOther, isSecret) as the card
 * draws them, or null when none is one the person could answer. The id is kept whole (the answer is keyed by it);
 * a question without one, or with one already used, is dropped. Every question takes a free-text answer: Codex's
 * tool tells the model the client adds that, so `isOther` changes nothing here.
 */
function codexQuestions(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const ids = new Set();
  for (const q of list.slice(0, QUESTIONS_MAX)) {
    if (!q || typeof q !== 'object') continue;
    const id = typeof q.id === 'string' && q.id.length <= 200 ? q.id : null;
    const question = clip(q.question, TEXT_MAX);
    if (!id || ids.has(id) || !question) continue;
    ids.add(id);
    const options = (Array.isArray(q.options) ? q.options : []).slice(0, OPTIONS_MAX)
      .map(o => (o && typeof o === 'object' ? { label: clip(o.label, LABEL_MAX), description: clip(o.description, DESCRIPTION_MAX) || '' } : null))
      .filter(o => o && o.label);
    out.push({ id, header: clip(q.header, HEADER_MAX) || '', question, options, secret: q.isSecret === true });
  }
  return out.length ? out : null;
}

/** An answer as the person gave it, checked against the request's questions: { [questionId]: string[] }, or null. */
function cleanAnswers(answers, questions) {
  if (answers === null) return {};
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const ids = new Set(questions.map(q => q.id));
  // A null prototype: Codex picks the ids, and an id of '__proto__' is a key like any other, not the map's prototype.
  const out = Object.create(null);
  for (const [k, v] of Object.entries(answers)) {
    if (!ids.has(k) || !Array.isArray(v) || v.length > ANSWERS_MAX) return null;
    const picked = [];
    for (const a of v) {
      if (typeof a !== 'string' || a.length > ANSWER_MAX) return null;
      if (a.trim()) picked.push(a);
    }
    if (picked.length) out[k] = picked;
  }
  return out;
}

/** What a question-answer event says of the answers: every question's but a secret one's. */
function shownAnswers(answers, questions) {
  const secret = new Set(questions.filter(q => q.secret).map(q => q.id));
  // A null prototype, as cleanAnswers' (a question id of '__proto__' is an ordinary key).
  const out = Object.create(null);
  for (const [k, v] of Object.entries(answers || {})) if (!secret.has(k)) out[k] = v;
  return out;
}

function answerEvent(id, by, answers, waiting = 0) {
  const said = answers && Object.keys(answers).length ? answers : null;
  return { type: 'question-answer', id, by: ANSWERED_BY.has(by) ? by : 'person', ...(said && { answers: said }), waiting };
}

/**
 * The runner's side: write the person's answers to a waiting question (null: they skipped it). 'no-question' when
 * the turn has no such question, 'bad-answer' when the answers don't fit its questions, 'expired' when its time is up,
 * 'answered' when the person already answered (the first answer stands), 'closed' when the turn settled it first.
 */
function answerQuestion(dir, id, answers, { now = Date.now } = {}) {
  if (!isQuestionId(id)) return 'no-question';
  let request;
  try { request = JSON.parse(fs.readFileSync(requestFile(dir, id), 'utf8')); } catch { return 'no-question'; }
  if (!request || request.type !== 'question-request' || !Array.isArray(request.questions)) return 'no-question';
  const clean = cleanAnswers(answers, request.questions);
  if (!clean) return 'bad-answer';
  const deadline = Date.parse(request.expiresAt);
  if (!Number.isFinite(deadline) || now() >= deadline) return 'expired';
  try {
    writeOnce(answerFile(dir, id), JSON.stringify({ answers: clean, skipped: answers === null, at: new Date(now()).toISOString() }));
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      let was = null;
      try { was = JSON.parse(fs.readFileSync(answerFile(dir, id), 'utf8')); } catch { /* unreadable: it stands */ }
      return was && typeof was.by === 'string' && was.by !== 'person' ? 'closed' : 'answered';
    }
    throw e;
  }
  return 'ok';
}

function readAnswer(dir, id) {
  try {
    const a = JSON.parse(fs.readFileSync(answerFile(dir, id), 'utf8'));
    return a && a.answers && typeof a.answers === 'object' ? { answers: a.answers, skipped: a.skipped === true, at: Date.parse(a.at) } : null;
  } catch { return null; }
}

/**
 * A turn process's questions. `open(questions, context)` takes codexQuestions' list, records the request (its file,
 * then its event through `emit`) and resolves once it is settled: { answers, by } (answers {} unless the person's).
 * `cancel(id, by)` and `cancelAll(by)` settle waiting ones with no answer. Each is emitted once, as a question-answer.
 */
function createQuestions({ dir, engine, emit, now = Date.now, waitMs = QUESTION_WAIT_MS, pollMs = QUESTION_POLL_MS, setInterval: every = setInterval, clearInterval: stop = clearInterval }) {
  const waiting = new Map();
  let next = 0;
  let timer = null;
  const settle = (id, answers, by) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (!waiting.size && timer) { stop(timer); timer = null; }
    if (by !== 'person' && by !== 'skipped') {
      try { writeOnce(answerFile(dir, id), JSON.stringify({ answers: {}, at: new Date(now()).toISOString(), by })); } catch { /* the person's came first, or the folder is gone */ }
    }
    emit(answerEvent(id, by, shownAnswers(answers, w.questions), waiting.size), w.context);
    w.resolve({ answers, by });
  };
  const tick = () => {
    for (const [id, w] of [...waiting]) {
      const a = readAnswer(dir, id);
      // An answer counts only if it came in time: one written after the deadline, before this poll, is a timeout.
      if (a && Number.isFinite(a.at) && a.at < w.deadline) settle(id, a.skipped ? {} : a.answers, a.skipped ? 'skipped' : 'person');
      else if (a || now() >= w.deadline) settle(id, {}, 'timeout');
    }
  };
  return {
    open(questions, context = null) {
      next += 1;
      const id = `q${next}`;
      const at = now();
      const deadline = at + waitMs;
      const event = { type: 'question-request', id, engine, questions, at: new Date(at).toISOString(), expiresAt: new Date(deadline).toISOString() };
      fs.mkdirSync(path.join(dir, APPROVALS_DIR), { recursive: true, mode: 0o700 });
      fs.writeFileSync(requestFile(dir, id), JSON.stringify(event), { mode: 0o600 });
      let resolve;
      const answered = new Promise((r) => { resolve = r; });
      waiting.set(id, { resolve, deadline, context, questions });
      emit(event, context);
      if (!timer) {
        timer = every(tick, pollMs);
        if (timer && timer.unref) timer.unref();
      }
      return { id, answered };
    },
    cancel(id, by = 'cancelled') { settle(id, {}, by); },
    cancelAll(by) { for (const id of [...waiting.keys()]) settle(id, {}, by); },
    // The answers the person wrote that the poll hasn't read yet (a steer may settle the rest before the next tick,
    // every 250ms): each waiting question with its answer on file settles as the person's, so a message sent just
    // after answering doesn't throw the answer away. The rest stay waiting.
    settleAnswered() {
      for (const [id, w] of [...waiting]) {
        const a = readAnswer(dir, id);
        if (a && Number.isFinite(a.at) && a.at < w.deadline) settle(id, a.skipped ? {} : a.answers, a.skipped ? 'skipped' : 'person');
      }
    },
    pending() { return [...waiting.keys()]; },
    tick,
  };
}

/** The answers as Codex's request_user_input takes them (ToolRequestUserInputResponse): { answers: { [id]: { answers } } }. */
function codexAnswer(answers) {
  // A null prototype, as cleanAnswers' (a question id of '__proto__' is an ordinary key).
  const out = Object.create(null);
  for (const [k, v] of Object.entries(answers || {})) if (Array.isArray(v) && v.length) out[k] = { answers: v };
  return { answers: out };
}

module.exports = {
  QUESTION_WAIT_MS, QUESTION_POLL_MS, QUESTIONS_MAX, ANSWER_MAX, isQuestionId, codexQuestions, cleanAnswers, shownAnswers,
  answerEvent, answerQuestion, readAnswer, createQuestions, codexAnswer,
};
