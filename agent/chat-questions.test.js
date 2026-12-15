'use strict';
// chat-questions.js: a Codex turn's questions to the person, their files, events and answers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { codexQuestions, createQuestions, answerQuestion, codexAnswer, cleanAnswers, shownAnswers } = require('./chat-questions');
const { answerApproval } = require('./chat-approvals');

const QS = [
  { id: 'color', header: 'Color', question: 'Which color?', isOther: true, options: [{ label: 'Blue', description: 'calm' }, { label: '', description: 'no label' }, { label: 'Green' }] },
  { id: 'color', header: 'Dup', question: 'Same id again' },
  { header: 'No id', question: 'Dropped' },
  { id: 'empty', header: 'x', question: '   ' },
  { id: 'key', header: 'Key', question: 'Your key?', isSecret: true, options: null },
];

test("codexQuestions: Codex's questions as the card draws them; one with no id, a used id or no words is dropped", () => {
  assert.deepEqual(codexQuestions(QS), [
    { id: 'color', header: 'Color', question: 'Which color?', options: [{ label: 'Blue', description: 'calm' }, { label: 'Green', description: '' }], secret: false },
    { id: 'key', header: 'Key', question: 'Your key?', options: [], secret: true },
  ]);
  assert.equal(codexQuestions([]), null);
  assert.equal(codexQuestions('nope'), null);
  assert.equal(codexQuestions([{ header: 'x' }]), null);
});

test('cleanAnswers: only the questions asked, strings within bounds; null is a skip', () => {
  const qs = codexQuestions(QS);
  assert.deepEqual({ ...cleanAnswers({ color: ['Blue', '  '] }, qs) }, { color: ['Blue'] });
  assert.deepEqual({ ...cleanAnswers(null, qs) }, {});
  assert.equal(cleanAnswers({ other: ['x'] }, qs), null);
  assert.equal(cleanAnswers({ color: 'Blue' }, qs), null);
  assert.equal(cleanAnswers({ color: [42] }, qs), null);
  assert.equal(cleanAnswers({ color: ['x'.repeat(4001)] }, qs), null);
  assert.equal(cleanAnswers(['Blue'], qs), null);
});

test("a question id of __proto__ is an ordinary key: the answer reaches Codex and the transcript, not the map's prototype", async () => {
  // As the route reads a JSON body: '__proto__' is then an own key, like any other id.
  const raw = () => JSON.parse('{"__proto__":["secret"]}');
  const qs = codexQuestions([{ id: '__proto__', question: 'Your key?' }]);
  const clean = cleanAnswers(raw(), qs);
  assert.equal(Object.getPrototypeOf(clean), null);
  assert.deepEqual(Object.keys(clean), ['__proto__']);
  assert.deepEqual(clean['__proto__'], ['secret']);
  const shown = shownAnswers(clean, qs);
  assert.equal(Object.getPrototypeOf(shown), null);
  assert.deepEqual(JSON.parse(JSON.stringify(shown)), raw());
  const answer = codexAnswer(clean);
  assert.equal(Object.getPrototypeOf(answer.answers), null);
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), JSON.parse('{"answers":{"__proto__":{"answers":["secret"]}}}'));
  // Through a whole turn: the answer as written, the event, and what Codex gets back keep it.
  const h = harness();
  const { id, answered } = h.q.open(qs);
  assert.equal(answerQuestion(h.dir, id, raw(), { now: h.now }), 'ok');
  h.tick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.events[1].answers)), raw());
  assert.deepEqual(JSON.parse(JSON.stringify(codexAnswer((await answered).answers))), JSON.parse('{"answers":{"__proto__":{"answers":["secret"]}}}'));
});

function harness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-questions-'));
  const events = [];
  let clock = 1_000_000;
  const q = createQuestions({ dir, engine: 'codex', emit: e => events.push(e), now: () => clock, setInterval: () => null, clearInterval: () => {}, ...opts });
  return { dir, events, q, tick: (ms = 0) => { clock += ms; q.tick(); }, now: () => clock };
}

