#!/usr/bin/env node

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const WebSocket = require('ws');
const { CodexStatusTracker } = require('./codex-status-normalizer');
const { commandText } = require('./codex-events');
const { traceparentOf } = require('./trace-context');
const { createPaneMemory } = require('./codex-pane-memory');
const { isPaneThread } = require('./codex-pane-threads');
// Lines on stdout the agent reads (agent/codex-pane.js): the app server
// answers, so the pane's client can be typed; the pane's thread, so a relaunch
// can resume it (agent/codex-pane-threads.js).
const { READY_LINE, THREAD_LINE } = require('./codex-pane');

const STATUS_HELPER = path.join(__dirname, '..', 'deploy', 'termag-status');

function parseArgs(argv) {
  const out = {
    session: null,
    cwd: process.cwd(),
    listenPort: null,
    listenOnly: false,
    model: null,
    approvalPolicy: null,
    mode: null,
    developerInstructions: null,
    prompt: null,
    statusEndpoint: 'http://127.0.0.1:3040/termag/api/status',
    // Prefer the env var (not world-readable via /proc|ps, unlike argv). The
    // --status-bearer-token flag stays for manual/dev use but agent.js passes
    // the token through TERMAG_STATUS_BEARER_TOKEN so it never hits the child's
    // command line on shared hosts.
    statusBearerToken: process.env.TERMAG_STATUS_BEARER_TOKEN || null,
    timeoutMs: null,
    shortDecayMs: 3000,
    verboseServer: false,
    noPost: false,
    exitWithStdin: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--session') out.session = argv[++i];
    else if (arg === '--cwd') out.cwd = argv[++i];
    else if (arg === '--listen-port') out.listenPort = Number(argv[++i]);
    else if (arg === '--listen-only') out.listenOnly = true;
    else if (arg === '--model') out.model = argv[++i];
    else if (arg === '--approval-policy') out.approvalPolicy = argv[++i];
    else if (arg === '--mode') out.mode = argv[++i];
    else if (arg === '--developer-instructions') out.developerInstructions = argv[++i];
    else if (arg === '--prompt') out.prompt = argv[++i];
    else if (arg === '--status-endpoint') out.statusEndpoint = argv[++i];
    else if (arg === '--status-bearer-token') out.statusBearerToken = argv[++i];
    else if (arg === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (arg === '--short-decay-ms') out.shortDecayMs = Number(argv[++i]);
    else if (arg === '--verbose-server') out.verboseServer = true;
    else if (arg === '--no-post') out.noPost = true;
    else if (arg === '--exit-with-stdin') out.exitWithStdin = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return out;
}

function printHelp() {
  console.log(`Usage:
  node codex-status-bridge.js --session alice-demo-agent --cwd /path/to/project
`);
}

function nowIso() {
  return new Date().toISOString();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error('Failed to allocate a free port'));
        else resolve(port);
      });
    });
  });
}

async function connectWebSocket(url, timeoutMs) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        const onOpen = () => {
          cleanup();
          resolve(socket);
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error('WebSocket closed before open'));
        };
        const cleanup = () => {
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
        };
        socket.addEventListener('open', onOpen);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
      });
      return ws;
    } catch (error) {
      lastError = error;
      await wait(250);
    }
  }
  throw lastError || new Error(`Timed out connecting to ${url}`);
}

class RpcClient {
  constructor(ws, onMessage) {
    this.ws = ws;
    this.onMessage = onMessage;
    this.nextId = 1;
    this.pending = new Map();
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      this.onMessage({ kind: 'parse_error', payload: { raw, error: String(error) } });
      return;
    }

    if (message.method && Object.prototype.hasOwnProperty.call(message, 'id')) {
      this.onMessage({ kind: 'server_request', payload: message });
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }

    if (message.method) {
      this.onMessage({ kind: 'notification', payload: message });
    }
  }

  request(method, params, traceparent, timeoutMs) {
    const id = this.nextId++;
    const parent = traceparentOf(traceparent);
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params, ...(parent ? { trace: { traceparent: parent } } : {}) }));
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject };
      if (timeoutMs) {
        // An unanswered read must not wedge the caller forever. A late answer
        // is dropped by id once the pending entry is gone.
        pending.timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof pending.timer.unref === 'function') pending.timer.unref();
      }
      this.pending.set(id, pending);
    });
  }
}

function buildDeveloperInstructions(args) {
  if (args.developerInstructions) return args.developerInstructions;
  if (args.mode) return `<collaboration_mode>${args.mode === 'plan' ? 'Plan' : 'Default'}</collaboration_mode>`;
  return undefined;
}

