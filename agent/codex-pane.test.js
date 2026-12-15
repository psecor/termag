'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodexPanes, READY_LINE, THREAD_LINE } = require('./codex-pane');

const A = '01a232e5-c26c-7b90-a070-da8bc28acbb8';
const B = '01a232e4-4fe8-73d0-9d10-3bd2ad8cfc9d';

function fakeChild({ exitOnTerm = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    if (sig === 'SIGKILL' || exitOnTerm) setImmediate(() => child.emit('exit', null, sig));
  };
  child.say = (line) => child.stdout.write(`${line}\n`);
  child.on('exit', () => { child.exitedForTest = true; });
  return child;
}

function memoryThreads() {
  const panes = {};
  return {
    panes,
    record: (s, { threadId, cwd, paneKey }) => { const key = paneKey ?? panes[s]?.paneKey; for (const k of Object.keys(panes)) if (panes[k].threadId === threadId) delete panes[k]; panes[s] = { threadId, cwd, ...(key ? { paneKey: key } : {}) }; return true; },
    forget: (s) => { delete panes[s]; },
    touch: (s) => { if (!panes[s]) return false; panes[s].touched = (panes[s].touched ?? 0) + 1; return true; },
    get: (s) => panes[s] ?? null,
    rename: (from, to, { fromDir, toDir } = {}) => { if (panes[from]) { const c = panes[from].cwd; panes[to] = { ...panes[from], cwd: fromDir && toDir && c && c.startsWith(fromDir) ? toDir + c.slice(fromDir.length) : null }; delete panes[from]; } },
    resumable: (s, cwd, { rolloutExists, paneKey }) => {
      const r = panes[s];
      if (!r) return { threadId: null, reason: 'none' };
      if (paneKey && r.paneKey && r.paneKey !== paneKey) return { threadId: null, reason: 'pane' };
      if (!r.cwd || r.cwd !== cwd) return { threadId: null, reason: 'cwd' };
      return rolloutExists(r.threadId) ? { threadId: r.threadId, reason: 'recorded' } : { threadId: null, reason: 'no-rollout' };
    },
  };
}

function harness(opts = {}) {
  const events = [];
  const children = [];
  const threads = memoryThreads();
  const groupKills = [];
  const panes = createCodexPanes({
    // The bridge's process group: SIGKILL takes the bridge (and its app server) down.
    killGroup: (child, sig) => {
      groupKills.push({ child: children.indexOf(child), sig });
      if (sig === 'SIGKILL' && !child.exitedForTest) setImmediate(() => child.emit('exit', null, sig));
      return true;
    },
    spawnBridge: ({ sessionName, port }) => {
      const c = opts.child ? opts.child() : fakeChild();
      events.push(`spawn ${sessionName} ${port}`);
      children.push(c);
      // The bridge answers once its app server does, unless the test holds it.
      if (!opts.holdReady) setTimeout(() => c.say(READY_LINE), 5);
      return c;
    },
    sendKeys: async (s, keys) => { events.push(`keys ${s} ${keys.join(' | ')}`); },
    paneThreads: threads,
    rolloutExists: opts.rolloutExists ?? (() => true),
    wait: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 30))),
    readyTimeoutMs: opts.readyTimeoutMs ?? 2000,
    stopTimeoutMs: 50,
  });
  return { panes, events, children, threads, groupKills };
}

const typed = (events) => events.filter(e => e.includes('codex ')).map(e => e.replace(/^keys \S+ /, ''));

test('the client is typed only after the bridge says its app server answers', async () => {
  const h = harness({ holdReady: true });
  const started = h.panes.start('s', '/w', { port: 4100, env: {} });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(typed(h.events), []);
  h.children[0].say(READY_LINE);
  assert.deepEqual(await started, { ok: true, remoteUrl: 'ws://127.0.0.1:4100', port: 4100 });
  assert.deepEqual(typed(h.events), ["codex --remote ws://127.0.0.1:4100 --no-alt-screen -C '/w' -a on-request | Enter"]);
});

test('a bridge that exits before it is ready fails the start and types nothing', async () => {
  const h = harness({ holdReady: true });
  const started = h.panes.start('s', '/w', { port: 4100, env: {} });
  await new Promise(r => setTimeout(r, 5));
  h.children[0].emit('exit', 1, null);
  await assert.rejects(started, /exited before its app server was ready/);
  assert.deepEqual(typed(h.events), []);
  assert.equal(h.panes.bridges.has('s'), false);
});

