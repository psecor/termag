'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { sendKeysArgv, enterArgv, captureArgv, parseForeground, isNodeProcess, panePidArgv, tpgidArgv, processArgsArgv, parsePid, nodeEntryScript, isCodexScriptPath, processArgv, foregroundCommandLine, foregroundArgv, isOrphanRemoteClient, newSessionArgv, newSessionOptionArgvs, windowSizeOptionArgv, attachSessionArgv, mouseOptionArgv, tmuxSessionTarget, tmuxPaneTarget, pipePaneArgv } = require('./tmux-args');

test('literal text is passed through untouched — quotes, backslashes, $ and backticks', () => {
  const text = `psql -c "select 1 from users where name='ada'" \\ $HOME \`x\` don't`;
  assert.deepEqual(sendKeysArgv('u-p-ctrl', text, { literal: true }),
    ['send-keys', '-t', 'u-p-ctrl', '-l', '--', text]);
});

test('text starting with a dash sits after -- so tmux does not parse it as an option', () => {
  assert.deepEqual(sendKeysArgv('s', '-n foo', { literal: true }), ['send-keys', '-t', 's', '-l', '--', '-n foo']);
  assert.deepEqual(sendKeysArgv('s', '-n foo'), ['send-keys', '-t', 's', '--', '-n foo']);
});

// pane-history-v1: the pipe arms only with -o (a second arm is a no-op, not a
// second pipe doubling the log), and the log path is single-quoted for sh.
test('pipe-pane argv appends to a quoted log path, only when no pipe is active', () => {
  assert.deepEqual(pipePaneArgv('u-p-agent', '/home/u/.cache/termag/pane-history/u-p-agent.log'),
    ['pipe-pane', '-o', '-t', 'u-p-agent', "cat >> '/home/u/.cache/termag/pane-history/u-p-agent.log'"]);
});

test('foreground: a dead pane can still be named claude, and an old line has no dead flag', () => {
  assert.deepEqual(parseForeground('0 claude\n'), { cmd: 'claude', dead: false });
  assert.deepEqual(parseForeground('1 claude'), { cmd: 'claude', dead: true });
  assert.deepEqual(parseForeground('0 zsh'), { cmd: 'zsh', dead: false });
  assert.deepEqual(parseForeground('0 '), { cmd: null, dead: false });
  assert.deepEqual(parseForeground('claude'), { cmd: 'claude', dead: false });
  assert.deepEqual(parseForeground(''), { cmd: null, dead: false });
});

// A Codex probe resolves `node` to the terminal foreground process group's
// command line: npm's launcher keeps Node alive, so tmux names `node` while
// the native Codex runs (agent.js foregroundCommandLine).
test('foreground command line: only a Node name needs ps, and its pids are read strictly', () => {
  assert.equal(isNodeProcess('node'), true);
  assert.equal(isNodeProcess('Node'), true);
  assert.equal(isNodeProcess('nodejs'), true);
  assert.equal(isNodeProcess('codex'), false);
  assert.equal(isNodeProcess('node server.js'), false);
  assert.equal(isNodeProcess(null), false);
  assert.deepEqual(panePidArgv('u-p-agent'), ['display-message', '-p', '-t', '=u-p-agent:', '#{pane_pid}']);
  assert.deepEqual(tpgidArgv(4242), ['-o', 'tpgid=', '-p', '4242']);
  assert.deepEqual(processArgsArgv(9001), ['-o', 'args=', '-p', '9001']);
  assert.equal(parsePid(' 4242\n'), 4242);
  assert.equal(parsePid('0'), null);
  assert.equal(parsePid('junk'), null);
  assert.equal(parsePid(''), null);
  assert.equal(parsePid(undefined), null);
});