async function postStatus(endpoint, payload, bearerToken, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`POST ${endpoint} failed with ${res.status}: ${text}`);
  }
}

// A status post that hangs must not hold up the pane (its ready line) or the posts after it.
const STATUS_POST_TIMEOUT_MS = 5000;
// The bridge's last post (not_running) on its way out: the agent gives the
// bridge 6 s to exit (agent/codex-pane.js) and stops its app server meanwhile.
const FINAL_POST_TIMEOUT_MS = 2000;
// How long the last post waits for the one in flight before aborting it.
const FINAL_POST_GRACE_MS = 1500;

/**
 * Posts status snapshots in order and never throws: a status endpoint that
 * errors or hangs (bounded by timeoutMs) costs that one post, logged, never
 * the bridge or the pane's start (Bugbot on #2465). A snapshot is a state,
 * so one that is still waiting when a newer one comes is dropped: a slow
 * endpoint never builds a backlog of a streaming reply's updates. An
 * unchanged snapshot is not posted again; a failed one is not remembered.
 * `final(snapshot)` is the bridge's last word: it drops what is waiting,
 * lets the post in flight finish (aborting it only past a short grace), and
 * posts that one (Devin on #2465).
 */
function createStatusEmitter({ post = postStatus, endpoint, token, enabled = true, timeoutMs = STATUS_POST_TIMEOUT_MS, finalTimeoutMs = FINAL_POST_TIMEOUT_MS, finalGraceMs = FINAL_POST_GRACE_MS, log = (m) => console.warn(m) }) {
  const on = enabled && !!endpoint;
  let lastPosted = null;
  let pending = null;
  let inflight = null;
  let pumping = null;
  let closed = false;

  async function send(snapshot, json, signal) {
    try {
      await post(endpoint, snapshot, token, signal);
      lastPosted = json;
    } catch (error) {
      log(`Codex status post failed: ${error.message}`);
    }
  }

  async function pump() {
    while (pending && !closed) {
      const job = pending;
      pending = null;
      if (job.json !== lastPosted) {
        // One controller for both the timeout and final(): a composite of
        // AbortSignal.timeout holds it only weakly, and it may never fire.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
        inflight = { controller, done: send(job.snapshot, job.json, controller.signal) };
        await inflight.done;
        clearTimeout(timer);
        inflight = null;
      }
      job.resolve();
    }
    // Cleared here, synchronously after the loop's last check, so an emit
    // made by a caller the last resolve woke starts a new pump.
    pumping = null;
  }

  function emit(snapshot) {
    if (!on || closed) return Promise.resolve();
    // The one still waiting is superseded: its caller is done.
    if (pending) pending.resolve();
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    pending = { snapshot, json: JSON.stringify(snapshot), resolve };
    // Marked before the call: a pump with nothing to post (an unchanged
    // snapshot) finishes synchronously, and its own `pumping = null` must
    // not be overwritten by its result afterwards (Devin on #2465).
    if (!pumping) { pumping = true; void pump(); }
    return done;
  }

  emit.final = async (snapshot) => {
    if (closed) return;
    closed = true;
    if (pending) { pending.resolve(); pending = null; }
    if (!on) return;
    // The post in flight gets a moment to finish first: the orchestrator keeps
    // no order of its own, and an aborted request it already read could still
    // land after not_running. Only one that hangs past the grace is aborted.
    if (inflight) {
      const { controller, done } = inflight;
      const settled = await Promise.race([done.then(() => true), new Promise((r) => { const t = setTimeout(() => r(false), finalGraceMs); t.unref?.(); })]);
      if (!settled) { controller.abort(new Error('bridge shutting down')); await done; }
    }
    await send(snapshot, JSON.stringify(snapshot), AbortSignal.timeout(finalTimeoutMs));
  };

  return emit;
}

/** Reuse the pane hooks' classifier. Only the milestone kind and URL leave the box. */
function classifyPrCommand(item) {
  const payload = {
    tool_name: 'Bash',
    tool_input: { command: commandText(item) },
    tool_response: item.aggregatedOutput,
  };
  return new Promise((resolve, reject) => {
    const child = execFile(STATUS_HELPER, ['--classify'], { timeout: 5000 }, (error, stdout) => {
      if (error) return reject(new Error('termag-status could not classify the Codex command'));
      const match = /^(pr_created|pr_merged) (https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+)$/.exec(stdout.trim());
      resolve(match ? { kind: match[1], url: match[2] } : null);
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Run one `gh pr view` and hand back its stdout. */
function ghView(args, options) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout });
    });
  });
}