test('a bridge that never gets ready is stopped and the start fails', async () => {
  const h = harness({ holdReady: true, readyTimeoutMs: 20 });
  await assert.rejects(h.panes.start('s', '/w', { port: 4100, env: {} }), /not ready after 20ms/);
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);
  assert.deepEqual(typed(h.events), []);
});

test('a restart waits for the old bridge to exit before the new one starts, and kills one that will not', async () => {
  const h = harness({ child: () => fakeChild({ exitOnTerm: h.children.length > 0 }) });
  await h.panes.start('s', '/w', { port: 1, env: {} });
  await h.panes.start('s', '/w', { port: 2, env: {} });
  // The first ignored SIGTERM, so the stop escalated to its whole process
  // group (its app server too) before the second spawn (Bugbot on #2465).
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);
  assert.ok(h.groupKills.some(k => k.child === 0 && k.sig === 'SIGKILL'));
  assert.ok(!h.groupKills.some(k => k.child === 1));
  assert.deepEqual(h.events.filter(e => e.startsWith('spawn')), ['spawn s 1', 'spawn s 2']);
  assert.equal(h.panes.bridges.get('s').port, 2);
});

test('the bridge\'s report of the pane\'s thread is recorded, and a reconstruction resumes exactly it', async () => {
  const h = harness();
  await h.panes.start('s', '/w', { port: 1, env: {} });
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: A, cwd: '/elsewhere' })}`);
  h.children[0].say(`${THREAD_LINE} not json`);
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: 'last' })}`);
  await new Promise(r => setImmediate(r));
  // The pane's cwd, not the thread's.
  assert.deepEqual(h.threads.panes.s, { threadId: A, cwd: '/w' });
  const res = await h.panes.start('s', '/w', { port: 2, env: {}, resumeThread: true });
  assert.equal(res.resumedThreadId, A);
  assert.equal(typed(h.events).at(-1), `codex resume ${A} --remote ws://127.0.0.1:2 --no-alt-screen -C '/w' | Enter`);
});

test('with nothing it can trust, a reconstruction starts fresh, never `resume --last`', async () => {
  for (const [setup, rolloutExists] of [[() => {}, () => true], [(t) => t.record('s', { threadId: A, cwd: '/other' }), () => true], [(t) => t.record('s', { threadId: A, cwd: '/w' }), () => false]]) {
    const h = harness({ rolloutExists });
    setup(h.threads);
    const res = await h.panes.start('s', '/w', { port: 3, env: {}, resumeThread: true });
    assert.equal(res.resumedThreadId, undefined);
    assert.equal(typed(h.events).at(-1), "codex --remote ws://127.0.0.1:3 --no-alt-screen -C '/w' -a on-request | Enter");
    assert.ok(!typed(h.events).some(l => l.includes('--last')));
  }
});

test('a fresh start forgets the old thread; a tool update\'s named id wins and is recorded', async () => {
  const h = harness();
  h.threads.record('s', { threadId: A, cwd: '/w' });
  await h.panes.start('s', '/w', { port: 1, env: {} });
  assert.equal(h.threads.panes.s, undefined);
  await h.panes.start('s', '/w', { port: 2, env: {}, resumeSessionId: B, notice: '[termag] Codex was updated.' });
  assert.deepEqual(h.threads.panes.s, { threadId: B, cwd: '/w' });
  assert.equal(typed(h.events).at(-1), `printf '%s\\n' '[termag] Codex was updated.'; codex resume ${B} --remote ws://127.0.0.1:2 --no-alt-screen -C '/w' | Enter`);
});