// Devin on #2270: an unrelated Node job must not be read as Codex. Only the
// entry script Node runs decides; an argument that merely names `codex` is
// not the program.
test('foreground entry script: the script Node runs, not any later argument', () => {
  assert.equal(nodeEntryScript(['node', 'server.js', '--provider', 'codex']), 'server.js');
  assert.equal(nodeEntryScript(['node', '--require', './hook.js', 'app.js']), 'app.js');
  assert.equal(nodeEntryScript(['node', '--inspect', '/opt/app/index.js']), '/opt/app/index.js');
  assert.equal(nodeEntryScript(['node', '--', 'x.js']), 'x.js');
  assert.equal(nodeEntryScript(['node', '/p/@openai/codex/bin/codex.js', 'resume']), '/p/@openai/codex/bin/codex.js');
  // No script file: eval, print, or stdin.
  assert.equal(nodeEntryScript(['node', '-e', 'console.log(1)']), null);
  assert.equal(nodeEntryScript(['node', '--eval=code']), null);
  assert.equal(nodeEntryScript(['node', '-']), null);
  assert.equal(nodeEntryScript(['node', '--inspect']), null);
  assert.equal(isCodexScriptPath('/usr/local/bin/codex'), true);
  assert.equal(isCodexScriptPath('/usr/lib/node_modules/@openai/codex/bin/codex.js'), true);
  assert.equal(isCodexScriptPath('/usr/lib/node_modules/@openai/codex'), true);
  assert.equal(isCodexScriptPath('/usr/local/bin/codex-lint'), false);
  assert.equal(isCodexScriptPath('/opt/app/mycodex.js'), false);
  assert.equal(isCodexScriptPath(''), false);
});

/**
 * A fake tmux+ps+/proc for foregroundCommandLine: canned pid, tpgid, the flat
 * `ps args` line and argv (null = /proc unreadable), and a call log.
 */
function fakeForeground({ pid = '4242\n', tpgid = '9001\n', args = '', argv = null, failOn = null } = {}) {
  const calls = [];
  const execFile = async (file, argvArg) => {
    calls.push([file, ...argvArg]);
    if (failOn && file === failOn) throw new Error(`${file} failed`);
    if (file === 'tmux') return { stdout: pid };
    if (argvArg[0] === '-o' && argvArg[1] === 'tpgid=') return { stdout: tpgid };
    return { stdout: args };
  };
  execFile.calls = calls;
  return { execFile, readArgv: () => argv };
}

// Devin on #2270 (coverage): the route test supplies an already-resolved line.
// This exercises the live lookup itself, both the npm launcher and a failure.
test('foreground command line: an npm Codex launcher is Codex, on the resolved entry script', async () => {
  const line = 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js resume 1234 --no-daemon';
  const argv = ['node', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'resume', '1234', '--no-daemon'];
  const run = fakeForeground({ args: `${line}\n`, argv });
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', run), { cmd: line, codex: true });
  assert.deepEqual(run.execFile.calls.map(c => c[0]), ['tmux', 'ps', 'ps']);
  assert.deepEqual(run.execFile.calls[0], ['tmux', 'display-message', '-p', '-t', '=u-p-agent:', '#{pane_pid}']);
  assert.deepEqual(run.execFile.calls[1], ['ps', '-o', 'tpgid=', '-p', '4242']);
  assert.deepEqual(run.execFile.calls[2], ['ps', '-o', 'args=', '-p', '9001']);

  // The `codex` on PATH is a link; its target names the package. A link named
  // anything else still classifies, because the box can follow it.
  const viaLink = 'node /usr/local/bin/termag-codex resume 1234';
  const realpath = p => (p === '/usr/local/bin/termag-codex' ? '/usr/local/lib/node_modules/@openai/codex/bin/codex.js' : p);
  assert.deepEqual(
    await foregroundCommandLine('u-p-agent', 'nodejs', { ...fakeForeground({ args: `${viaLink}\n`, argv: ['node', '/usr/local/bin/termag-codex', 'resume', '1234'] }), realpath }),
    { cmd: viaLink, codex: true },
  );

  // A native Codex is Codex too.
  assert.deepEqual(
    await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: 'codex resume 1234\n', argv: ['codex', 'resume', '1234'] })),
    { cmd: 'codex resume 1234', codex: true },
  );
});

