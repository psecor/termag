'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

/**
 * argv builders for the tmux commands the agent runs on behalf of the backend.
 *
 * Every builder returns an ARRAY for child_process.execFile('tmux', argv):
 * no shell is involved, so the text typed into a pane arrives byte-for-byte.
 * The previous implementation built a shell string and single-quote-escaped
 * the text twice, which turned every `'` into the four characters `'\''`
 * (MetaTerm send_keys, Slack /t and the launch commands all went through it).
 *
 * `--` ends tmux option parsing so text starting with `-` is typed, not
 * parsed as a flag (verified on tmux 3.4: `send-keys -l -- '-x'` types `-x`).
 */

/**
 * tmux resolves `-t name` by exact match first, then by UNIQUE PREFIX, so
 * `-t u-x-1` happily hits the only session `u-x-10`. `=name` means exact
 * match only, and it is a SESSION target: has-session and kill-session take
 * it as is, but window and pane commands (set-option -w, send-keys,
 * list-panes, capture-pane) need the session qualified with a trailing
 * colon, `=name:`, or they answer "no such window" / "can't find pane"
 * (verified on tmux 3.2a and 3.7b). Callers that generate names (the Claude
 * runner spawn) pass exact: true; the historical callers keep prefix
 * semantics unchanged.
 */
function tmuxSessionTarget(sessionName, exact = false) {
  return exact ? `=${sessionName}` : sessionName;
}
function tmuxPaneTarget(sessionName, exact = false) {
  return exact ? `=${sessionName}:` : sessionName;
}

/**
 * Variables a new session carries from the agent's own environment (`-e`).
 * A pane normally inherits the tmux SERVER's environment, which is whatever
 * the agent had when it first spawned the server. termag-agent.service sets
 * TERMAG_BOX=1 for webapp's boot telemetry, but KillMode=process keeps the
 * server alive across an agent restart, and tmux does not refresh a server's
 * environment from later clients, so a box that picked the unit up without a
 * reboot would keep creating sessions without it. `-e` sets the variable on
 * the session itself, which its panes and command inherit, on a fresh server
 * and a surviving one alike (verified on tmux 3.4; `-e` exists since 3.2).
 * CLAUDE_CODE_SHELL and BASH_ENV come from the same unit for the same reason:
 * they make Claude Code's Bash tool run bash, not the owner's zsh (gotcha
 * agent-bash-tool-shell), and a pane on a surviving server would miss them.
 */
const SESSION_ENV = ['TERMAG_BOX', 'CLAUDE_CODE_SHELL', 'BASH_ENV'];

/**
 * Variables every login-shell pane gets, whatever the agent's environment.
 * Boxes bake Oh My Zsh at its default update mode, `prompt`: once its 13 days
 * are up, every new shell asks "Would you like to update? [Y/n]" and reads ONE
 * key, so the first character the backend typed into a new pane went to that
 * question. A clone line lost its leading `{` and failed to parse, and
 * `claude …` would arrive as `laude …`. Any answer but `n` asks again in the
 * next shell. DISABLE_AUTO_UPDATE=true is the old-style setting Oh My Zsh
 * still honours when no `zstyle ':omz:update' mode` is set, so an owner's own
 * choice in ~/.zshrc wins (verified with zsh 5.9 and Oh My Zsh of 2026-10-06:
 * the prompt is gone and the first key reaches the line editor).
 */
const SHELL_PANE_ENV = { DISABLE_AUTO_UPDATE: 'true' };

/**
 * `new-session` for tmux-create. Without `command` the pane runs the user's
 * login shell, as every project pane does, with SHELL_PANE_ENV. With it (an
 * argv array, two or more elements) tmux execs that program directly, no shell
 * in between, so the session lives exactly as long as the program: the Claude
 * runner's session ends when the runner does (verified on tmux 3.4: the
 * arguments arrive verbatim, `.` included, and the session is gone once the
 * command exits). `env` is the agent's environment (process.env at the call
 * site); the SESSION_ENV variables present in it ride along as `-e KEY=VALUE`.
 */
