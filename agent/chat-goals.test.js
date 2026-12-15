'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createGoalReader, goalCommand, resumeRefusal, pauseRefusal } = require('./chat-goals');

test('goal commands only match a leading slash command and preserve multiline objectives', () => {
  assert.equal(goalCommand('Explain /goal clear'), null);
  assert.equal(goalCommand('/goals'), null);
  assert.deepEqual(goalCommand('/goal'), { action: 'get' });
  assert.deepEqual(goalCommand('/goal clear'), { action: 'clear' });
  assert.deepEqual(goalCommand('/goal Update the tests\nand run them'), { action: 'set', objective: 'Update the tests\nand run them' });
});

test('only the bare /goal resume is a resume: an objective that starts with "resume" stays an objective', () => {
  assert.deepEqual(goalCommand('/goal resume'), { action: 'resume' });
  assert.deepEqual(goalCommand('  /goal  RESUME \n'), { action: 'resume' });
  assert.deepEqual(goalCommand('/goal resume the flaky test fixes'), { action: 'set', objective: 'resume the flaky test fixes' });
  assert.deepEqual(goalCommand('/goal resume\nthen ship it'), { action: 'set', objective: 'resume\nthen ship it' });
  assert.deepEqual(goalCommand('/goal resumes'), { action: 'set', objective: 'resumes' });
  assert.deepEqual(goalCommand('/goal Run the tests'), { action: 'set', objective: 'Run the tests' });
});

test('only the bare /goal pause is a pause: an objective that starts with "pause" stays an objective', () => {
  assert.deepEqual(goalCommand('/goal pause'), { action: 'pause' });
  assert.deepEqual(goalCommand('  /goal  PAUSE \n'), { action: 'pause' });
  assert.deepEqual(goalCommand('/goal pause and reconsider the plan'), { action: 'set', objective: 'pause and reconsider the plan' });
  assert.deepEqual(goalCommand('/goal pauses'), { action: 'set', objective: 'pauses' });
});

test('a pause is refused where nothing is being pursued, and allowed for an active goal', () => {
  assert.equal(pauseRefusal({ objective: 'x', status: 'active' }), null);
  for (const status of ['paused', 'blocked', 'usageLimited']) assert.match(pauseRefusal({ objective: 'x', status }), /pause|pursued/i, status);
  assert.equal(pauseRefusal(null), 'No goal is currently set.');
  assert.match(pauseRefusal({ objective: 'x', status: 'complete' }), /complete/);
  assert.match(pauseRefusal({ objective: 'x', status: 'budgetLimited' }), /token budget/);
});

test('a resume is offered where Codex offers it, and refused with a reason everywhere else', () => {
  for (const status of ['paused', 'blocked', 'usageLimited']) assert.equal(resumeRefusal({ objective: 'x', status }), null, status);
  assert.equal(resumeRefusal(null), 'No goal is currently set.');
  assert.match(resumeRefusal({ objective: 'x', status: 'active' }), /already active/);
  assert.match(resumeRefusal({ objective: 'x', status: 'complete' }), /complete/);
  assert.match(resumeRefusal({ objective: 'x', status: 'budgetLimited' }), /token budget/);
});

test('Claude evaluator completion survives a reload and a subsequent clear dismisses it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termag-goal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'claude.jsonl');
  const append = value => fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
  const attach = (options, isSidechain = false) => append({
    type: 'attachment', isSidechain, attachment: { type: 'goal_status', condition: 'Run the tests', ...options },
  });
  const read = createGoalReader();
  attach({ met: false, sentinel: true });
  assert.deepEqual(await read(file, 'claude'), { objective: 'Run the tests', status: 'active' });
  attach({ met: true }, true);
  assert.equal((await read(file, 'claude')).status, 'active');
  attach({ met: true, reason: 'The tests passed.' });
  assert.deepEqual(await createGoalReader()(file, 'claude'), { objective: 'Run the tests', status: 'complete', reason: 'The tests passed.' });
  append({
    type: 'system', subtype: 'local_command', commandRun: { command: 'goal', args: 'clear' },
    content: '<local-command-stdout>No goal set</local-command-stdout>',
  });
  assert.equal(await read(file, 'claude'), null);
  attach({ met: false, sentinel: true });
  attach({ met: true, sentinel: true });
  assert.equal(await read(file, 'claude'), null);
});