test('foreground command line: an unrelated Node job whose arguments name codex is not Codex', async () => {
  for (const [line, argv] of [
    ['node /tmp/codex-ergo.js', ['node', '/tmp/codex-ergo.js']],
    ['node server.js --provider codex', ['node', 'server.js', '--provider', 'codex']],
    ['node /opt/app/index.js --codex /usr/local/bin/codex', ['node', '/opt/app/index.js', '--codex', '/usr/local/bin/codex']],
    ['node app.js --launcher /usr/local/lib/node_modules/@openai/codex/bin/codex.js', ['node', 'app.js', '--launcher', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js']],
  ]) {
    assert.deepEqual(
      await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: `${line}\n`, argv })),
      { cmd: line, codex: false },
      line,
    );
  }
  // A relative script is not resolved against this process's cwd.
  let followed = false;
  const realpath = p => { followed = true; return p; };
  await foregroundCommandLine('u-p-agent', 'node', { ...fakeForeground({ args: 'node server.js --provider codex\n', argv: ['node', 'server.js', '--provider', 'codex'] }), realpath });
  assert.equal(followed, false);
});

test('foreground command line: the managed Ergo Lab adapter holds the Codex pane', async () => {
  const argv = ['node', require.resolve('./codex-ergo'), 'https://gateway.example/openai/v1', '/helper', '/agent.json', '/usr/bin/codex', 'resume', '1234'];
  const line = argv.join(' ');
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: `${line}\n`, argv })), { cmd: line, codex: true });
});

// Devin on #2270: `ps -o args=` loses argument boundaries, so an npm link
// under a path with a space was read as /opt/Developer and classified "not
// Codex" — the pane went unheld. argv from /proc keeps each argument whole.
test('foreground command line: a launcher path with spaces stays one argument', async () => {
  const link = '/opt/Developer Tools/bin/codex';
  const line = `node ${link} resume 1234`;
  assert.deepEqual(
    await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: `${line}\n`, argv: ['node', link, 'resume', '1234'] })),
    { cmd: line, codex: true },
  );
  // A renamed link under a spaced path still classifies, through its target.
  const renamed = '/opt/Developer Tools/bin/my-codex';
  const renamedLine = `node ${renamed} resume 1234`;
  assert.deepEqual(
    await foregroundCommandLine('u-p-agent', 'node', {
      ...fakeForeground({ args: `${renamedLine}\n`, argv: ['node', renamed, 'resume', '1234'] }),
      realpath: () => '/opt/Developer Tools/node_modules/@openai/codex/bin/codex.js',
    }),
    { cmd: renamedLine, codex: true },
  );
  // With no argv to read (another platform, a gone process) the flat line
  // cannot preserve the boundary: it is ambiguous, never a false negative.
  const flat = fakeForeground({ args: `${line}\n`, argv: null });
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', flat), { cmd: line });
  // A leading `codex` is unambiguous even in the flat line.
  assert.deepEqual(
    await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: 'codex resume 1234\n', argv: null })),
    { cmd: 'codex resume 1234', codex: true },
  );
});

test('/proc/<pid>/cmdline is read NUL-separated, and an unreadable one is null', () => {
  const readFile = file => {
    assert.equal(file, '/proc/9001/cmdline');
    return 'node\0/opt/Developer Tools/bin/codex\0resume\0';
  };
  assert.deepEqual(processArgv(9001, { readFile }), ['node', '/opt/Developer Tools/bin/codex', 'resume']);
  assert.equal(processArgv(9001, { readFile: () => { throw new Error('ENOENT'); } }), null);
  assert.equal(processArgv(9001, { readFile: () => '\0\0' }), null);
  assert.equal(processArgv(9001, { readFile: () => '' }), null);
});

test('foreground command line: a failed or empty lookup leaves only the name, and no classification', async () => {
  // tmux rejects.
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ failOn: 'tmux' })), { cmd: 'node' });
  // No pane pid.
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ pid: '\n' })), { cmd: 'node' });
  // ps tpgid rejects.
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ failOn: 'ps' })), { cmd: 'node' });
  // The pane's own process group: no foreground job.
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ tpgid: '4242\n' })), { cmd: 'node' });
  // ps args empty.
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'node', fakeForeground({ args: '\n' })), { cmd: 'node' });
  // A non-Node foreground is returned as named and never probed.
  const run = fakeForeground();
  assert.deepEqual(await foregroundCommandLine('u-p-agent', 'vim', run), { cmd: 'vim' });
  assert.deepEqual(run.execFile.calls, []);
});