function newSessionArgv(sessionName, cwd, command = null, env = {}) {
  const argv = ['new-session', '-d', '-s', sessionName, '-c', cwd, '-x', '120', '-y', '30'];
  for (const key of SESSION_ENV) {
    if (env[key] !== undefined && env[key] !== '') argv.push('-e', `${key}=${env[key]}`);
  }
  if (command) argv.push('--', ...command);
  else for (const [key, value] of Object.entries(SHELL_PANE_ENV)) argv.push('-e', `${key}=${value}`);
  return argv;
}

/**
 * The options tmux-create sets on a new session, as argv arrays. set-option's
 * -t is a PANE target even for session options like history-limit, so both
 * need `=name:`: a bare `=name` answers "no such session" (tmux 3.5a).
 */
function newSessionOptionArgvs(sessionName) {
  const target = tmuxPaneTarget(sessionName, true);
  return [
    windowSizeOptionArgv(sessionName),
    ['set-option', '-t', target, 'history-limit', '10000'],
  ];
}

/**
 * `window-size latest`: the window takes the size of the client used last.
 * Sessions used to get `largest`, which kept it at the widest attached client,
 * so every narrower one (a terminal beside a browser tab, or any client beside
 * an ssh attach left behind by a dropped connection) saw it clipped, with
 * Claude's lines unwrapped. terminal-attach sets it again so those sessions
 * change too.
 */
function windowSizeOptionArgv(sessionName) {
  return ['set-option', '-t', tmuxPaneTarget(sessionName, true), '-w', 'window-size', 'latest'];
}

/**
 * `attach-session` for terminal-attach. The backend sends only a name it
 * rebuilt for the project (backend services/sessionAccess.ts,
 * terminalSessionAccess); `=` stops tmux from reading it as a prefix or an
 * fnmatch pattern all the same, so `u-p-secret?ctrl` never attaches
 * `u-p-secret-ctrl` (verified on tmux 3.4). attach-session's -t is a SESSION
 * target: the bare `=name` form.
 */
function attachSessionArgv(sessionName) {
  return ['attach-session', '-t', tmuxSessionTarget(sessionName, true)];
}

/** The terminal's mouse toggle. `mouse` is a session option, set through a pane target like newSessionOptionArgvs. */
function mouseOptionArgv(sessionName, enabled) {
  return ['set-option', '-t', tmuxPaneTarget(sessionName, true), 'mouse', enabled ? 'on' : 'off'];
}

/**
 * `keys` typed into `sessionName`. literal=true → `-l` (text is text, even
 * "C-c"); literal=false → tmux key-name parsing (the historical default that
 * Slack /t and the agent launch rely on). When `withEnter` is set in literal
 * mode Enter must be a separate invocation because `-l` applies to every
 * argument; in key-name mode it rides along in the same call.
 */
function sendKeysArgv(sessionName, keys, { literal = false, withEnter = false, exact = false } = {}) {
  const argv = ['send-keys', '-t', tmuxPaneTarget(sessionName, exact)];
  if (literal) argv.push('-l');
  argv.push('--', keys);
  if (withEnter && !literal) argv.push('Enter');
  return argv;
}

function enterArgv(sessionName, exact = false) {
  return ['send-keys', '-t', tmuxPaneTarget(sessionName, exact), 'Enter'];
}

/**
 * `pipe-pane -o`: append every byte the pane emits to `file`. The one argv
 * that carries a shell command — tmux runs it with sh; the path comes from
 * pane-history.js, sanitized and single-quoted. `-o` arms only when no pipe
 * is active, so arming again (every tmux-create, every agent restart) is a
 * no-op rather than a second pipe doubling the log.
 */
function pipePaneArgv(sessionName, file) {
  return ['pipe-pane', '-o', '-t', sessionName, `cat >> '${file}'`];
}

/**
 * One pane from `tmux list-panes -F '#{pane_dead} #{pane_current_command}'`.
 * pane_dead is 1 when that process has exited and tmux is still showing the
 * pane; the command name can still be the program that left. A line with no
 * dead flag (an older format, the command alone) is a live pane.
 */