// The flags `gh pr merge` gives a value to, so their values are not the PR.
const MERGE_VALUE_FLAGS = new Set(['-b', '--body', '-t', '--subject', '-F', '--body-file', '-A', '--author-email', '--match-head-commit', '-R', '--repo']);
const MERGE_COMMAND = /(?:^|[;&|(]|\|\||&&)\s*gh\s+pr\s+merge\b([^;&|]*)/;
const unquote = token => token.replace(/^["']|["']$/g, '');

/**
 * The first genuine heredoc opener on a line, or null. `state.quote` carries
 * an unterminated single or double quote across lines (and `state.frames` the
 * open command substitutions), because shell quotes and substitutions span
 * newlines. The shell rule it models: `<<` is an operator only outside
 * quotes, not backslash-escaped, not a `<<<` here-string (which feeds a string
 * to stdin and reads no body), and not inside an arithmetic expansion
 * (`$(( ... ))` or `(( ... ))`), where `1<<8` is a shift. A `#` at a word start
 * begins a comment, so nothing after it on the line runs; tracking the word
 * keeps an escaped space (`foo\ #bar`) part of the word rather than a
 * separator. Command substitution (`$( ... )` and backticks) runs a nested
 * shell even inside double quotes, so its `<<` is still an operator: the
 * enclosing quote is suspended while the nested context is scanned. `${...}`
 * and `case` patterns are not modelled. The delimiter is the whole shell word
 * (hyphens included) and may be quoted or bare. This is not a full shell
 * parser: arithmetic is tracked by balancing parens only, carried across lines
 * like quotes and frames because an expansion can span newlines too. Returns
 * `{ operator, delimiter }`; the operator decides how the terminator line may
 * be spelled.
 */
function findHeredocOpener(line, state) {
  let quote = state.quote ?? null; // carried across lines: quotes span newlines
  // A fresh line starts a new word, unless a carried quote holds the previous
  // one open.
  let wordStart = quote === null;
  // Paren depth inside an arithmetic expansion, carried across lines in
  // `state` (an alias so the scan below stays readable). `$((` sets it to 2:
  // both parens are open.
  let arithmetic = state.arithmetic ?? 0;
  // Nested shells opened by command substitution: { kind, depth, enterQuote }.
  // A frame entered from a double quote returns to it when it closes. Frames
  // carry across lines in `state`, like quotes, because a substitution can too.
  const frames = state.frames ??= [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (arithmetic > 0) {
      if (c === '\\') { i += 2; continue; }
      if (c === '(') { arithmetic += 1; state.arithmetic = arithmetic; i += 1; continue; }
      if (c === ')') { arithmetic -= 1; state.arithmetic = arithmetic; i += 1; continue; }
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (c === "'") { quote = null; state.quote = null; }
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { quote = null; state.quote = null; i += 1; continue; }
      // Command substitution runs a nested shell even inside double quotes, so
      // suspend the quote and scan its contents as shell.
      if (c === '`') {
        frames.push({ kind: 'backtick', depth: 0, enterQuote: '"' });
        quote = null; state.quote = null; wordStart = true; i += 1; continue;
      }
      if (c === '$' && line[i + 1] === '(' && line[i + 2] !== '(') {
        frames.push({ kind: 'paren', depth: 1, enterQuote: '"' });
        quote = null; state.quote = null; wordStart = true; i += 2; continue;
      }
      i += 1;
      continue;
    }
    if (c === '\\') { wordStart = false; i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; state.quote = c; wordStart = false; i += 1; continue; }
    // A `#` at a word start begins a shell comment: the rest of the line never
    // runs, so no opener or command can follow it. A `#` inside a word (or
    // after an escaped space, which is part of the word) is literal text.
    if (c === '#' && wordStart) return null;
    if (c === '$' && line.startsWith('$((', i)) { arithmetic = 2; state.arithmetic = arithmetic; wordStart = false; i += 3; continue; }
    if (c === '(' && line.startsWith('((', i)) { arithmetic = 2; state.arithmetic = arithmetic; wordStart = false; i += 2; continue; }
    if (c === '<' && line[i + 1] === '<' && line[i - 1] !== '<') {
      let operator = '<<';
      let j = i + 2;
      if (line[j] === '-') { operator = '<<-'; j += 1; }
      if (line[j] === '<') { wordStart = false; i += 1; continue; } // here-string
      while (line[j] === ' ' || line[j] === '\t') j += 1;
      const quoted = line[j] === '"' || line[j] === "'";
      if (quoted) {
        const close = line.indexOf(line[j], j + 1);
        if (close !== -1) return { operator, delimiter: line.slice(j + 1, close) };
      } else {
        const bare = /^[A-Za-z0-9_.-]+/.exec(line.slice(j));
        if (bare) return { operator, delimiter: bare[0] };
      }
      wordStart = false;
      i += 1;
      continue;
    }
    // A nested command substitution closes on its own token and hands control
    // back to the context it was entered from.
    const frame = frames[frames.length - 1];
    if (frame && frame.kind === 'paren') {
      if (c === '(') { frame.depth += 1; wordStart = true; i += 1; continue; }
      if (c === ')') {
        frame.depth -= 1;
        i += 1;
        if (frame.depth === 0) {
          frames.pop();
          quote = frame.enterQuote;
          state.quote = quote;
          wordStart = false;
        }
        continue;
      }
    } else if (frame && c === '`') {
      frames.pop();
      quote = frame.enterQuote;
      state.quote = quote;
      wordStart = false;
      i += 1;
      continue;
    }
    if (c === '`') {
      frames.push({ kind: 'backtick', depth: 0, enterQuote: null });
      wordStart = true;
      i += 1;
      continue;
    }
    // Whitespace and the metacharacters that end a token start a new word;
    // anything else continues the current one.
    if (c === ' ' || c === '\t' || c === ';' || c === '&' || c === '|' || c === '(') {
      wordStart = true;
      i += 1;
      continue;
    }
    wordStart = false;
    i += 1;
  }
  return null;
}

/**
 * Drop heredoc bodies from a shell command, keeping the line that carries the
 * operator (so `gh pr create --body-file - <<'EOF'` still counts). This is the
 * same rule the shared classifier applies: a merge spelled out inside a file
 * being written is documentation, not a command that ran. Only reached when a
 * command names `gh`, so the bridge never guesses at shell syntax on its own.
 */
function stripHeredocs(command) {
  const lines = String(command ?? '').split('\n');
  const kept = [];
  // Unterminated quotes, open command substitutions and arithmetic expansions
  // carry from line to line; a heredoc body does not.
  const state = { quote: null, frames: [], arithmetic: 0 };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const opener = findHeredocOpener(line, state);
    if (!opener) {
      kept.push(line);
      continue;
    }
    // The line carrying the operator is kept, so a command that feeds the
    // heredoc still counts.
    kept.push(line);
    const terminator = opener.delimiter;
    // `<<-` strips leading TABS before its terminator; a plain `<<` needs the
    // word alone on the line, so an indented look-alike is body text, not the
    // end of it.
    const stripsTabs = opener.operator.endsWith('-');
    let end = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = stripsTabs ? lines[j].replace(/^\t+/, '') : lines[j];
      if (candidate === terminator) { end = j; break; }
    }
    // No terminator: the shell feeds every line that follows to the command
    // instead of running it, so the rest is body text — never a command.
    if (end === -1) break;
    i = end;
    // Body lines are literal text, not shell, so they never change the
    // scanning state. A substitution or quote the opener line sat inside stays
    // open across the body: leave `state` exactly as the opener found it, or
    // the closer after the terminator would be misread as a new open.
  }
  return kept.join('\n');
}

/**
 * What `gh pr view` needs to name the PR a `gh pr merge` command took: its one
 * positional argument (a number, URL or branch; none means the current branch,
 * merge's own default) and `--repo`, when the command named another one.
 */
function mergeTarget(command) {
  const match = MERGE_COMMAND.exec(command);
  if (!match) return null;
  const tokens = match[1].match(/"[^"]*"|'[^']*'|\S+/g) || [];
  let selector = null;
  let repo = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = unquote(tokens[i]);
    if (MERGE_VALUE_FLAGS.has(token)) {
      const value = unquote(tokens[i + 1] ?? '');
      if (token === '-R' || token === '--repo') repo = value;
      i += 1;
      continue;
    }
    const assigned = /^(?:-R|--repo)=(.+)$/.exec(token);
    if (assigned) { repo = assigned[1]; continue; }
    if (token.startsWith('-')) continue;
    if (selector === null) selector = token;
  }
  return { selector, repo };
}

