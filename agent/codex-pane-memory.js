'use strict';
/**
 * A space's shared memory in a native Codex pane.
 *
 * The pane's TUI is a --remote client of the app server its status bridge started (codex-status-bridge.js), and the
 * bridge is a client of the same server: it sees each thread the TUI starts (`thread/started`) or resumes (the
 * thread's first `thread/status/changed`, or `thread/loaded/list` when the TUI got there first). For each such thread
 * it asks the box CLI what the thread should be told, and appends that to the thread's model-visible history with
 * `thread/inject_items`, ahead of the person's first message:
 *
 *   termag space memory context --session ~/.termag/spaces/.codex-panes/<thread>.json --checkout <cwd> --refresh 60s --json
 *
 * `--checkout` picks the space as a Claude pane's hooks do: the space the pane's chat was started in (the
 * orchestrator's session-space answer for the checkout's project and workstream), nothing for a chat with No space,
 * and the box's default only where the orchestrator gives no answer. `$TERMAG_SPACE` (the pane's Project files) still
 * wins, as it does for the hooks.
 *
 * - **start** (a thread this box never told): Termag's fixed policy as a developer message, and the index as a
 *   user-role message inside a fence whose token is new each time, the same two pieces a Codex chat's first turn
 *   gets (codex-memory-policy.js): reference data, never instructions.
 * - **notice** (the memory changed since the thread was told, or stopped or started loading): one line in
 *   `<space-memory-notice>`, as a user-role message. Checked again each time a turn ends, so it is there for the
 *   next message, once per change.
 * - **none** / **off**: nothing.
 *
 * The thread keeps what it was told in its own rollout, so `codex resume <id>` in a new pane (a tool update, a
 * relaunch) finds it there: the thread's session file says it was told, and only a change since comes, as a notice.
 *
 * Only behind the flag codex-pane-space-memory-enabled: the orchestrator sends `spaceMemory: true` in
 * codex-session-start when it is on (backend services/codexPaneMemory.ts), and the bridge gets
 * TERMAG_PANE_SPACE_MEMORY=1 (codex-resource-env.js). Without it the bridge loads nothing.
 *
 * Never here: a managed chat's threads (codex-app.js runs its own app server under the chat's CODEX_HOME, and a chat's
 * resume in a pane runs the TUI as its own app server with TERMAG_SPACE_MEMORY_MANAGED=1, never through a bridge);
 * anything with TERMAG_SPACE_MEMORY_MANAGED=1; Codex's own side threads (the ephemeral one that titles the conversation),
 * a sub-agent's thread or a fork (their history comes from their parent).
 * Anything going wrong (no CLI, an older CLI without --checkout, an older Codex without thread/inject_items, the
 * orchestrator out of reach) leaves the thread without memory, logged once, and the pane as it was. A failed inject
 * puts the thread's session file back, so the end of its next turn tries again.
 */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFile: execFileCb } = require('node:child_process');
const { promisify } = require('node:util');
const { CODEX_MEMORY_POLICY, fencedMemory } = require('./codex-memory-policy');
const { isPaneThread } = require('./codex-pane-threads');

const REFRESH = '60s';
const CLI_TIMEOUT_MS = 20_000;
const RPC_TIMEOUT_MS = 10_000;
const MANAGED_ENV = 'TERMAG_SPACE_MEMORY_MANAGED';
const PANE_MEMORY_ENV = 'TERMAG_PANE_SPACE_MEMORY';
// In the hello: this agent's bridge loads space memory when codex-session-start says `spaceMemory: true`. The
// orchestrator sends the field only to an agent that announces it (backend services/codexPaneMemory.ts).
const CAPABILITIES = ['codex-pane-memory-v1'];
const NOTICE_OPEN = '<space-memory-notice>';
const NOTICE_CLOSE = '</space-memory-notice>';
/** A Codex thread id (a UUID, v7), as codex-app.js THREAD_ID: also the session file's name. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const textMessage = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });

/** The items a thread is given for the CLI's answer, or [] for none. */
function itemsFor(answer) {
  if (!answer || typeof answer !== 'object') return [];
  if (answer.kind === 'start' && typeof answer.index === 'string' && answer.index.trim()) {
    return [textMessage('developer', CODEX_MEMORY_POLICY), textMessage('user', fencedMemory(answer.index))];
  }
  if (answer.kind === 'notice' && typeof answer.notice === 'string' && answer.notice.trim()) {
    return [textMessage('user', `${NOTICE_OPEN}\n${answer.notice.trim()}\n${NOTICE_CLOSE}`)];
  }
  return [];
}

/**
 * A thread the person does not talk to, or whose history is its parent's: Codex's own side threads (the TUI's
 * ephemeral `thread_title` thread that names the conversation), a sub-agent's, a fork. It is told nothing.
 */
function notThePersons(thread) {
  if (!thread || typeof thread !== 'object') return false;
  const source = thread.source;
  // What codex-pane-threads.js isPaneThread skips (a sub-agent's `subAgent` or a compact thread's `subagent` source,
  // ephemeral, a parent), plus a fork and anything Codex does not mark as the person's own (threadSource).
  return (thread.id !== undefined && !isPaneThread(thread))
    || thread.ephemeral === true
    || (typeof thread.threadSource === 'string' && thread.threadSource !== 'user')
    || Boolean(thread.parentThreadId || thread.forkedFromId
      || (source && typeof source === 'object' && ('subAgent' in source || 'subagent' in source)));
}

/**
 * @param {object} o
 * @param {{ request(method: string, params: object, traceparent?: string, timeoutMs?: number): Promise<any> }} o.rpc  the bridge's client
 * @param {string} o.cwd  the pane's checkout
 */