test('a renamed pane\'s record follows it, and its live bridge reports under the new name until replaced', async () => {
  const h = harness();
  await h.panes.start('old', '/w/fix', { port: 1, env: {} });
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: A })}`);
  await new Promise(r => setImmediate(r));
  h.panes.renamed('old', 'new', { fromDir: '/w/fix', toDir: '/w/feature' });
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: B })}`);
  await new Promise(r => setImmediate(r));
  assert.equal(h.threads.panes.old, undefined);
  assert.equal(h.threads.panes.new.threadId, B);
  assert.equal(h.threads.panes.new.cwd, '/w/feature', 'bound to the checkout the rename moved it to');
  await h.panes.stop('old');
  // A stopped bridge's late report is dropped.
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: A })}`);
  await new Promise(r => setImmediate(r));
  assert.equal(h.threads.panes.new.threadId, B);
  const res = await h.panes.start('new', '/w/feature', { port: 2, env: {}, resumeThread: true });
  assert.equal(res.resumedThreadId, B);
});

test('a start whose bridge fails never stops the bridge of the start queued behind it (Bugbot on #2465)', async () => {
  const h = harness({ holdReady: true });
  const first = h.panes.start('s', '/w', { port: 1, env: {} });
  // A second codex-session-start for the same pane arrives while the first waits for ready.
  const second = h.panes.start('s', '/w', { port: 2, env: {} });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.children.length, 1, 'the second start waits for the first');
  h.children[0].emit('exit', 1, null);
  await assert.rejects(first, /exited before its app server was ready/);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.children.length, 2);
  h.children[1].say(READY_LINE);
  assert.equal((await second).port, 2);
  assert.deepEqual(h.children[1].signals, [], 'the newer bridge is never signalled');
  assert.equal(h.panes.bridges.get('s').port, 2);
});

test('a start that times out stops only its own bridge, even when the name moved on', async () => {
  const h = harness({ holdReady: true, readyTimeoutMs: 30 });
  const first = h.panes.start('s', '/w', { port: 1, env: {} });
  await new Promise(r => setTimeout(r, 5));
  // An outside stop and a start that bypasses the queue (a test stand-in for a
  // newer bridge that owns the name) must survive the first start's cleanup.
  const intruder = { child: Object.assign(new (require('node:events').EventEmitter)(), { signals: [], kill(sig) { this.signals.push(sig); } }), port: 9, exited: false, stopped: false };
  h.panes.bridges.set('s', intruder);
  await assert.rejects(first, /not ready after 30ms/);
  assert.deepEqual(intruder.child.signals, []);
  assert.equal(h.panes.bridges.get('s'), intruder);
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);
});

test('a bridge that crashes takes its app server with it', async () => {
  const h = harness();
  await h.panes.start('s', '/w', { port: 1, env: {} });
  h.children[0].emit('exit', null, 'SIGSEGV');
  assert.deepEqual(h.groupKills, [{ child: 0, sig: 'SIGTERM' }]);
  assert.equal(h.panes.bridges.has('s'), false);
});


test('a start first stops the bridge a previous agent left for this pane, then starts its own (Bugbot on #2465)', async () => {
  const signalled = [];
  let strayAlive = true;
  const h = harness();
  // Rebuild with stray detection: pid 4242 is a previous agent's bridge for 's' that exits on SIGTERM.
  const { createCodexPanes } = require('./codex-pane');
  const events = [];
  const panes = createCodexPanes({
    spawnBridge: () => { const c = fakeChild(); setTimeout(() => c.say(READY_LINE), 5); events.push('spawn'); return c; },
    sendKeys: async () => {}, paneThreads: h.threads, rolloutExists: () => true,
    strayBridges: (s) => (s === 's' && strayAlive ? [4242] : []),
    signalPid: (pid, sig) => { if (sig !== 0) { signalled.push([pid, sig]); events.push(`signal ${pid} ${sig}`); if (sig === 'SIGTERM') strayAlive = false; return true; } return strayAlive; },
    killGroup: () => true, wait: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 10))), stopTimeoutMs: 50,
  });
  await panes.start('s', '/w', { port: 1, env: {} });
  assert.deepEqual(events, ['signal 4242 SIGTERM', 'spawn'], 'the stray is gone before the new server starts');
  await panes.start('other', '/w2', { port: 2, env: {} });
  assert.deepEqual(signalled, [[4242, 'SIGTERM']], 'another pane\'s bridges are never touched');
});

test('a stray bridge that ignores SIGTERM is killed with its process group when it leads one', async () => {
  const signalled = [];
  const { createCodexPanes } = require('./codex-pane');
  const panes = createCodexPanes({
    spawnBridge: () => { const c = fakeChild(); setTimeout(() => c.say(READY_LINE), 5); return c; },
    sendKeys: async () => {}, paneThreads: memoryThreads(), rolloutExists: () => true,
    strayBridges: () => [4243],
    inspectStray: () => ({ descendants: [4244], leader: true }),
    signalPid: (pid, sig) => { if (sig === 0) return !signalled.some(([, s]) => s === 'SIGKILL'); signalled.push([pid, sig]); return true; },
    killGroup: () => true, wait: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 10))), stopTimeoutMs: 50,
  });
  await panes.start('s', '/w', { port: 1, env: {} });
  assert.deepEqual(signalled, [[4243, 'SIGTERM'], [-4243, 'SIGKILL']], 'the group kill takes both, nothing is signalled twice');
});

test('a stray bridge an older agent exec()ed is never signalled as a group; it and its app server are killed by pid, and the start waits for both (Bugbot on #2465)', async () => {
  const signalled = [];
  const gone = new Set();
  const events = [];
  const { createCodexPanes } = require('./codex-pane');
  const panes = createCodexPanes({
    spawnBridge: () => { events.push('spawn'); const c = fakeChild(); setTimeout(() => c.say(READY_LINE), 5); return c; },
    sendKeys: async () => {}, paneThreads: memoryThreads(), rolloutExists: () => true,
    strayBridges: () => [4243],
    inspectStray: () => ({ descendants: [4244], leader: false }),
    // The app server takes a moment to go after its SIGKILL.
    signalPid: (pid, sig) => {
      if (sig === 0) return !gone.has(pid);
      signalled.push([pid, sig]);
      if (sig === 'SIGKILL') setTimeout(() => { gone.add(pid); events.push(`gone ${pid}`); }, pid === 4244 ? 30 : 0);
      return true;
    },
    killGroup: () => true, wait: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 10))), stopTimeoutMs: 50,
  });
  await panes.start('s', '/w', { port: 1, env: {} });
  assert.deepEqual(signalled, [[4243, 'SIGTERM'], [4243, 'SIGKILL'], [4244, 'SIGKILL']]);
  assert.deepEqual(events, ['gone 4243', 'gone 4244', 'spawn'], 'the new bridge starts only once the old app server is gone');
});

test('a real exec()ed stray bridge that ignores SIGTERM goes with its app server, and no group is signalled', async () => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { inspectStray, pidAlive } = require('./codex-bridge-procs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stray-'));
  const serverFile = path.join(dir, 'server');
  // Like an older agent's exec(): not detached, so it shares the test's process group.
  const server = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(serverFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const bridge = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(server)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`], { stdio: 'ignore' });
  for (let i = 0; i < 200 && !fs.existsSync(serverFile); i++) await new Promise((r) => setTimeout(r, 50));
  const serverPid = Number(fs.readFileSync(serverFile, 'utf8'));
  const signalled = [];
  const panes = createCodexPanes({
    spawnBridge: () => { const c = fakeChild(); setTimeout(() => c.say(READY_LINE), 5); return c; },
    sendKeys: async () => {}, paneThreads: memoryThreads(), rolloutExists: () => true,
    strayBridges: () => [bridge.pid],
    inspectStray: (pid) => inspectStray(pid),
    alive: (pid) => pidAlive(pid),
    signalPid: (pid, sig) => { signalled.push([pid, sig]); try { process.kill(pid, sig); return true; } catch { return false; } },
    killGroup: () => true, stopTimeoutMs: 300,
  });
  await panes.start('s', '/w', { port: 1, env: {} });
  assert.equal(signalled.some(([p]) => p < 0), false, 'no group signal: the bridge leads none');
  assert.deepEqual(signalled.filter(([, s]) => s === 'SIGKILL').map(([p]) => p).sort(), [bridge.pid, serverPid].sort());
  assert.equal(pidAlive(serverPid), false, 'the app server is gone');
  assert.equal(pidAlive(bridge.pid), false, 'the bridge is gone');
});