function parseForeground(text) {
  const line = String(text ?? '').split('\n')[0] ?? '';
  const marked = /^([01]) (.*)$/.exec(line);
  if (!marked) {
    const cmd = line.trim();
    return { cmd: cmd || null, dead: false };
  }
  const cmd = marked[2].trim();
  return { cmd: cmd || null, dead: marked[1] === '1' };
}

/** Process names tmux reports for a Node runtime, whose real command line only `ps` can say. */
const NODE_COMMANDS = new Set(['node', 'nodejs']);

/** Whether tmux's foreground name is a Node runtime (an npm launcher reports `node`). */
function isNodeProcess(cmd) {
  return typeof cmd === 'string' && NODE_COMMANDS.has(cmd.trim().toLowerCase());
}

/** `tmux display-message` for the pane's own process id. */
function panePidArgv(sessionName) {
  return ['display-message', '-p', '-t', tmuxPaneTarget(sessionName, true), '#{pane_pid}'];
}

/** `ps -o tpgid=` for a process: its terminal's foreground process group, which tmux names. */
function tpgidArgv(pid) {
  return ['-o', 'tpgid=', '-p', String(pid)];
}

/** `ps -o args=` for a process: its full command line, argv included. */
function processArgsArgv(pid) {
  return ['-o', 'args=', '-p', String(pid)];
}

/** A positive pid from tmux or ps output, or null. */
function parsePid(text) {
  const m = /^\s*(\d+)\s*$/.exec(String(text ?? ''));
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

/**
 * The program name one argument names: its basename, lowercased, without a
 * leading login-shell `-`. The argument is taken whole — an argv entry, or a
 * path — so a path with spaces in it keeps its name (the orchestrator's
 * foregroundBase reads a command line, where the boundary is already lost).
 */
function commandBase(token) {
  const value = String(token ?? '').trim();
  const base = (value.split('/').pop() || value).replace(/^-+/, '');
  return base.toLowerCase();
}

/** Whether a token names a Node runtime (`/usr/bin/node`, `nodejs`). */
function isNodeCommandName(token) {
  return NODE_COMMANDS.has(commandBase(token));
}

/** Node options that take their value as the next argument (`-r ./hook.js`), so that value is not the script. */
const NODE_OPTIONS_WITH_VALUE = new Set([
  '-r', '--require', '--loader', '--experimental-loader', '--import', '--inspect-port',
  '--inspect-publish-uid', '--icu-data-dir', '--openssl-config', '--max-old-space-size',
  '--max-semi-space-size', '--stack-trace-limit', '--title', '--heapsnapshot-signal',
  '--diagnostic-dir', '--redirect-warnings', '--report-dir', '--report-filename',
  '--report-signal', '--trace-event-file-pattern', '--v8-pool-size',
]);

/** Node options that run code with no script file (`-e '…'`, `-p '…'`). */
const NODE_EVAL_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);

/**
 * The entry script of a Node command line (argv, executable included), or
 * null when there is none (`-e`, `-` on stdin, options only). `node server.js
 * --provider codex` is server.js: an argument that merely names `codex` is
 * not the script. Node's own options before the script are skipped, and
 * those that take a separate value take it with them.
 */
function nodeEntryScript(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') return argv[i + 1] || null;
    if (!token.startsWith('-') || token === '-') return token === '-' ? null : token;
    const name = token.split('=')[0];
    if (NODE_EVAL_OPTIONS.has(name)) return null;
    if (!token.includes('=') && NODE_OPTIONS_WITH_VALUE.has(token)) i += 1;
  }
  return null;
}

/** Whether a path (or an npm `codex` bin link) names the Codex launcher. */
function isCodexScriptPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const base = commandBase(p);
  return base === 'codex' || base === 'codex.js' || /(^|\/)@openai\/codex(\/|$)/.test(p);
}

