'use strict';
// The `tmux-send-keys` RPC's typing: the keys, then for a literal line its
// Enter as a second send (`-l` applies to every argument of one invocation).
// Its callers type a line into an agent's composer (the ask finish notice, the
// spawn and collab nudges, a handoff) or a command into a shell.

const { sendKeysArgv, enterArgv } = require('./tmux-args');

/**
 * How long a literal line gets before its Enter. Cursor's composer takes in a
 * burst of typed text on a short timer. An Enter that comes within about 50 ms
 * of the text submits the line but leaves it in the composer, so the next ask
 * notice is typed after it and both are submitted together. 150 ms was enough
 * with cursor-agent 2026.11.05 on a box; 300 ms leaves room for a busy one.
 */
const SUBMIT_SETTLE_MS = 300;

/**
 * How long a pane's shell gets to digest the C-c that goes ahead of a launch
 * (`interruptFirst`): the interrupt must reach the shell and drop whatever
 * line it was on — a launch typed onto an unfinished line only appends to it,
 * and a shell left at zsh's `cmdsubst>` continuation prompt by a mangled
 * earlier send keeps waiting for the rest instead of running anything —
 * before the real text arrives. The bridge's start settles 200 ms after its
 * own C-c for the same reason (codex-pane.js); it also waits for the shell's
 * foreground, which a launch skips: it has just probed the pane free.
 */
const INTERRUPT_SETTLE_MS = 200;

/** The hello capability for `interruptFirst` (agent/tmux-args.js CAPABILITIES): an older agent ignores the field, so the backend types nothing it would not understand. */
const INTERRUPT_CAPABILITY = 'pane-interrupt-v1';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Type `keys` into the session's pane. `literal` types them verbatim (`-l`);
 * without it tmux parses key names, and `withEnter` adds Enter to the same
 * send. A literal line's Enter goes SUBMIT_SETTLE_MS after the text. A failed
 * text send throws before any Enter, so nothing half-typed is submitted.
 *
 * `interruptFirst` sends C-c ahead of the text, for a launch typed into a
 * shell: it aborts a line the shell was still reading (one it mangled, or one
 * a stuck continuation prompt holds) so the launch parses on its own, and is
 * a no-op at a clean prompt. Never for a running agent's composer — there the
 * interrupt would interrupt the agent.
 *
 * `exec(argv)` runs tmux; `sleep(ms)` is injectable for tests.
 */
async function sendPaneKeys(sessionName, keys, { literal = false, withEnter = false, exact = false, interruptFirst = false } = {}, { exec, sleep = delay, settleMs = SUBMIT_SETTLE_MS, interruptSettleMs = INTERRUPT_SETTLE_MS } = {}) {
  if (interruptFirst) {
    await exec(sendKeysArgv(sessionName, 'C-c', { exact }));
    await sleep(interruptSettleMs);
  }
  await exec(sendKeysArgv(sessionName, keys, { literal, withEnter, exact }));
  if (!(literal && withEnter)) return;
  await sleep(settleMs);
  await exec(enterArgv(sessionName, exact));
}

/** One pane however it is named: `name`, or the exact targets `=name` and `=name:`. */
function paneKey(sessionName) {
  return String(sessionName).replace(/^=/, '').replace(/:$/, '');
}

/**
 * sendPaneKeys, one send at a time per pane. The settle wait leaves a gap
 * between a line and its Enter; another send to the same pane in that gap (a
 * spawn nudge in the same tick, MetaTerm's send_keys) would be typed onto the
 * line and submitted with it. Different panes don't wait for each other, and a
 * failed send doesn't stop the next one.
 */
function createPaneKeySender(deps) {
  const tails = new Map();
  return function send(sessionName, keys, opts) {
    const key = paneKey(sessionName);
    const run = (tails.get(key) || Promise.resolve()).then(() => sendPaneKeys(sessionName, keys, opts, deps));
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

module.exports = { sendPaneKeys, createPaneKeySender, paneKey, SUBMIT_SETTLE_MS, INTERRUPT_SETTLE_MS, INTERRUPT_CAPABILITY };