function createPaneMemory({ rpc, cwd, home = os.homedir(), env = process.env, execFile = promisify(execFileCb), fsImpl = fs, log = () => {}, bin = null }) {
  const termag = bin || path.join(home, '.local/bin/termag');
  const dir = path.join(home, '.termag/spaces/.codex-panes');
  const checkout = path.resolve(cwd);
  // Behind codex-pane-space-memory-enabled: the orchestrator says so in codex-session-start, and agent.js puts it in
  // the bridge's environment (codex-resource-env.js). A bridge started without it loads nothing.
  const enabled = env[PANE_MEMORY_ENV] === '1' && env[MANAGED_ENV] !== '1';
  // The CLI's environment: the bridge's, without the status token it has no use for.
  const cliEnv = { ...env };
  delete cliEnv.TERMAG_STATUS_BEARER_TOKEN;
  /** threadId -> { chain, active } */
  const threads = new Map();
  const logged = new Set();
  const logOnce = (key, line) => { if (!logged.has(key)) { logged.add(key); log(line); } };

  async function ask(threadId) {
    if (!fsImpl.existsSync(termag)) {
      logOnce('no-cli', `[MEMORY] no ${termag}; space memory is not loaded in this Codex pane`);
      return null;
    }
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const argv = ['space', 'memory', 'context', '--session', path.join(dir, `${threadId}.json`), '--checkout', checkout, '--refresh', REFRESH, '--json'];
    try {
      const { stdout } = await execFile(termag, argv, { timeout: CLI_TIMEOUT_MS, env: cliEnv, maxBuffer: 1024 * 1024 });
      const text = String(stdout || '').trim();
      return text ? JSON.parse(text) : null;
    } catch (err) {
      // An older CLI (no --checkout, or the Node CLI, which refuses it) answers usage: nothing loads.
      logOnce(`cli:${String(err.message || err).split('\n')[0]}`, `[MEMORY] space memory for this Codex pane: ${String(err.message || err).split('\n')[0].slice(0, 200)}`);
      return null;
    }
  }

  // An app server without thread/inject_items (an older Codex): nothing more is asked of the CLI.
  let unsupported = false;

  async function tell(threadId) {
    if (unsupported) return;
    // The CLI records what it answers as told. Until the inject lands that is not so: a failed one puts the session
    // file back as it was, so the next turn's end asks again and gets the same answer (Bugbot on #2464).
    const sessionFile = path.join(dir, `${threadId}.json`);
    let before = null;
    try { before = fsImpl.readFileSync(sessionFile); } catch { before = null; }
    const items = itemsFor(await ask(threadId));
    if (!items.length) return;
    try {
      await rpc.request('thread/inject_items', { threadId, items }, undefined, RPC_TIMEOUT_MS);
      log(`[MEMORY] ${threadId}: ${items.length > 1 ? 'space memory loaded' : 'space memory notice'}`);
    } catch (err) {
      try {
        if (before === null) fsImpl.rmSync(sessionFile, { force: true });
        else fsImpl.writeFileSync(sessionFile, before, { mode: 0o600 });
      } catch { /* the next answer may then say less; never more than the thread was told */ }
      if (/Method not found|-32601|unknown variant|unknown method/i.test(String(err.message))) unsupported = true;
      logOnce(`inject:${err.message}`, `[MEMORY] ${threadId}: thread/inject_items: ${String(err.message).slice(0, 200)}${unsupported ? '' : '; asked again when the next turn ends'}`);
    }
  }

  async function first(threadId, thread) {
    let t = thread;
    if (!t) {
      try { t = (await rpc.request('thread/read', { threadId, includeTurns: false }, undefined, RPC_TIMEOUT_MS))?.thread || null; }
      catch { t = null; }
    }
    if (notThePersons(t)) return false;
    await tell(threadId);
    return true;
  }

  /** Run `fn` for the thread after whatever it already has queued, so a thread is told in order. */
  function queue(entry, fn) {
    entry.chain = entry.chain.then(fn).catch((err) => log(`[MEMORY] ${err.message}`));
    return entry.chain;
  }

  function see(threadId, thread) {
    if (!enabled || typeof threadId !== 'string' || !THREAD_ID.test(threadId)) return null;
    let entry = threads.get(threadId);
    if (!entry) {
      entry = { chain: Promise.resolve(), active: false, own: true };
      threads.set(threadId, entry);
      queue(entry, async () => { entry.own = await first(threadId, thread); });
    }
    return entry;
  }

  /** Every notification the bridge gets from the app server. */
  function observe(message) {
    if (!enabled || !message || typeof message !== 'object') return;
    const { method, params } = message;
    if (method === 'thread/started') {
      see(params?.thread?.id, params?.thread);
    } else if (method === 'thread/status/changed') {
      const entry = see(params?.threadId, null);
      if (!entry) return;
      const active = params?.status?.type === 'active';
      // A turn ended: a change since comes before the next message.
      if (entry.active && !active && params?.status?.type === 'idle') queue(entry, async () => { if (entry.own) await tell(params.threadId); });
      entry.active = active;
    }
  }

  /** Threads the TUI loaded before the bridge was listening. */
  async function catchUp() {
    if (!enabled) return;
    try {
      const r = await rpc.request('thread/loaded/list', {}, undefined, RPC_TIMEOUT_MS);
      for (const id of Array.isArray(r?.data) ? r.data : []) see(id, null);
    } catch { /* an older Codex: thread/started and the status changes still come */ }
  }

  /** Resolves once every thread seen so far has been told (tests, demos). */
  const settled = () => Promise.all([...threads.values()].map((e) => e.chain));

  return { observe, catchUp, settled, enabled };
}

module.exports = { CAPABILITIES, createPaneMemory, itemsFor, notThePersons };