test('literal + Enter needs two invocations; key-name mode rides Enter along', () => {
  assert.deepEqual(sendKeysArgv('s', 'ls', { literal: true, withEnter: true }), ['send-keys', '-t', 's', '-l', '--', 'ls']);
  assert.deepEqual(enterArgv('s'), ['send-keys', '-t', 's', 'Enter']);
  assert.deepEqual(sendKeysArgv('s', 'C-c', { withEnter: true }), ['send-keys', '-t', 's', '--', 'C-c', 'Enter']);
  assert.deepEqual(sendKeysArgv('s', 'C-c'), ['send-keys', '-t', 's', '--', 'C-c']);
});

test('capture: default plain 200 lines; styled adds -e', () => {
  assert.deepEqual(captureArgv('s'), ['capture-pane', '-t', 's', '-p', '-S', '-200']);
  assert.deepEqual(captureArgv('s', { lines: 50, styled: true }), ['capture-pane', '-t', 's', '-p', '-e', '-S', '-50']);
});

test('exact targets get the = prefix so tmux never prefix-matches a longer name', () => {
  assert.equal(tmuxSessionTarget('u-x-1'), 'u-x-1');
  assert.equal(tmuxSessionTarget('u-x-1', true), '=u-x-1');
  // Pane and window commands need the session qualified: `=name:`.
  assert.equal(tmuxPaneTarget('u-x-1', true), '=u-x-1:');
  assert.equal(tmuxPaneTarget('u-x-1'), 'u-x-1');
});

test('new-session: a login shell by default; with a command, that argv after `--`, no shell', () => {
  assert.deepEqual(newSessionArgv('s', '/w'), ['new-session', '-d', '-s', 's', '-c', '/w', '-x', '120', '-y', '30', '-e', 'DISABLE_AUTO_UPDATE=true']);
  assert.deepEqual(
    newSessionArgv('s', '/w', ['/home/u/.local/bin/termag-claude-runner', 'ord.1', '2']),
    ['new-session', '-d', '-s', 's', '-c', '/w', '-x', '120', '-y', '30', '--', '/home/u/.local/bin/termag-claude-runner', 'ord.1', '2'],
  );
});

test('new-session carries TERMAG_BOX from the agent environment as -e, before --; absent or empty is omitted', () => {
  assert.deepEqual(
    newSessionArgv('s', '/w', null, { TERMAG_BOX: '1', PATH: '/usr/bin' }),
    ['new-session', '-d', '-s', 's', '-c', '/w', '-x', '120', '-y', '30', '-e', 'TERMAG_BOX=1', '-e', 'DISABLE_AUTO_UPDATE=true'],
  );
  assert.deepEqual(
    newSessionArgv('s', '/w', ['/home/u/.local/bin/termag-claude-runner', 'ord.1', '2'], { TERMAG_BOX: '1' }),
    ['new-session', '-d', '-s', 's', '-c', '/w', '-x', '120', '-y', '30', '-e', 'TERMAG_BOX=1', '--', '/home/u/.local/bin/termag-claude-runner', 'ord.1', '2'],
  );
  assert.deepEqual(newSessionArgv('s', '/w', null, { PATH: '/usr/bin' }), newSessionArgv('s', '/w'));
  assert.deepEqual(newSessionArgv('s', '/w', null, { TERMAG_BOX: '' }), newSessionArgv('s', '/w'));
});

test('new-session carries CLAUDE_CODE_SHELL and BASH_ENV, so the Bash tool runs bash on a surviving server too', () => {
  assert.deepEqual(
    newSessionArgv('s', '/w', null, { TERMAG_BOX: '1', CLAUDE_CODE_SHELL: '/bin/bash', BASH_ENV: '/home/u/.local/share/termag/bash-env' }),
    ['new-session', '-d', '-s', 's', '-c', '/w', '-x', '120', '-y', '30', '-e', 'TERMAG_BOX=1', '-e', 'CLAUDE_CODE_SHELL=/bin/bash',
      '-e', 'BASH_ENV=/home/u/.local/share/termag/bash-env', '-e', 'DISABLE_AUTO_UPDATE=true'],
  );
  assert.deepEqual(newSessionArgv('s', '/w', null, { CLAUDE_CODE_SHELL: '' }), newSessionArgv('s', '/w'));
});

