'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sendPaneKeys, createPaneKeySender, paneKey, SUBMIT_SETTLE_MS, INTERRUPT_SETTLE_MS } = require('./pane-keys');
const { tmuxPaneTarget } = require('./tmux-args');

/** Records each tmux argv and each sleep, in the order they happen. */
function recorder({ failOn } = {}) {
  const steps = [];
  return {
    steps,
    exec: async argv => {
      steps.push({ exec: argv });
      if (failOn && failOn(argv)) throw new Error('tmux failed');
    },
    sleep: async ms => { steps.push({ sleep: ms }); },
  };
}

test('a literal line gets its Enter as a second send, after the settle wait', async () => {
  const r = recorder();
  await sendPaneKeys('u-p-agent', '[termag] Your ask finished', { literal: true, withEnter: true }, r);
  assert.deepEqual(r.steps, [
    { exec: ['send-keys', '-t', 'u-p-agent', '-l', '--', '[termag] Your ask finished'] },
    { sleep: SUBMIT_SETTLE_MS },
    { exec: ['send-keys', '-t', 'u-p-agent', 'Enter'] },
  ]);
});

test('the settle wait is long enough for Cursor\'s composer (150 ms cleared it on a box)', () => {
  assert.ok(SUBMIT_SETTLE_MS >= 150, `SUBMIT_SETTLE_MS is ${SUBMIT_SETTLE_MS}`);
  // The callers' RPC timeout is 5 s; the wait must stay well inside it.
  assert.ok(SUBMIT_SETTLE_MS <= 1000, `SUBMIT_SETTLE_MS is ${SUBMIT_SETTLE_MS}`);
});

test('an exact target is used for both the text and its Enter', async () => {
  const r = recorder();
  await sendPaneKeys('u-p-agent', 'codex resume', { literal: true, withEnter: true, exact: true }, r);
  const target = tmuxPaneTarget('u-p-agent', true);
  assert.deepEqual(r.steps.filter(s => s.exec).map(s => s.exec[2]), [target, target]);
});

test('literal keys without Enter are one send and no wait', async () => {
  const r = recorder();
  await sendPaneKeys('s', 'C-c', { literal: true }, r);
  assert.deepEqual(r.steps, [{ exec: ['send-keys', '-t', 's', '-l', '--', 'C-c'] }]);
});

test('key names with Enter stay one send and no wait (Slack /t, the launch command)', async () => {
  const r = recorder();
  await sendPaneKeys('s', 'y', { withEnter: true }, r);
  assert.deepEqual(r.steps, [{ exec: ['send-keys', '-t', 's', '--', 'y', 'Enter'] }]);
});

test('a failed text send throws before the wait and the Enter', async () => {
  const r = recorder({ failOn: argv => argv.includes('-l') });
  await assert.rejects(sendPaneKeys('s', 'hello', { literal: true, withEnter: true }, r), /tmux failed/);
  assert.equal(r.steps.length, 1);
});

test('interruptFirst sends C-c ahead of the text, after its settle', async () => {
  const r = recorder();
  await sendPaneKeys('s', 'TERMAG_SESSION_KIND=interactive claude --continue', { withEnter: true, interruptFirst: true }, r);
  assert.deepEqual(r.steps, [
    { exec: ['send-keys', '-t', 's', '--', 'C-c'] },
    { sleep: INTERRUPT_SETTLE_MS },
    { exec: ['send-keys', '-t', 's', '--', 'TERMAG_SESSION_KIND=interactive claude --continue', 'Enter'] },
  ]);
});

test('interruptFirst honors the exact target for both sends, and a failed interrupt sends nothing else', async () => {
  const r = recorder({ failOn: argv => argv.includes('C-c') });
  await assert.rejects(sendPaneKeys('s', 'claude', { withEnter: true, interruptFirst: true, exact: true }, r), /tmux failed/);
  assert.deepEqual(r.steps, [{ exec: ['send-keys', '-t', '=s:', '--', 'C-c'] }]);
});

test('an interrupt that lands in a held queue keeps the next send behind it', async () => {
  // The launch's two RPCs (interrupt+text, then anything a nudge types) must
  // still be one queue: the C-c may not land after a later send's text.
  const h = heldSender();
  const launch = h.send('u-p-agent', 'claude', { withEnter: true, interruptFirst: true });
  const nudge = h.send('u-p-agent', 'nudge', { literal: true, withEnter: true });
  await h.flush();
  assert.deepEqual(h.steps, ['u-p-agent C-c']);
  h.held.shift()();
  await launch;
  await h.flush();
  assert.deepEqual(h.steps, ['u-p-agent C-c', 'u-p-agent claude Enter', 'u-p-agent nudge']);
  h.held.shift()();
  await nudge;
  assert.deepEqual(h.steps, ['u-p-agent C-c', 'u-p-agent claude Enter', 'u-p-agent nudge', 'u-p-agent Enter']);
});