// Devin on #2465: a workstream renamed after its pane closed still moves the
// pane's thread record, so reconstruction under the new name resumes it.
test('agent.js moves a pane\'s thread record on tmux-rename-session only after tmux renamed it, or into a free name when the pane is gone (Devin on #2465)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  const handler = src.slice(src.indexOf("case 'tmux-rename-session'"), src.indexOf("case 'tmux-rename-session'") + 4000);
  const gone = handler.slice(0, handler.indexOf('respond(ws, requestId, { ok: true, renamed: false })'));
  assert.match(gone, /if \(!\(await hasSession\(to\)\)\) codexPanes\.renamed\(from, to, renameDirs, \{ overwrite: false \}\)/, 'a gone pane moves its record only into a free name, without overwriting');
  const rename = handler.indexOf('tmux rename-session');
  const moved = handler.indexOf('codexPanes.renamed(from, to, renameDirs);');
  assert.ok(rename > 0 && moved > rename, 'a live pane\'s record moves only after tmux took the name');
});

test('a record renamed while its pane is gone is resumed under the new name', async () => {
  const h = harness();
  h.threads.panes.old = { threadId: A, cwd: '/w/old' };
  h.panes.renamed('old', 'new', { fromDir: '/w/old', toDir: '/w/new' });
  const r = await h.panes.start('new', '/w/new', { port: 1, env: {}, resumeThread: true });
  assert.equal(r.resumedThreadId, A);
});