function hasTmux() {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
}

test('window-size latest on the exact window target, for new sessions and every terminal-attach', () => {
  assert.deepEqual(windowSizeOptionArgv('u-p-agent'), ['set-option', '-t', '=u-p-agent:', '-w', 'window-size', 'latest']);
  assert.deepEqual(newSessionOptionArgvs('u-p-agent')[0], windowSizeOptionArgv('u-p-agent'));
});

test('new-session options apply on a real tmux server (a bare `=name` target fails set-option)', { skip: !hasTmux() && 'tmux not installed' }, () => {
  const socket = ['-L', `termag-test-${process.pid}`];
  const tmux = (...argv) => execFileSync('tmux', [...socket, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    tmux(...newSessionArgv('u-p-agent', process.cwd()));
    for (const argv of newSessionOptionArgvs('u-p-agent')) tmux(...argv);
    assert.equal(tmux('show-options', '-t', '=u-p-agent:', '-v', 'history-limit').trim(), '10000');
    assert.equal(tmux('show-options', '-w', '-t', '=u-p-agent:', '-v', 'window-size').trim(), 'latest');
  } finally {
    try { tmux('kill-server'); } catch { /* already gone */ }
  }
});

test('-e reaches a session on a server that already exists without the variable', { skip: !hasTmux() && 'tmux not installed' }, () => {
  const socket = ['-L', `termag-test-env-${process.pid}`];
  const env = { ...process.env };
  delete env.TERMAG_BOX;
  const tmux = (...argv) => execFileSync('tmux', [...socket, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env });
  try {
    // The server comes up with the first session, from an environment without
    // the variable: show-environment then knows nothing of it (exit 1).
    tmux(...newSessionArgv('u-old-agent', process.cwd()));
    assert.throws(() => tmux('show-environment', '-t', '=u-old-agent', 'TERMAG_BOX'), /unknown variable/);
    // A later session on that surviving server gets it from -e.
    tmux(...newSessionArgv('u-new-agent', process.cwd(), null, { TERMAG_BOX: '1' }));
    assert.equal(tmux('show-environment', '-t', '=u-new-agent', 'TERMAG_BOX').trim(), 'TERMAG_BOX=1');
  } finally {
    try { tmux('kill-server'); } catch { /* already gone */ }
  }
});

test('terminal attach and its mouse toggle name the session exactly', () => {
  assert.deepEqual(attachSessionArgv('u-p-agent'), ['attach-session', '-t', '=u-p-agent']);
  assert.deepEqual(mouseOptionArgv('u-p-agent', true), ['set-option', '-t', '=u-p-agent:', 'mouse', 'on']);
  assert.deepEqual(mouseOptionArgv('u-p-agent', false), ['set-option', '-t', '=u-p-agent:', 'mouse', 'off']);
});

test('the attach target is no pattern or prefix on a real tmux server', { skip: !hasTmux() && 'tmux not installed' }, () => {
  const socket = ['-L', `termag-test-attach-${process.pid}`];
  const tmux = (...argv) => execFileSync('tmux', [...socket, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // has-session takes a session target like attach-session's, without needing a terminal.
  const reaches = (name) => { try { tmux('has-session', '-t', attachSessionArgv(name)[2]); return true; } catch { return false; } };
  try {
    for (const s of ['u-p-agent', 'u-p-secret-ctrl']) tmux(...newSessionArgv(s, process.cwd()));
    // What a bare -t does with these, and what the attach no longer does.
    tmux('has-session', '-t', 'u-p-secret?ctrl');
    tmux('has-session', '-t', 'u-p-a');
    assert.equal(reaches('u-p-secret?ctrl'), false);
    assert.equal(reaches('u-p-a'), false);
    assert.equal(reaches('u-p-secret-ctrl'), true);
    tmux(...mouseOptionArgv('u-p-agent', true));
    tmux(...mouseOptionArgv('u-p-secret-ctrl', false));
    assert.equal(tmux('show-options', '-t', '=u-p-agent:', '-v', 'mouse').trim(), 'on');
    assert.equal(tmux('show-options', '-t', '=u-p-secret-ctrl:', '-v', 'mouse').trim(), 'off');
  } finally {
    try { tmux('kill-server'); } catch { /* already gone */ }
  }
});

test('tailLines returns the last n non-blank lines, not scrollback + the whole pane', () => {
  const { tailLines } = require('./tmux-args');
  const pane = ['old quote: usage limit reached', '', 'a', 'b', '', 'c', 'd', '', ''].join('\n');
  assert.equal(tailLines(pane, 3), 'b\nc\nd');
  assert.equal(tailLines(pane, 10), 'old quote: usage limit reached\na\nb\nc\nd');
  assert.equal(tailLines('', 5), '');
});

// Devin on #2465: only a dead --remote client of a bridge's server counts as
// an orphan, never a standalone Codex or another job the probe calls running.
test('an orphan Codex client is a --remote client of a loopback port no live bridge serves', () => {
  const npm = ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js'];
  assert.equal(isOrphanRemoteClient([...npm, '--remote', 'ws://127.0.0.1:4100', '--no-alt-screen', '-C', '/w', '-a', 'on-request'], []), true);
  assert.equal(isOrphanRemoteClient(['codex', 'resume', '01a232e5-c26c-7b90-a070-da8bc28acbb8', '--remote', 'ws://127.0.0.1:4100', '--no-alt-screen'], [4200]), true);
  assert.equal(isOrphanRemoteClient([...npm, '--remote', 'ws://127.0.0.1:4100'], [4100]), false, 'its bridge is alive');
  assert.equal(isOrphanRemoteClient([...npm], []), false, 'a standalone Codex');
  assert.equal(isOrphanRemoteClient(['codex', 'resume', '--last'], []), false, 'a standalone resume');
  assert.equal(isOrphanRemoteClient(['codex', '--remote', 'wss://codex.example.com'], []), false, 'someone else\'s remote');
  assert.equal(isOrphanRemoteClient(['claude', '--remote', 'ws://127.0.0.1:4100'], []), false, 'another agent');
  assert.equal(isOrphanRemoteClient(['node', 'server.js', '--remote', 'ws://127.0.0.1:4100'], []), false, 'a Node job');
  assert.equal(isOrphanRemoteClient(['python3', 'app.py'], []), false);
  assert.equal(isOrphanRemoteClient(null, []), false, 'no foreground job, or no /proc');
});

test('foreground argv reads the pane\'s foreground process group leader, or null', async () => {
  const argv = ['codex', '--remote', 'ws://127.0.0.1:4100'];
  assert.deepEqual(await foregroundArgv('u-p-agent', fakeForeground({ argv })), argv);
  assert.equal(await foregroundArgv('u-p-agent', fakeForeground({ tpgid: '4242\n', argv })), null, 'the shell itself');
  assert.equal(await foregroundArgv('u-p-agent', fakeForeground({ argv: null })), null, 'no /proc and no ps line');
  assert.equal(await foregroundArgv('u-p-agent', fakeForeground({ failOn: 'tmux', argv })), null);
});

// Devin on #2465: a macOS agent has no /proc. ps's line still shows a dead
// remote client; a line it cannot split safely is never read as one.
test('without /proc the orphan probe reads ps, and anything ambiguous leaves the pane alone', async () => {
  const line = 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --remote ws://127.0.0.1:4100 --no-alt-screen -C /w';
  const argv = await foregroundArgv('u-p-agent', fakeForeground({ args: `${line}\n`, argv: null }));
  assert.deepEqual(argv, line.split(' '));
  assert.equal(isOrphanRemoteClient(argv, []), true);
  assert.equal(isOrphanRemoteClient(argv, [4100]), false);
  // A spaced install path splits: not recognised as Codex, so not interrupted.
  const spaced = await foregroundArgv('u-p-agent', fakeForeground({ args: 'node /Users/ada/My Tools/@openai/codex/bin/codex.js --remote ws://127.0.0.1:4100\n', argv: null }));
  assert.equal(isOrphanRemoteClient(spaced, []), false);
  // ps failing too: nothing is reported, as on main.
  assert.equal(await foregroundArgv('u-p-agent', fakeForeground({ argv: null, failOn: 'ps' })), null);
});