// A `cd <dir> &&` (or `;`) chain ahead of the merge; the item's cwd is where
// the shell started, not where gh ran.
const LEADING_CD = /^\s*cd[ \t]+(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))[ \t]*(?:&&|;)[ \t]*/;

/**
 * The directory the command ran gh from: its cwd after any leading `cd` chain.
 * A `cd` naming a variable, substitution, glob or `cd -` moved it somewhere
 * only the shell knew, so the last directory the command named is used and the
 * rest is left for the lookup to fail on rather than guess.
 */
function effectiveCwd(command, start) {
  let cwd = start;
  let rest = command;
  for (;;) {
    const match = LEADING_CD.exec(rest);
    if (!match) break;
    rest = rest.slice(match[0].length);
    const dir = match[1] ?? match[2] ?? match[3];
    if (!dir || dir === '-' || dir === '--' || dir.startsWith('-') || /[$`*?]/.test(dir)) break;
    const home = /^~(?:\/|$)/.test(dir) ? os.homedir() : null;
    cwd = path.resolve(cwd ?? process.cwd(), home ? home + dir.slice(1) : dir);
  }
  return cwd;
}

/**
 * gh prints `pr merge`'s success line only when stdout is a TTY (its infof's
 * isTerminal gate), so Codex's shell tool, which has none, sees nothing at all
 * from a merge that worked. The PR's own state is the confirmation that needs
 * no terminal: view the PR the command took, in the directory it cd'd into,
 * and count only MERGED. A queued --auto merge is still OPEN, and a PR someone
 * else merged says "was already merged" in the output, which is not this
 * call's milestone.
 */
async function mergedPrUrl(item, view = ghView) {
  if (/already merged/i.test(item.aggregatedOutput || '')) return null;
  // A merge printed inside a heredoc body is a file being written, not a call.
  const command = stripHeredocs(commandText(item));
  const target = mergeTarget(command);
  if (!target) return null;
  const args = [
    'pr', 'view',
    ...(target.selector ? [target.selector] : []),
    ...(target.repo ? ['--repo', target.repo] : []),
    '--json', 'state,url',
  ];
  try {
    const { stdout } = await view(args, { cwd: effectiveCwd(command, item.cwd), timeout: 10000 });
    const { state, url } = JSON.parse(stdout);
    if (state !== 'MERGED' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/.test(url)) return null;
    return { kind: 'pr_merged', url };
  } catch {
    return null;
  }
}

// The list read is captured when the idle arrives, so its turn is among the
// newest then; a few more means a read the app server answers after a short
// burst of later turns still reaches back to the one this idle means.
const TURNS_LIST_LIMIT = 10;
// A read that is never answered would otherwise wedge this thread's milestones
// forever. It rejects, the window is put back, and the next idle reads again.
const TURN_READ_TIMEOUT_MS = 15_000;
// Turns already posted, so overlapping captures cannot post one twice. Only a
// still-open window can name a recent turn, so the oldest id is dropped first.
const SETTLED_TURN_LIMIT = 64;

function markSettled(thread, id) {
  thread.settled.add(id);
  if (thread.settled.size > SETTLED_TURN_LIMIT) {
    thread.settled.delete(thread.settled.values().next().value);
  }
}

/**
 * What the turn still owes: the milestones the classifier settled, posted in
 * order, with each one taken off only after it posted. A turn is done when the
 * list is empty; until then it stays here and is posted before any other turn.
 */
async function postOwed(thread, report) {
  while (thread.owed.milestones.length > 0) {
    await report(thread.owed.milestones[0]);
    thread.owed.milestones.shift();
  }
  markSettled(thread, thread.owed.id);
  thread.owed = null;
}

/**
 * The milestones of the oldest completed turn in this idle's window. The page
 * is read when the idle arrives; selecting from it runs inside the serialized
 * task, so a turn an earlier idle already posted is settled by then and this
 * idle picks the next still-unsettled turn instead of selecting it twice.
 */
async function owedTurn(page, activeSince, thread, verifyMerged) {
  const result = await page;
  const completed = (Array.isArray(result?.data) ? result.data : [])
    .filter(candidate => typeof candidate.completedAt === 'number'
      && candidate.completedAt >= activeSince
      && !thread.settled.has(candidate.id)
      && candidate.id !== thread.owed?.id);
  // Oldest, not newest: this idle's turn is the first to finish after its
  // window opened, so an early page still names it rather than a later turn
  // that finished meanwhile. A settled or already-owed turn is skipped.
  const turn = completed.sort((a, b) => a.completedAt - b.completedAt)[0];
  if (!turn) return null;
  const milestones = [];
  for (const item of turn.items) {
    // A heredoc body is a file being written, not a command that ran.
    if (item.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0
        || !/\bgh\b|termag-pr-create/.test(stripHeredocs(commandText(item)))) continue;
    // A merge that worked under a non-TTY shell prints nothing (mergedPrUrl),
    // so an empty output is not a reason to skip it; every other kind needs
    // its output as the evidence.
    const milestone = (item.aggregatedOutput ? await classifyPrCommand(item) : null) ?? await verifyMerged(item);
    if (milestone) milestones.push(milestone);
  }
  return { id: turn.id, milestones };
}

/** The pane's connection owns the turn. The bridge only gets its thread status changes. */
function trackPrMilestones(rpc, report, { verifyMerged = mergedPrUrl } = {}) {
  const threads = new Map();
  // Idles are fire-and-forget notifications, so a second can arrive while the
  // first is still reading or posting the turn it owes. Run each thread's idle
  // work one at a time: the second then sees the settled `owed`/`settled`
  // instead of draining the same list, which duplicates a post and drops the rest.
  const serialize = (state, task) => {
    const previous = state.inflight ?? Promise.resolve();
    const run = previous.then(task, task);
    state.inflight = run.then(() => {}, () => {});
    return run;
  };
  return async ({ method, params }) => {
    if (method === 'thread/closed') threads.delete(params?.threadId);
    if (method !== 'thread/status/changed' || typeof params?.threadId !== 'string') return;
    const { threadId, status } = params;
    const thread = threads.get(threadId);
    if (status?.type === 'active') {
      const state = thread ?? { activeSince: null, owed: null, settled: new Set() };
      state.activeSince ??= Math.floor(Date.now() / 1000);
      threads.set(threadId, state);
      return;
    }
    if (!thread) return;
    const activeSince = thread.activeSince;
    if (status?.type !== 'idle') {
      thread.activeSince = null;
      return;
    }
    // Clear the window before the reads so a second idle in the same one does
    // not settle the turn twice. Both the window and the owed turn are put
    // back on failure: the owed turn is the one that failed, so a newer turn
    // finishing first can never take its place.
    thread.activeSince = null;
    if (activeSince == null && !thread.owed) return;
    // Read this idle's page now, before waiting behind an earlier turn's merge
    // verification. By the time that queue drained, later turns could have
    // finished, and a read taken then would name one of them instead and never
    // report this turn's PR. Selection stays in the task below: there a turn an
    // earlier idle captured is already settled, so this idle takes the next
    // still-unsettled turn in its window rather than selecting it twice and
    // having the duplicate dropped. Only `owed` and posting stay serialized.
    const page = activeSince != null
      ? rpc.request(
        'thread/turns/list',
        { threadId, limit: TURNS_LIST_LIMIT, itemsView: 'full' },
        undefined,
        TURN_READ_TIMEOUT_MS,
      )
      : null;
    // It is awaited in the task below; keep a quick rejection from surfacing as
    // unhandled while the posting queue is still busy.
    if (page) page.catch(() => {});
    return serialize(thread, async () => {
      try {
        if (thread.owed) await postOwed(thread, report);
        if (page) {
          let turn = await owedTurn(page, activeSince, thread, verifyMerged);
          if (turn && thread.settled.has(turn.id)) {
            // Another task settled this turn while this one waited: this idle
            // still means the next still-unsettled turn in its window, so
            // select again from the same page instead of dropping it.
            turn = await owedTurn(page, activeSince, thread, verifyMerged);
          }
          if (turn) {
            thread.owed = turn;
            await postOwed(thread, report);
          }
        }
      } catch (error) {
        if (thread.activeSince == null && activeSince != null) thread.activeSince = activeSince;
        throw error;
      }
    });
  };
}

/**
 * The pane's own thread, as this server's notifications show it: one the
 * pane's client started (thread/started) or one that wakes without having
 * started here (thread/status/changed after a `codex resume`, a /resume in the
 * TUI), read once with thread/read. Sub-agent and ephemeral threads are never
 * the pane's (isPaneThread). `onThread` hears each change of the pane's thread.
 */
function trackPaneThread(rpc, onThread) {
  let current = null;
  const others = new Set();
  const reading = new Set();
  const take = (thread) => {
    if (!isPaneThread(thread)) { if (thread?.id) others.add(thread.id); return; }
    if (thread.id === current) return;
    current = thread.id;
    onThread({ threadId: thread.id, cwd: typeof thread.cwd === 'string' ? thread.cwd : null });
  };
  return async ({ method, params }) => {
    if (method === 'thread/started') { take(params?.thread); return; }
    if (method !== 'thread/status/changed') return;
    const threadId = params?.threadId;
    if (typeof threadId !== 'string' || threadId === current || others.has(threadId) || reading.has(threadId)) return;
    reading.add(threadId);
    try {
      const resp = await rpc.request('thread/read', { threadId, includeTurns: false }, undefined, 10_000);
      take(resp?.thread);
    } finally {
      reading.delete(threadId);
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.session) {
    throw new Error('--session is required');
  }

  const tracker = new CodexStatusTracker(args.session, { shortDecayMs: args.shortDecayMs });
  let shuttingDown = false;
  // Until the bridge is up (its shutdown below takes over), an agent that goes
  // away, or a stop, still takes the app server down: the lifeline is watched
  // from the start, not once the server answers (Devin on #2465).
  let server = null;
  let stopping = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (server && server.exitCode === null && server.signalCode === null) {
      try { server.kill('SIGTERM'); } catch {}
      const t = setTimeout(() => { try { server.kill('SIGKILL'); } catch {} process.exit(1); }, 3000);
      server.once('exit', () => { clearTimeout(t); process.exit(reason === 'SIGTERM' || reason === 'SIGINT' ? 0 : 1); });
    } else {
      process.exit(reason === 'SIGTERM' || reason === 'SIGINT' ? 0 : 1);
    }
  };
  process.on('SIGINT', () => stopping('SIGINT'));
  process.on('SIGTERM', () => stopping('SIGTERM'));
  // The agent that started this bridge holds the other end of its stdin and
  // stdout. When the agent goes away by any means (a crash, a SIGKILL, a
  // systemd stop with KillMode=process), stdin closes and the bridge stops
  // its app server with it, so a restarted agent never finds a second server
  // on the pane's thread (Bugbot on #2465). A stdout write after that is not
  // an error worth dying for.
  process.stdout.on('error', () => {});
  if (args.exitWithStdin) {
    process.stdin.on('error', () => {});
    process.stdin.on('close', () => stopping('agent gone'));
    process.stdin.resume();
  }
  const port = Number.isFinite(args.listenPort) && args.listenPort > 0 ? args.listenPort : await getFreePort();
  const url = `ws://127.0.0.1:${port}`;
  const env = { ...process.env };
  const traceparent = env.TERMAG_TRACEPARENT;
  // A launch parent belongs to the bridge's launch RPCs, not every future request on the app server.
  delete env.TERMAG_TRACEPARENT;
  delete env.TRACEPARENT;
  delete env.TRACESTATE;

  // The app server is where Codex works and exports from, so it starts with
  // termag's telemetry (deploy/termag-agent-otel),
  // which runs it unchanged when the box has none. The TUI in the pane is a
  // --remote client of it. The environment is this process's, which agent.js
  // gave TERMAG_PROJECT / TERMAG_WORKSTREAM from the codex-session-start RPC;
  // termag-agent-otel reads the pair onto the resource.
  const otel = path.join(__dirname, '..', 'deploy', 'termag-agent-otel');
  const appServer = ['app-server', '--listen', url];
  const [command, commandArgs] = fs.existsSync(otel)
    ? [otel, ['codex', '--', 'codex', ...appServer]]
    : ['codex', appServer];
  server = spawn(command, commandArgs, {
    cwd: args.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.setEncoding('utf8');
  server.stderr.setEncoding('utf8');
  server.stdout.on('data', (chunk) => { if (args.verboseServer) process.stdout.write(`[server stdout] ${chunk}`); });
  server.stderr.on('data', (chunk) => { if (args.verboseServer) process.stderr.write(`[server stderr] ${chunk}`); });

  let serverExited = false;
  server.on('exit', () => { serverExited = true; });
  let ws;
  try {
    ws = await connectWebSocket(url, 15000);
  } catch (error) {
    // Never leave an app server behind that no pane will ever reach.
    try { server.kill('SIGTERM'); } catch {}
    throw error;
  }
  const emitSnapshot = createStatusEmitter({ endpoint: args.statusEndpoint, token: args.statusBearerToken, enabled: !args.noPost });

  const reportMilestones = !args.noPost && args.statusEndpoint;
  // A pane's threads get the space's memory (codex-pane-memory.js). Not a bridge that starts its own thread.
  let paneMemory = null;
  const rpc = new RpcClient(ws, async (message) => {
    if (message.kind === 'notification') {
      if (paneMemory) paneMemory.observe(message.payload);
      void observePaneThread(message.payload).catch(error => {
        console.warn(`Codex pane thread: ${error.message}`);
      });
      const snapshot = tracker.ingestNotification(message.payload);
      if (reportMilestones) {
        void observeMilestones(message.payload).catch(error => {
          console.warn(`Codex PR milestone: ${error.message}`);
        });
      }
      await emitSnapshot(snapshot);
    } else if (message.kind === 'server_request') {
      const snapshot = tracker.ingestServerRequest(message.payload);
      await emitSnapshot(snapshot);
    }
  });
  const observeMilestones = trackPrMilestones(rpc, milestone => postStatus(
    `${args.statusEndpoint.replace(/\/$/, '')}/milestone`,
    { session: args.session, ...milestone },
    args.statusBearerToken,
    AbortSignal.timeout(5000),
  ));
  const observePaneThread = trackPaneThread(rpc, (thread) => {
    process.stdout.write(`${THREAD_LINE} ${JSON.stringify(thread)}\n`);
  });
  ws.addEventListener('message', (event) => rpc.handleMessage(String(event.data)));

  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // The last status and the app server's stop run side by side: neither
    // waits behind a slow status endpoint (Devin on #2465). The agent waits
    // for this process to exit, so not_running still lands before a
    // replacement bridge's first status.
    const final = emitSnapshot.final(tracker.markNotRunning(`Bridge shutdown: ${reason}`)).catch(() => {});
    try { ws.close(); } catch {}
    if (!serverExited) {
      try { server.kill('SIGTERM'); } catch {}
      // The app server holds the pane's thread; the agent waits for this
      // process to exit before a relaunch resumes it under a new one.
      const exited = await Promise.race([
        new Promise((resolve) => server.once('exit', () => resolve(true))),
        wait(4000).then(() => false),
      ]);
      if (!exited) { try { server.kill('SIGKILL'); } catch {} }
    }
    await final;
    process.exit(reason === 'SIGTERM' || reason === 'SIGINT' || reason === 'timeout' ? 0 : 1);
  };

  // From here a stop, or the agent going away, posts not_running first.
  stopping = (reason) => { void shutdown(reason); };
  // The pane's client exits with its server, so a bridge whose server or
  // connection is gone serves nothing: it says so and exits, and the agent
  // drops it, instead of idling with a stale status for ever.
  server.on('exit', (code, signal) => { void shutdown(`app server exited (${signal || code})`); });
  ws.addEventListener('close', () => { void shutdown('app server connection closed'); });

  await rpc.request('initialize', {
    clientInfo: { name: 'termag-codex-bridge', version: '0.1.0' },
    capabilities: { experimentalApi: true },
  }, traceparent);

  if (args.listenOnly) {
    // Before READY_LINE, so it sees the TUI's first thread; catchUp covers one already loaded.
    // stderr: the agent logs the bridge's stderr; its stdout carries the agent's own lines.
    paneMemory = createPaneMemory({ rpc, cwd: args.cwd, log: (line) => console.error(line) });
    void paneMemory.catchUp();
  }
  // Ready as soon as the app server answers: the pane's client is typed on
  // this line, so it never waits on the status endpoint (Bugbot on #2465).
  process.stdout.write(`${READY_LINE}\n`);
  void emitSnapshot(tracker.markReady());

  if (!args.listenOnly) {
    const threadParams = {
      cwd: path.resolve(args.cwd),
      ephemeral: true,
    };
    if (args.model) threadParams.model = args.model;
    if (args.approvalPolicy) threadParams.approvalPolicy = args.approvalPolicy;
    const developerInstructions = buildDeveloperInstructions(args);
    if (developerInstructions) threadParams.developerInstructions = developerInstructions;

    const threadResp = await rpc.request('thread/start', threadParams, traceparent);

    if (args.prompt) {
      const turnParams = {
        threadId: threadResp.thread.id,
        input: [{ type: 'text', text: args.prompt }],
      };
      if (args.model) turnParams.model = args.model;
      if (args.approvalPolicy) turnParams.approvalPolicy = args.approvalPolicy;
      await rpc.request('turn/start', turnParams, traceparent);
    }
  }

  if (args.timeoutMs) {
    setTimeout(() => { void shutdown('timeout'); }, args.timeoutMs);
  }

  while (!shuttingDown) {
    await wait(1000);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || String(error));
    process.exitCode = 1;
  });
}

module.exports = { RpcClient, trackPrMilestones, trackPaneThread, createStatusEmitter, mergedPrUrl, effectiveCwd, READY_LINE, THREAD_LINE };