test('a record renamed without its checkout is never resumed, under any checkout (Cursor security review on #2465)', async () => {
  const h = harness();
  h.threads.panes.old = { threadId: A, cwd: '/w/old' };
  h.panes.renamed('old', 'new');
  for (const cwd of ['/w/new', '/other-project']) {
    const r = await h.panes.start('new', cwd, { port: 1, env: {}, resumeThread: true });
    assert.equal(r.resumedThreadId, undefined, cwd);
  }
});

// Bugbot on #2465: the port is picked after the old bridge is gone, not when
// the RPC came in, and never one a live bridge of this agent holds.
test('a start picks its port only after the old bridge stopped, and never a live bridge\'s', async () => {
  const events = [];
  const h = harness();
  await h.panes.start('a', '/w', { port: 4100, env: {} });
  const ports = [4100, 4100, 4200];
  const r = await h.panes.start('b', '/w2', { env: {}, getPort: async () => { events.push('pick'); return ports.shift(); } });
  assert.equal(r.port, 4200, 'pane a\'s port is skipped');
  assert.deepEqual(events, ['pick', 'pick', 'pick']);
  // A restart of b: the pick comes after b's old bridge has exited.
  const order = [];
  const old = h.panes.bridges.get('b').child;
  old.on('exit', () => order.push('old exited'));
  await h.panes.start('b', '/w2', { env: {}, getPort: async () => { order.push('pick'); return 4300; } });
  assert.deepEqual(order, ['old exited', 'pick']);
});

test('agent.js lets the pane start pick the port, and stops a project rename\'s bridges in parallel', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  const start = src.slice(src.indexOf('async function startCodexSession'), src.indexOf('async function startCodexSession') + 2500);
  assert.match(start, /codexPanes\.start\(sessionName, cwd, \{ getPort: getFreePort,/);
  assert.doesNotMatch(start, /await getFreePort\(\)/);
  const rename = src.slice(src.indexOf("case 'project-rename'"), src.indexOf("case 'project-rename'") + 600);
  assert.match(rename, /await Promise\.all\(\(msg\.sessions \?\? \[\]\)\.map\(\(\{ from \}\) => stopCodexBridge\(from\)\)\)/);
});

// Devin on #2465: two panes' starts that overlap never take the same port.
test('overlapping starts of two panes never take the same port', async () => {
  const h = harness();
  let calls = 0;
  // Both picks come back 4100 first; the slower one must move on.
  const getPort = async () => { calls += 1; await new Promise((r) => setTimeout(r, 5)); return calls <= 2 ? 4100 : 4100 + calls; };
  const [a, b] = await Promise.all([
    h.panes.start('a', '/wa', { env: {}, getPort }),
    h.panes.start('b', '/wb', { env: {}, getPort }),
  ]);
  assert.notEqual(a.port, b.port);
  assert.ok([a.port, b.port].includes(4100));
});

// Devin on #2465: a removed workstream's record goes with it, so a later one reusing the name starts fresh.
test('a pane that is forgotten (its workstream removed) starts fresh under the same name', async () => {
  const h = harness();
  h.threads.panes.s = { threadId: A, cwd: '/w' };
  h.panes.forget('s');
  const r = await h.panes.start('s', '/w', { port: 1, env: {}, resumeThread: true });
  assert.equal(r.resumedThreadId, undefined);
});

test('agent.js forgets the record on a codex-session-stop that asks for it', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  const stop = src.slice(src.indexOf("case 'codex-session-stop'"), src.indexOf("case 'codex-session-stop'") + 700);
  assert.match(stop, /if \(msg\.forgetThread === true\) codexPanes\.forget\(sessionName\)/);
});