/**
 * Whether Node is running Codex. The entry script decides, and its resolved
 * path too: npm installs `bin/codex.js`, and the `codex` on PATH is a symlink
 * to it, so following the link finds the @openai/codex package even when the
 * link is named something else. A relative script is not resolved (the pane's
 * cwd is not ours to assume); the entry-script name alone is enough there.
 */
function isCodexScript(script, realpath = fs.realpathSync) {
  if (!isCodexScriptPath(script)) {
    if (typeof script !== 'string' || !script || !path.isAbsolute(script)) return false;
    try { return isCodexScriptPath(realpath(script)); } catch { return false; }
  }
  return true;
}

/**
 * A process's argv as the OS recorded it, one entry per argument: Linux's
 * /proc/<pid>/cmdline is NUL-separated, so a path with a space in it stays
 * one entry (`ps -o args=` joins them, and the boundary is then lost). Null
 * when it cannot be read — another platform, a gone process, no permission —
 * which callers must read as ambiguous, not as "not Codex".
 */
function processArgv(pid, { readFile = fs.readFileSync } = {}) {
  try {
    const argv = String(readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    while (argv.length && argv[argv.length - 1] === '') argv.pop();
    return argv.length ? argv : null;
  } catch {
    return null;
  }
}

/**
 * The command line behind a Node foreground, when tmux can only name it
 * `node`. tmux's pane_current_command is the executable's name, and npm's
 * launcher (`bin/codex.js`) execs Node, so a Codex started from npm reads
 * `node` while its native child runs. The terminal's foreground process group
 * is what tmux names (ps tpgid of the pane's own process), and its argv says
 * which program it runs.
 *
 * Returns `{ cmd }`: the resolved line when the lookup worked, else the name
 * it was given. For a Node line it also returns `codex`, the classification
 * the orchestrator acts on (agent.js hands it on): true when the entry script
 * is Codex's launcher, false when it is any other Node job. The classification
 * is read from argv, where a path with spaces is one entry; when argv cannot
 * be read, `ps`'s flat line can split such a path, so there is no
 * classification rather than a wrong "not Codex". A failed lookup has none
 * either: a probe never fails a launch.
 */
async function foregroundCommandLine(sessionName, cmd, { execFile: run = execFileAsync, realpath = fs.realpathSync, readArgv = processArgv } = {}) {
  if (!isNodeProcess(cmd)) return { cmd };
  try {
    const { stdout: pidOut } = await run('tmux', panePidArgv(sessionName));
    const panePid = parsePid(pidOut);
    if (!panePid) return { cmd };
    const { stdout: tpgidOut } = await run('ps', tpgidArgv(panePid));
    const fgPid = parsePid(tpgidOut);
    // The pane's own group means no foreground job (the shell itself).
    if (!fgPid || fgPid === panePid) return { cmd };
    const { stdout: argsOut } = await run('ps', processArgsArgv(fgPid));
    const line = String(argsOut).trim();
    if (!line) return { cmd };
    let argv = null;
    try { argv = readArgv(fgPid); } catch { argv = null; }
    if (!Array.isArray(argv) || argv.length === 0) {
      // ps's line has no argument boundaries. A leading `codex` is still
      // unambiguous; anything else might be a spaced path, so say nothing.
      return commandBase(String(line).split(/\s+/)[0]) === 'codex' ? { cmd: line, codex: true } : { cmd: line };
    }
    if (commandBase(argv[0]) === 'codex') return { cmd: line, codex: true };
    if (!isNodeCommandName(argv[0])) return { cmd: line, codex: false };
    const script = nodeEntryScript(argv);
    // The Ergo Lab launcher keeps the Responses adapter alive while its Codex child owns the terminal.
    return { cmd: line, codex: script === path.join(__dirname, 'codex-ergo.js') || isCodexScript(script, realpath) };
  } catch {
    return { cmd };
  }
}

/**
 * The argv of the pane's foreground process (its terminal's foreground
 * process group leader), or null: the pane's shell itself or a gone pane.
 * /proc's argv where there is one, else `ps -o args=` split on spaces.
 */
async function foregroundArgv(sessionName, { execFile: run = execFileAsync, readArgv = processArgv } = {}) {
  try {
    const { stdout: pidOut } = await run('tmux', panePidArgv(sessionName));
    const panePid = parsePid(pidOut);
    if (!panePid) return null;
    const { stdout: tpgidOut } = await run('ps', tpgidArgv(panePid));
    const fgPid = parsePid(tpgidOut);
    if (!fgPid || fgPid === panePid) return null;
    const argv = readArgv(fgPid);
    if (Array.isArray(argv) && argv.length) return argv;
    // No /proc (a macOS agent): ps's flat line, split on spaces. A path with
    // a space in it then splits, and isOrphanRemoteClient reads the line as
    // no Codex client: the pane is left alone, as before this probe existed.
    const { stdout: argsOut } = await run('ps', processArgsArgv(fgPid));
    const words = String(argsOut).trim().split(/\s+/).filter(Boolean);
    return words.length ? words : null;
  } catch {
    return null;
  }
}

/**
 * Whether a foreground argv is a Codex `--remote` client of a bridge's app
 * server that is gone: `codex [resume <id>] --remote ws://127.0.0.1:<port>`
 * as agent/codex-launch.js types it (or npm's launcher running it), for a port
 * none of this agent's live bridges serves. Such a client sits at "Reconnect
 * failed" for good. Anything else, a standalone Codex included, is not one.
 */
function isOrphanRemoteClient(argv, livePorts = []) {
  if (!Array.isArray(argv) || !argv.length) return false;
  const codex = commandBase(argv[0]) === 'codex'
    || (isNodeCommandName(argv[0]) && isCodexScriptPath(nodeEntryScript(argv)));
  if (!codex) return false;
  const i = argv.indexOf('--remote');
  const m = i >= 0 ? /^ws:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(String(argv[i + 1] ?? '')) : null;
  if (!m) return false;
  return !livePorts.map(Number).includes(Number(m[1]));
}

/**
 * `capture-pane -p` for the last `lines` lines. styled=true adds `-e` so SGR
 * escape sequences survive: a reader can then tell dimmed ghost-text
 * (ESC[2m … ESC[22m / ESC[0m) from real typed input on a prompt line.
 */
function captureArgv(sessionName, { lines = 200, styled = false } = {}) {
  const argv = ['capture-pane', '-t', sessionName, '-p'];
  if (styled) argv.push('-e');
  argv.push('-S', `-${lines}`);
  return argv;
}

/**
 * The last `n` non-blank lines of a pane capture. `capture-pane -S -n` is NOT
 * "the last n lines": it starts n lines into the scrollback and runs to the
 * bottom of the visible pane, so on a 65-row pane it returns 75 lines.
 */
function tailLines(text, n) {
  return text.split('\n').filter(l => l.trim() !== '').slice(-n).join('\n');
}

/**
 * Announced in the agent's hello. The backend launches Claude runners only on
 * boxes whose agent runs tmux-create's `command` (an older agent would ignore
 * it and leave a bare shell holding a runner slot).
 *
 * pane-interrupt-v1: the tmux-send-keys RPC takes `interruptFirst` (the C-c
 * ahead of a launch, agent/pane-keys.js). An older agent ignores the field,
 * which the backend must know before it counts on the retype a stuck shell's
 * relaunch needs: without the interrupt, the retyped launch only appends to
 * the line the shell is still reading.
 */
const CAPABILITIES = ['tmux-create-command-v1', 'pane-interrupt-v1'];

module.exports = { sendKeysArgv, enterArgv, captureArgv, tailLines, parseForeground, isNodeProcess, panePidArgv, tpgidArgv, processArgsArgv, parsePid, commandBase, nodeEntryScript, isCodexScriptPath, isCodexScript, processArgv, foregroundCommandLine, foregroundArgv, isOrphanRemoteClient, newSessionArgv, newSessionOptionArgvs, windowSizeOptionArgv, attachSessionArgv, mouseOptionArgv, tmuxSessionTarget, tmuxPaneTarget, pipePaneArgv, CAPABILITIES, SESSION_ENV };