test('the default wait is a real timer of SUBMIT_SETTLE_MS', async () => {
  const sends = [];
  const started = Date.now();
  await sendPaneKeys('s', 'hello', { literal: true, withEnter: true }, {
    exec: async argv => { sends.push({ argv, at: Date.now() - started }); },
  });
  assert.equal(sends.length, 2);
  // Timers can fire a millisecond early; allow for it.
  assert.ok(sends[1].at - sends[0].at >= SUBMIT_SETTLE_MS - 5, `Enter came ${sends[1].at - sends[0].at} ms after the text`);
});

/** A sender whose settle waits are held until the test lets them go. */
function heldSender() {
  const steps = [];
  const held = [];
  const send = createPaneKeySender({
    exec: async argv => {
      steps.push(`${argv[2]} ${argv.slice(3).filter(a => a !== '-l' && a !== '--').join(' ')}`);
      if (argv.includes('boom')) throw new Error('tmux failed');
    },
    sleep: () => new Promise(resolve => held.push(resolve)),
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { steps, held, send, flush };
}

test('a second send to the same pane waits for the first line\'s Enter', async () => {
  const h = heldSender();
  const first = h.send('u-p-agent', 'notice', { literal: true, withEnter: true });
  const second = h.send('u-p-agent', 'nudge', { literal: true, withEnter: true });
  await h.flush();
  assert.deepEqual(h.steps, ['u-p-agent notice']);
  h.held.shift()();
  await first;
  await h.flush();
  assert.deepEqual(h.steps, ['u-p-agent notice', 'u-p-agent Enter', 'u-p-agent nudge']);
  h.held.shift()();
  await second;
  assert.deepEqual(h.steps, ['u-p-agent notice', 'u-p-agent Enter', 'u-p-agent nudge', 'u-p-agent Enter']);
});

test('one pane is one queue whichever form its callers name it by', async () => {
  const h = heldSender();
  // Lab's chat: the session name with `exact`, which the box turns into `=name:`.
  const chat = h.send('u-p-agent', '/exit', { literal: true, withEnter: true, exact: true });
  // Slack /t: the exact target already made (tmuxAgent.ts exactPaneTarget), no `exact`.
  const slack = h.send('=u-p-agent:', 'y', { withEnter: true });
  // A sweep: the plain session name.
  const nudge = h.send('u-p-agent', 'nudge', { literal: true, withEnter: true });
  await h.flush();
  assert.deepEqual(h.steps, ['=u-p-agent: /exit']);
  h.held.shift()();
  await Promise.all([chat, slack]);
  await h.flush();
  h.held.shift()();
  await nudge;
  assert.deepEqual(h.steps, ['=u-p-agent: /exit', '=u-p-agent: Enter', '=u-p-agent: y Enter', 'u-p-agent nudge', 'u-p-agent Enter']);
});

test('panes don\'t wait for each other', async () => {
  const h = heldSender();
  const a = h.send('u-a-agent', 'one', { literal: true, withEnter: true });
  const b = h.send('u-b-agent', 'two', { literal: true, withEnter: true });
  await h.flush();
  assert.deepEqual(h.steps, ['u-a-agent one', 'u-b-agent two']);
  h.held.forEach(release => release());
  await Promise.all([a, b]);
  assert.equal(h.steps.length, 4);
});

test('a failed send rejects its caller and the next send to the pane still goes', async () => {
  const h = heldSender();
  const failed = h.send('s', 'boom', { literal: true, withEnter: true });
  const next = h.send('s', 'after', { literal: true });
  await assert.rejects(failed, /tmux failed/);
  await next;
  assert.deepEqual(h.steps, ['s boom', 's after']);
  assert.equal(h.held.length, 0);
});

test('paneKey names one pane by its session, exact or not', () => {
  assert.equal(paneKey('u-p-agent'), 'u-p-agent');
  assert.equal(paneKey('=u-p-agent'), 'u-p-agent');
  assert.equal(paneKey('=u-p-agent:'), 'u-p-agent');
});