// Bugbot on #2465: a relaunch with thread resume still off (keepThread) starts
// fresh but keeps the record, so turning the flag on later still finds it.
test('a keepThread start is fresh and keeps the pane\'s record; a plain one forgets it', async () => {
  const h = harness();
  h.threads.panes.s = { threadId: A, cwd: '/w' };
  const r = await h.panes.start('s', '/w', { port: 1, env: {}, keepThread: true });
  assert.equal(r.resumedThreadId, undefined);
  assert.equal(h.threads.panes.s.threadId, A);
  // The fresh client's new thread reports in: the kept record stays, marked in use (Bugbot on #2465).
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: B })}`);
  await new Promise(r => setImmediate(r));
  assert.equal(h.threads.panes.s.threadId, A);
  assert.equal(h.threads.panes.s.touched, 2, 'touched at the relaunch and at the report, so it does not age out');
  const again = await h.panes.start('s', '/w', { port: 2, env: {}, resumeThread: true });
  assert.equal(again.resumedThreadId, A, 'the flag on later resumes it');
  await h.panes.start('s', '/w', { port: 3, env: {} });
  assert.equal(h.threads.panes.s, undefined);
  // A keepThread start of a pane with no record records its thread as usual.
  await h.panes.start('s', '/w', { port: 4, env: {}, keepThread: true });
  h.children.at(-1).say(`${THREAD_LINE} ${JSON.stringify({ threadId: B })}`);
  await new Promise(r => setImmediate(r));
  assert.equal(h.threads.panes.s.threadId, B);
  // ...and a later thread in it (a `/new`) too: only a record it had at the start is kept (Bugbot on #2465).
  h.children.at(-1).say(`${THREAD_LINE} ${JSON.stringify({ threadId: A })}`);
  await new Promise(r => setImmediate(r));
  assert.equal(h.threads.panes.s.threadId, A);
});

test('agent.js passes keepThread and paneKey from codex-session-start to the pane start', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /keepThread: msg\.keepThread === true,/);
  assert.match(src, /paneKey: typeof msg\.paneKey === 'string' && msg\.paneKey \? msg\.paneKey : null,/);
  assert.match(src, /codexPanes\.start\(sessionName, cwd, \{ getPort: getFreePort, env, resumeSessionId, resumeThread, keepThread, paneKey, notice \}\)/);
});

test('a start names its workstream: the record carries that paneKey, and another workstream under the same name starts fresh (Bugbot on #2465)', async () => {
  const h = harness();
  await h.panes.start('s', '/w', { port: 1, env: {}, paneKey: 'ws-old' });
  h.children[0].say(`${THREAD_LINE} ${JSON.stringify({ threadId: A })}`);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(h.threads.panes.s, { threadId: A, cwd: '/w', paneKey: 'ws-old' });
  const fresh = await h.panes.start('s', '/w', { port: 2, env: {}, resumeThread: true, paneKey: 'ws-new' });
  assert.equal(fresh.resumedThreadId, undefined);
  assert.equal(typed(h.events).at(-1), "codex --remote ws://127.0.0.1:2 --no-alt-screen -C '/w' -a on-request | Enter");
});

test('project-rename moves a record only for a session tmux renamed, and a gone pane\'s only into a free name (Cursor security review on #2465)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  const at = src.indexOf("case 'project-rename'");
  const block = src.slice(at, src.indexOf('break;', at));
  assert.match(block, /if \(tookName\.has\(from\)\) codexPanes\.renamed\(from, to, renameDirs\);/);
  assert.match(block, /else if \(!\(await tmuxHasSession\(from\)\) && !\(await tmuxHasSession\(to\)\)\) codexPanes\.renamed\(from, to, renameDirs, \{ overwrite: false \}\);/);
  // The pairs stay on the box: the orchestrator's answer is as before.
  assert.match(block, /respond\(ws, requestId, withUsageSources\(answer, /);
  assert.doesNotMatch(block, /for \(const \{ from, to \} of msg\.sessions \?\? \[\]\) codexPanes\.renamed/);
});