test("a question's answer: the person's, once; a secret answer reaches the agent but not the log", async () => {
  const h = harness();
  const { id, answered } = h.q.open(codexQuestions(QS));
  assert.equal(id, 'q1');
  assert.equal(h.events[0].type, 'question-request');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'approvals', 'q1.json'), 'utf8')).type, 'question-request');
  assert.equal(answerQuestion(h.dir, 'q1', { nope: ['x'] }, { now: h.now }), 'bad-answer');
  assert.equal(answerQuestion(h.dir, 'q1', { color: ['Green'], key: ['hunter2'] }, { now: h.now }), 'ok');
  assert.equal(answerQuestion(h.dir, 'q1', { color: ['Blue'] }, { now: h.now }), 'answered', 'the first answer stands');
  h.tick();
  assert.deepEqual(await answered, { answers: { color: ['Green'], key: ['hunter2'] }, by: 'person' });
  assert.deepEqual(JSON.parse(JSON.stringify(h.events[1])), { type: 'question-answer', id: 'q1', by: 'person', answers: { color: ['Green'] }, waiting: 0 });
  assert.doesNotMatch(JSON.stringify(h.events), /hunter2/);
  const back = codexAnswer({ color: ['Green'], key: ['hunter2'] });
  assert.equal(Object.getPrototypeOf(back.answers), null);
  assert.deepEqual(JSON.parse(JSON.stringify(back)), { answers: { color: { answers: ['Green'] }, key: { answers: ['hunter2'] } } });
});

test('a skip, a timeout and a stop each settle a question with no answer, and an answer after is refused', async () => {
  const h = harness({ waitMs: 1000 });
  const skip = h.q.open(codexQuestions(QS));
  const late = h.q.open(codexQuestions(QS));
  assert.equal(answerQuestion(h.dir, skip.id, null, { now: h.now }), 'ok');
  h.tick();
  assert.deepEqual(await skip.answered, { answers: {}, by: 'skipped' });
  h.tick(1000);
  assert.deepEqual(await late.answered, { answers: {}, by: 'timeout' });
  assert.equal(answerQuestion(h.dir, late.id, { color: ['Blue'] }, { now: h.now }), 'expired');
  const stop = h.q.open(codexQuestions(QS));
  h.q.cancelAll('stopped');
  assert.deepEqual(await stop.answered, { answers: {}, by: 'stopped' });
  assert.deepEqual(h.events.filter(e => e.type === 'question-answer').map(e => [e.id, e.by, e.waiting]), [['q1', 'skipped', 1], ['q2', 'timeout', 0], ['q3', 'stopped', 0]]);
});

test("settleAnswered: an answer written before the next poll settles as the person's; the rest keep waiting", async () => {
  const h = harness();
  const first = h.q.open(codexQuestions(QS));
  const second = h.q.open(codexQuestions(QS));
  assert.equal(answerQuestion(h.dir, first.id, { color: ['Green'] }, { now: h.now }), 'ok');
  h.q.settleAnswered();
  assert.deepEqual(await first.answered, { answers: { color: ['Green'] }, by: 'person' });
  assert.deepEqual(h.q.pending(), [second.id], 'the question nobody answered still waits');
  h.q.cancelAll('superseded');
  assert.deepEqual(await second.answered, { answers: {}, by: 'superseded' });
  assert.deepEqual(h.events.filter(e => e.type === 'question-answer').map(e => [e.id, e.by, e.waiting]), [['q1', 'person', 1], ['q2', 'superseded', 0]]);
});

test("question and approval ids never cross: an Allow can't answer a question, nor answers an approval", () => {
  const h = harness();
  h.q.open(codexQuestions(QS));
  assert.equal(answerApproval(h.dir, 'q1', true), 'no-approval');
  assert.equal(answerQuestion(h.dir, 'p1', { color: ['Blue'] }), 'no-question');
  assert.equal(answerQuestion(h.dir, '../q1', { color: ['Blue'] }), 'no-question');
});
