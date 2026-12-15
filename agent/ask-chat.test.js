'use strict';
// An ask as a chat of its target project (ask-chat.js, chat-runner.js's ask
// hooks), with a stand-in for termag-subagent-run's phases and for tmux.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile: execFileCb } = require('child_process');
const { promisify } = require('util');
const { askEnv, askOfJob, createChatRunner, readCheckoutFacts, turnArgs } = require('./chat-runner');
const { childEnv } = require('./chat-turn');
const { ASK_BACKEND_FALLBACK_CAPABILITY, CAPABILITIES, askChatCapable, checkoutWaitMs, modelOf, chatOf, createAskChat, codexSourceRefusal, failureReason, turnResult, withFallbackNotice, withReadOnlyNotice } = require('./ask-chat');

const execFile = promisify(execFileCb);
const RUN = 'runaaaa0001';
const THREAD = 'threadaaaa01';
const PNG64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]).toString('base64');

test('an ask turn denies wakeups and crons and appends the system prompt; a plain turn does neither', () => {
  const ask = turnArgs(null, 'bypassPermissions', { ask: { threadId: THREAD, systemPrompt: 'RULES' } });
  assert.deepEqual(ask.slice(ask.indexOf('--disallowedTools'), ask.indexOf('--disallowedTools') + 2), ['--disallowedTools', 'ScheduleWakeup CronCreate']);
  assert.deepEqual(ask.slice(ask.indexOf('--append-system-prompt'), ask.indexOf('--append-system-prompt') + 2), ['--append-system-prompt', 'RULES']);
  assert.equal(ask[ask.indexOf('--permission-mode') + 1], 'bypassPermissions');
  const plain = turnArgs(null, 'bypassPermissions');
  assert.ok(!plain.includes('--disallowedTools') && !plain.includes('--append-system-prompt'));
  const person = turnArgs('sess-1234-abcd', 'bypassPermissions', { ask: { threadId: THREAD, systemPrompt: '' } });
  assert.ok(person.includes('--disallowedTools') && !person.includes('--append-system-prompt'));
  assert.deepEqual(person.slice(-2), ['--resume', 'sess-1234-abcd']);
});

test('an auto ask turn may push its own branch; no other turn gets allow rules', () => {
  const allowed = args => (args.includes('--allowedTools') ? args[args.indexOf('--allowedTools') + 1] : null);
  const push = { threadId: THREAD, systemPrompt: 'RULES', push: true, branch: 'termag-ada/threadaaaa01' };
  const auto = turnArgs(null, 'auto', { ask: push });
  assert.equal(allowed(auto), 'Bash(git push origin HEAD:termag-ada/threadaaaa01)');
  assert.equal(auto[auto.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(allowed(turnArgs(null, 'bypassPermissions', { ask: push })), null, 'bypass needs none');
  assert.equal(allowed(turnArgs(null, 'dontAsk', { ask: push })), null, 'dontAsk has no Bash');
  assert.equal(allowed(turnArgs(null, 'auto', { ask: { ...push, push: undefined } })), null, 'a bundle clone does not push');
  assert.equal(allowed(turnArgs(null, 'auto', { ask: { ...push, branch: undefined } })), null, 'no branch, no rule');
  assert.equal(allowed(turnArgs(null, 'auto', { ask: { ...push, branch: 'x) Bash(rm' } })), null, 'a branch that would break the rule is dropped');
  assert.equal(allowed(turnArgs(null, 'auto', { ask: { ...push, branch: 'termag-ada/../main' } })), null, 'the same check as isPushBranch');
  assert.equal(allowed(turnArgs(null, 'auto')), null, 'a plain auto turn gets none');
});

test('an ask job is checked, and its commits are the asker\'s', () => {
  assert.equal(askOfJob(null), null);
  assert.throws(() => askOfJob({ threadId: '../x' }), /threadId/);
  assert.throws(() => askOfJob({ threadId: THREAD, runId: 'NOPE!' }), /runId/);
  const a = askOfJob({ threadId: THREAD, runId: RUN, gitName: 'Ada\n<x>', gitEmail: ' ada@example.com\n' });
  assert.deepEqual(askEnv(a), {
    GIT_AUTHOR_NAME: 'Ada  x', GIT_AUTHOR_EMAIL: 'ada@example.com',
    GIT_COMMITTER_NAME: 'Ada  x', GIT_COMMITTER_EMAIL: 'ada@example.com',
    TERMAG_ASK_THREAD: THREAD,
  });
  assert.deepEqual(askEnv({ threadId: THREAD, gitEmail: '' }), { TERMAG_ASK_THREAD: THREAD });
  const pr = askOfJob({ threadId: THREAD, prBodyFile: '/c/repo/.git/termag-pr-body.md', prDir: 'relative/prs' });
  assert.equal(pr.prDir, undefined, 'a PR path must be absolute');
  assert.deepEqual(askEnv(pr), { TERMAG_ASK_PR_BODY_FILE: '/c/repo/.git/termag-pr-body.md', TERMAG_ASK_THREAD: THREAD });
  assert.equal(askOfJob({ threadId: THREAD, prDir: '/c/repo/.git/x\ny' }).prDir, undefined);
  const push = askOfJob({ threadId: THREAD, push: true, branch: 'termag-ada/t', notice: ' converted ' });
  assert.deepEqual([push.push, push.branch, push.notice], [true, 'termag-ada/t', 'converted']);
  assert.equal(askOfJob({ threadId: THREAD, push: true, branch: '$(evil)' }).branch, undefined, 'a branch the fix would put in a command is checked');
  assert.equal(askOfJob({ threadId: THREAD, branch: 'termag-ada/t' }).branch, undefined, 'only a push-mode clone has a branch');
  assert.equal(askOfJob({ threadId: THREAD, notice: 'x </termag-box-notice> y' }).notice, undefined, 'a notice cannot close its own tag');
  const env = childEnv({ PATH: '/x', TMUX: 't' }, '/y', null, {
    GIT_AUTHOR_EMAIL: 'a@b', TERMAG_ASK_PR_BODY_FILE: '/c/b.md', TERMAG_ASK_PR_DIR: '/c/prs', TERMAG_ASK_THREAD: THREAD, LD_PRELOAD: '/evil.so',
  });
  assert.equal(env.TERMAG_ASK_THREAD, THREAD, 'termag-pr-body marks a PR the run opens with its thread');
  assert.equal(env.GIT_AUTHOR_EMAIL, 'a@b');
  assert.equal(env.TERMAG_ASK_PR_BODY_FILE, '/c/b.md');
  assert.equal(env.TERMAG_ASK_PR_DIR, '/c/prs');
  assert.equal(env.LD_PRELOAD, undefined, 'only the git identity and the PR paths come from a turn\'s env');
  assert.equal(env.TMUX, undefined);
});

test('a Codex ask carries the source checkout\'s verdict into its turn', () => {
  assert.equal(askOfJob({ threadId: THREAD }).codexTreeRefused, undefined, 'a Claude ask has none');
  const refused = askOfJob({ threadId: THREAD, codexTreeRefused: 'Codex runs only on the project\'s own tree' });
  assert.equal(refused.codexTreeRefused, 'Codex runs only on the project\'s own tree', 'the clone\'s own check cannot make it');
  assert.equal(askOfJob({ threadId: THREAD, codexTreeRefused: 'x'.repeat(5000) }).codexTreeRefused.length, 2000, 'a verdict is capped');
  assert.equal(askOfJob({ threadId: THREAD, codexTreeRefused: 42 }).codexTreeRefused, undefined, 'only a string is a verdict');
  assert.equal(askOfJob({ threadId: THREAD, codexTreeRefused: '' }).codexTreeRefused, undefined);
});

test('the source checkout is judged for a Codex ask, and an unreadable one is refused', async () => {
  const facts = { repo: true, branch: 'vk/x', originUrl: 'git@github.com:acme/app.git', upstreamRef: null, upstreamMerge: null, mainWorktree: true, startedOnOrigin: 'origin/main' };
  assert.equal(await codexSourceRefusal('/c/x', { engine: 'claude' }, async () => facts), null, 'a Claude ask is not gated here');
  assert.equal(await codexSourceRefusal(null, { engine: 'codex' }, async () => facts), null, 'no source, no verdict');
  assert.equal(await codexSourceRefusal('/c/x', { engine: 'codex' }, async () => facts), null, 'the project\'s own tree');
  assert.equal(
    await codexSourceRefusal('/c/x', { engine: 'codex' }, async () => { throw new Error('not a checkout'); }),
    'Codex runs only on the project\'s own tree, and here the checkout was not checked. It runs with Full access and takes the tree\'s AGENTS.md and skills as instructions, so termag doesn\'t run it on code that isn\'t the project\'s; pick a Claude model for this chat',
    'a checkout that could not be read is refused, not run',
  );
  assert.match(
    await codexSourceRefusal('/c/x', { engine: 'codex' }, async () => ({ ...facts, codexConfigChanged: { ref: 'origin/main', files: ['AGENTS.md'] } })),
    /^Codex runs only on the project's own tree.*differs from origin\/main \(AGENTS\.md\)/,
    'a tree Codex reads differently from origin is refused',
  );
});

test('the reply of a turn is Claude\'s last result, else an error that keeps the session', () => {
  const ok = turnResult([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'sess-1234-abcd', num_turns: 2 }),
    JSON.stringify({ type: 'turn-end', exitCode: 0 }),
  ].join('\n'));
  assert.equal(ok.result, 'done');
  const lost = turnResult([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }),
    JSON.stringify({ type: 'runner-error', message: 'Claude exited 3' }),
  ].join('\n'));
  assert.equal(lost.is_error, true);
  assert.equal(lost.subtype, 'error_turn_stopped');
  assert.equal(lost.session_id, 'sess-1234-abcd');
  assert.match(lost.result, /stopped before Claude answered\. Claude exited 3/);
  assert.equal(failureReason({ stderr: 'x\nt[r]: failed: no checkout\n' }), 'no checkout');
});

// tmux as a Set; a turn "runs" until the test finishes it.
function box() {
  const sessions = new Set();
  const procs = new Map();
  return {
    sessions, procs,
    startProcess: async (meta, dir) => {
      sessions.add(meta.session);
      fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-start', text: meta.text })}\n`);
      fs.writeFileSync(path.join(dir, 'claude.pid'), '4242');
      procs.set(meta.turnId, { meta, dir });
    },
    finish(turnId, events = []) {
      const { meta, dir } = procs.get(turnId);
      fs.appendFileSync(path.join(dir, 'events.jsonl'), [...events, { type: 'turn-end', exitCode: 0 }].map(e => `${JSON.stringify(e)}\n`).join(''));
      fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code: 0 }));
      sessions.delete(meta.session);
    },
    sessionAlive: async name => sessions.has(name),
  };
}

function runner(home, b, hooks = {}) {
  return createChatRunner({
    home, username: 'alice', claudeBin: '/bin/claude', env: { PATH: '/usr/bin' },
    send: () => true, startProcess: b.startProcess, sessionAlive: b.sessionAlive, signalPid: () => {},
    stopSession: async name => { b.sessions.delete(name); }, pidAlive: () => false, interruptGraceMs: 5,
    readCheckout: async () => ({ repo: true, branch: 'ask', originUrl: null }),
    telemetrySettings: async () => null,
    ...hooks,
  });
}

const askJob = (runId, text = 'please look', extra = {}) => ({
  chatKey: 'p1--wsask', cwd: '/clone/repo', text, projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask',
  permissionMode: 'bypassPermissions', ask: { threadId: THREAD, ...(runId ? { runId } : {}), systemPrompt: 'RULES', gitEmail: 'ada@example.com' }, ...extra,
});

test('the runner hands an ask\'s finished turn to the hook once, before it is done; a person\'s turn has no run to report', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const done = [];
  const r = runner(home, b, { onTurnDone: async (meta, dir) => { done.push([meta.ask.runId, fs.existsSync(path.join(dir, 'done'))]); } });
  const { turnId } = await r.sendMessage(askJob(RUN));
  const meta = b.procs.get(turnId).meta;
  assert.equal(meta.mode, 'bypassPermissions', 'a clone with no origin is its own tree: the owner\'s mode stands');
  assert.equal(meta.configDir, undefined, 'and the owner\'s own settings load, as under termag-subagent-run');
  assert.equal(meta.env.GIT_AUTHOR_EMAIL, 'ada@example.com');
  assert.ok(meta.path.split(':').includes(path.join(home, '.local/bin')));
  assert.equal(r.findAsk(RUN).state, 'running');
  await r.sendMessage(askJob(null, 'a person follows up', { liveInput: true }));
  b.finish(turnId, [{ type: 'result', result: 'answer', is_error: false }]);
  await r.poll();
  await r.poll();
  assert.deepEqual(done, [[RUN, false]]);
  assert.equal(r.findAsk(RUN), null);
  const person = [...b.procs.values()].find(p => p.meta.turnId !== turnId);
  assert.equal(person.meta.text, 'a person follows up');
  // ask-chat-steer-v1: the owner's own turn in an ask's chat reads their next messages, as any chat's does.
  assert.equal(person.meta.live, true, 'the person\'s turn is live');
  b.finish(person.meta.turnId, []);
  await r.poll();
  assert.equal(done.length, 1);
});

test('an ask\'s clone that gained an origin it does not track runs read-only, and says why and how to recover', async () => {
  // Thread cmvsovavv0wi0nyiwjj48ugzn: its first turn ran `git remote add origin` to merge
  // origin/main, and every follow-up after it had only Read, Grep and Glob, silently. The tree
  // may hold a fetched PR head, so it keeps the read-only gate (Security Agent, #940): neither
  // bypassPermissions nor auto's shell. What changes is that the turn says so.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const git = (cwd, ...args) => execFile('git', ['-C', cwd, ...args]);
  const makeClone = async (dir, origin = true) => {
    fs.mkdirSync(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', 'ask');
    await git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
    if (origin) await git(dir, 'remote', 'add', 'origin', 'https://github.com/example-org/termag.git');
  };
  const clone = path.join(home, '.termag/subagent/threads', THREAD, 'repo');
  const fresh = path.join(home, '.termag/subagent/threads', 'threadbbbb02', 'repo');
  const elsewhere = path.join(home, 'plain/repo');
  await makeClone(clone);
  await makeClone(fresh, false);
  await makeClone(elsewhere);
  const b = box();
  const r = runner(home, b, { readCheckout: null });
  const metaOf = async (job) => { const { turnId } = await r.sendMessage(job); const m = b.procs.get(turnId).meta; b.finish(turnId, []); await r.poll(); return m; };

  const followUp = await metaOf(askJob(RUN, 'follow up', { cwd: clone }));
  assert.equal(followUp.mode, 'dontAsk');
  assert.deepEqual(followUp.args.slice(followUp.args.indexOf('--tools'), followUp.args.indexOf('--tools') + 2), ['--tools', 'Read,Grep,Glob']);
  // In the ask's clone the reason names the remote and the way back.
  assert.equal(followUp.readOnly, 'the checkout has an origin but branch ask tracks none of its branches (a run added a git remote to the thread\'s clone)');
  // The way back is the turn's fix, so the notice offers it instead of calling the refusal on purpose.
  assert.equal(followUp.readOnlyFix, `remove that remote (\`git -C ${clone} remote remove origin\`)`);
  const reply = withReadOnlyNotice({ type: 'result', result: 'I have no Bash tool.' }, followUp.readOnly, followUp.readOnlyFix).result;
  assert.match(reply, /^\[termag: this turn ran read-only, with only Read, Grep and Glob, because the checkout has an origin but branch ask tracks none of its branches .*To give it its tools back, on the box, remove that remote .*remote remove origin.*\]\n\nI have no Bash tool\.$/);
  assert.equal(withReadOnlyNotice({ result: 'ok' }, undefined).result, 'ok');

  // A clone that never gained an origin is the project's own tree, as before.
  assert.equal((await metaOf(askJob('runaaaa0003', 'first', { cwd: fresh, ask: { threadId: 'threadbbbb02', runId: 'runaaaa0003' } }))).mode, 'bypassPermissions');
  // Any other checkout in that state: read-only, with the plain reason.
  const other = await metaOf(askJob('runaaaa0002', 'elsewhere', { chatKey: 'p1--other', cwd: elsewhere }));
  assert.equal(other.mode, 'dontAsk');
  assert.equal(other.readOnly, 'the checkout has an origin but branch ask tracks none of its branches');
});

test('an ask\'s clone on a detached HEAD, or a push-mode one off its upstream, says the real cause and the real way back', async () => {
  // Threads cmvy4fduifexj979q1pqbrxco and cmvzh0di9039ex3epw3x8cwzz: a detached HEAD was
  // reported as "a run added a git remote", with `remote remove origin` as the fix, which in a
  // push-mode clone would drop the origin termag gave it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const git = (cwd, ...args) => execFile('git', ['-C', cwd, ...args]);
  const makeClone = async (thread, branch) => {
    const dir = path.join(home, '.termag/subagent/threads', thread, 'repo');
    fs.mkdirSync(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', branch);
    await git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
    await git(dir, 'remote', 'add', 'origin', 'https://github.com/example-org/termag.git');
    return dir;
  };
  const b = box();
  const r = runner(home, b, { readCheckout: null });
  const metaOf = async (job) => { const { turnId } = await r.sendMessage(job); const m = b.procs.get(turnId).meta; b.finish(turnId, []); await r.poll(); return m; };
  const onThread = (thread, runId, cwd, ask = {}) => askJob(runId, 'follow up', { chatKey: `p1--${thread}`, cwd, ask: { threadId: thread, runId, ...ask } });

  // A clone from before ask-push-v1, detached: the HEAD is the cause, and `ask` the way back.
  const old = await makeClone('threaddddd01', 'ask');
  await git(old, 'checkout', '-q', '--detach');
  const o = await metaOf(onThread('threaddddd01', 'runddddd0001', old));
  assert.equal(o.mode, 'dontAsk');
  assert.equal(o.readOnly, 'HEAD is detached');
  assert.equal(o.readOnlyFix, `switch the thread's clone back to its branch (\`git -C ${old} switch ask\`)`);

  // A push-mode clone, detached: its own branch, and its origin stays.
  const push = await makeClone('threaddddd02', 'termag-ada/threaddddd02');
  await git(push, 'checkout', '-q', '--detach');
  const p = await metaOf(onThread('threaddddd02', 'runddddd0002', push, { push: true, branch: 'termag-ada/threaddddd02' }));
  assert.equal(p.readOnly, 'HEAD is detached');
  assert.equal(p.readOnlyFix, `switch the thread's clone back to its branch (\`git -C ${push} switch termag-ada/threaddddd02\`)`);

  // A push-mode clone on a branch that tracks nothing: no "a run added a git remote".
  await git(push, 'switch', '-q', 'termag-ada/threaddddd02');
  const u = await metaOf(onThread('threaddddd02', 'runddddd0003', push, { push: true, branch: 'termag-ada/threaddddd02' }));
  assert.equal(u.readOnly, 'the checkout has an origin but branch termag-ada/threaddddd02 tracks none of its branches');
  assert.doesNotMatch(u.readOnlyFix, /remote remove/);
  assert.match(u.readOnlyFix, /git push -u origin termag-ada\/threaddddd02/);
});

test('cancel takes one ask out of its queue, or stops its turn without reporting, keeping what waits behind it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const done = [];
  const drops = [];
  const r = runner(home, b, { onTurnDone: async meta => { done.push(meta.ask.runId); }, onDropped: jobs => drops.push(...jobs.map(j => j.ask.runId)) });
  const { turnId } = await r.sendMessage(askJob(RUN));
  await r.sendMessage(askJob('runaaaa0002', 'second'));
  await r.sendMessage(askJob('runaaaa0003', 'third'));
  assert.deepEqual(r.findAsk('runaaaa0002'), { state: 'queued', chatKey: 'p1--wsask' });
  assert.deepEqual(await r.cancelAsk('runaaaa0002'), { stopped: true, queued: true });
  assert.equal(r.findAsk('runaaaa0002'), null);
  const stop = await r.cancelAsk(RUN);
  assert.equal(stop.stopped, true);
  b.finish(turnId, []);
  await r.poll();
  await r.poll();
  assert.deepEqual(done, [], 'a canceled turn is not reported');
  assert.ok([...b.procs.values()].some(p => p.meta.text === 'third'), 'the ask behind it runs');
  await r.clear('p1--wsask');
  assert.deepEqual(drops, []);
  await r.sendMessage(askJob('runaaaa0004', 'fourth'));
  await r.sendMessage(askJob('runaaaa0005', 'fifth'));
  await r.clear('p1--wsask');
  assert.deepEqual(drops, ['runaaaa0004', 'runaaaa0005'], 'a cleared chat\'s queued asks go to the drop hook');
});

// ── ask-chat.js with a stand-in termag-subagent-run ─────────────────────────────

const FAKE_RUNNER = `#!/bin/sh
# Phases: ask-chat-v1
mode=$1; job=$2
echo "$*" >> "$HOME/runner-calls"
case $mode in
  --prepare)
    if [ -f "$HOME/prepare-fails" ]; then echo "x: failed: $(cat "$HOME/prepare-fails")" >&2; exit 1; fi
    # prepare-hangs: a clone that takes its time, with git as a child (as the real one, it holds the lock).
    if [ -f "$HOME/prepare-hangs" ]; then
      trap 'exit 143' TERM
      sleep 60 & echo $! > "$HOME/prepare-child"; echo $$ > "$HOME/prepare-pid"
      wait; exit 1
    fi
    cp "$job" "$HOME/last-prepare-job.json"
    t=$(sed -n 's/.*"threadId":"\\([a-z0-9]*\\)".*/\\1/p' "$job")
    fresh=false; [ -d "$HOME/threads/$t/repo" ] || fresh=true
    mkdir -p "$HOME/threads/$t/repo"
    # prepare-push: a push-mode clone (ask-push-v1), which has no PR description files;
    # prepare-notice: one converted for this turn, with the notice the turn is told.
    if [ -f "$HOME/prepare-push" ] && [ -f "$HOME/prepare-notice" ]; then
      printf '{"repoDir":"%s","base":"b","repo":"o/r","fresh":%s,"push":true,"branch":"termag-ada/t","notice":"%s"}\\n' "$HOME/threads/$t/repo" "$fresh" "$(cat "$HOME/prepare-notice")"
    # prepare-timed: a new clone the runner timed (cloneSeconds).
    elif [ -f "$HOME/prepare-push" ] && [ -f "$HOME/prepare-timed" ]; then
      printf '{"repoDir":"%s","base":"b","repo":"o/r","fresh":%s,"push":true,"branch":"termag-ada/t","cloneSeconds":%s}\\n' "$HOME/threads/$t/repo" "$fresh" "$(cat "$HOME/prepare-timed")"
    elif [ -f "$HOME/prepare-push" ]; then
      printf '{"repoDir":"%s","base":"b","repo":"o/r","fresh":%s,"push":true,"branch":"termag-ada/t"}\\n' "$HOME/threads/$t/repo" "$fresh"
    # prepare-prdir: the prDir this runner names (else it names none, as before the PR paths).
    elif [ -f "$HOME/prepare-prdir" ]; then
      printf '{"repoDir":"%s","base":"b","repo":"o/r","fresh":%s,"prBodyFile":"%s","prDir":"%s"}\\n' "$HOME/threads/$t/repo" "$fresh" "$HOME/threads/$t/repo/.git/termag-pr-body.md" "$(cat "$HOME/prepare-prdir")"
    else
      printf '{"repoDir":"%s","base":"b","repo":"o/r","fresh":%s}\\n' "$HOME/threads/$t/repo" "$fresh"
    fi ;;
  --report) cp "$3" "$HOME/reported.json"; rm -f "$job" ;;
  --fail) printf '%s' "$3" > "$HOME/failed.txt"; rm -f "$job" ;;
esac
`;

function askBox({ log, launchSettings, stateRoot, agentConfig, spawned } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/termag-subagent-run'), FAKE_RUNNER, { mode: 0o755 });
  fs.mkdirSync(path.join(home, 'proj'));
  const b = box();
  let a = null;
  const chats = runner(home, b, { onTurnDone: (m, d) => a.onTurnDone(m, d), onDropped: j => a.onDropped(j), ...(launchSettings ? { launchSettings } : {}), ...(stateRoot ? { stateDir: stateRoot } : {}) });
  const env = { ...process.env, HOME: home };
  a = createAskChat({
    home, chats, stateRoot, agentConfig,
    spawn: (cmd, args, opts) => { if (spawned) spawned.push({ args, env: opts.env }); return spawn(cmd, args, { ...opts, env }); },
    ...(log ? { log } : {}),
  });
  return { home, b, chats, a };
}

const runMsg = (runId, extra = {}) => ({
  runId, threadId: THREAD, prompt: 'please look', systemPrompt: 'RULES', gitName: 'Ada', gitEmail: 'ada@example.com',
  resumeSessionId: null, baseSha: null,
  chat: { chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask' }, ...extra,
});

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

test('ask-chat: a push-mode clone\'s turn gets the thread, and no PR description files', async () => {
  const { home, b, a } = askBox();
  fs.writeFileSync(path.join(home, 'prepare-push'), '');
  a.startRun(runMsg(RUN, { pushBranch: 'termag-ada/t' }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.equal(proc.meta.env.TERMAG_ASK_THREAD, THREAD);
  assert.equal(proc.meta.env.TERMAG_ASK_PR_BODY_FILE, undefined);
  assert.equal(proc.meta.env.TERMAG_ASK_PR_DIR, undefined);
  const job = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.equal(job.pushBranch, 'termag-ada/t', '--prepare reads the branch from the job');
  assert.equal(proc.meta.ask.push, true, 'the chat runner knows the clone is push-mode');
  assert.equal(proc.meta.ask.branch, 'termag-ada/t');
  assert.equal(fs.readFileSync(path.join(proc.dir, 'prompt.txt'), 'utf8'), 'please look', 'a clone not converted tells the turn nothing');
});

test("ask-chat: under a state_dir the jobs live there, and every runner phase is given that folder and this agent's config", async () => {
  const spawned = [];
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-state-'));
  const stateRoot = path.join(base, 'state');
  const agentConfig = path.join(base, 'agent.config.json');
  const { home, b, a, chats } = askBox({ stateRoot, agentConfig, spawned });
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.ok(fs.existsSync(path.join(stateRoot, 'subagent/jobs', `${RUN}.json`)));
  assert.equal(fs.existsSync(path.join(home, '.termag/subagent')), false);
  assert.equal(path.dirname(proc.dir), path.join(stateRoot, 'chats', 'turns'));
  assert.equal(a.status({ runId: RUN }).known, true);
  b.finish(proc.meta.turnId, [{ type: 'result', result: 'answer', is_error: false }]);
  await until(async () => { await chats.poll(); return spawned.some(s => s.args[0] === '--report'); });
  for (const s of spawned) {
    assert.equal(s.env.TERMAG_STATE_DIR, stateRoot, s.args[0]);
    assert.equal(s.env.TERMAG_AGENT_CONFIG, agentConfig, s.args[0]);
  }
  assert.deepEqual(spawned.map(s => s.args[0]), ['--prepare', '--report']);
});

test('ask-chat: the agent logs how long a new thread\'s clone took, as the runner timed it', async () => {
  const lines = [];
  const { home, b, a } = askBox({ log: line => lines.push(line) });
  fs.writeFileSync(path.join(home, 'prepare-push'), '');
  fs.writeFileSync(path.join(home, 'prepare-timed'), '2.4');
  a.startRun(runMsg(RUN, { pushBranch: 'termag-ada/t' }), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  assert.ok(lines.includes(`[ASK] run ${RUN}: the thread's clone took 2.4s`), lines.join('\n'));
});

test('ask-chat: the turn that converts an older clone for pushing is told so, ahead of its message', async () => {
  // Threads cmvu5g09a1yubf7cq32w9epcj and cmvvb2y214wcebcmxjjoe4pcc: the conversion renamed `ask`
  // and the resumed session, told "commit on ask, termag publishes it", committed and stopped.
  const { home, b, a } = askBox();
  fs.writeFileSync(path.join(home, 'prepare-push'), '');
  fs.writeFileSync(path.join(home, 'prepare-notice'), 'termag converted this thread\'s clone for pushing: push it yourself');
  a.startRun(runMsg(RUN, { pushBranch: 'termag-ada/t' }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.equal(fs.readFileSync(path.join(proc.dir, 'prompt.txt'), 'utf8'),
    '<termag-box-notice>\ntermag converted this thread\'s clone for pushing: push it yourself\n</termag-box-notice>\n\nplease look');
  assert.equal(proc.meta.text, 'please look', 'the chat shows the message as sent');
});

test("ask-chat: a run the orchestrator caps (a project from a shared environment) turns as auto, never loading the checkout's config", async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN, { permissionMode: 'auto' }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  assert.equal(first.meta.mode, 'auto');
  assert.ok(first.meta.args.includes('--strict-mcp-config') && first.meta.args.includes('--setting-sources'), 'no .mcp.json, hooks or checkout settings');
  assert.deepEqual(JSON.parse(first.meta.args[first.meta.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await chats.poll();
  // A person's message in that ask's chat is capped the same way.
  const sent = await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this',
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com', permissionMode: 'dontAsk' },
  }, path.join(home, 'proj'));
  assert.equal(b.procs.get(sent.turnId).meta.mode, 'dontAsk');
  // Its prepare knows too, so a clone made again for it never gets the repo's git hooks (termag-subagent-run).
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'last-prepare-job.json'), 'utf8')).permissionMode, 'dontAsk');
});

test('ask-chat: a run launches on the model ask-run names (termag ask --model), the pinned profile on the gateway', async () => {
  assert.ok(CAPABILITIES.includes('ask-model-v1'));
  const modelArg = (args) => (args.includes('--model') ? args[args.indexOf('--model') + 1] : null);
  const opus = 'us.anthropic.claude-opus-5-5';
  // On the gateway (the owner's settings carry its CLAUDE_CODE_USE_BEDROCK): the profile, as the orchestrator sent it.
  {
    const { home, b, a } = askBox();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
    a.startRun(runMsg(RUN, { model: opus }), path.join(home, 'proj'));
    const proc = await until(() => [...b.procs.values()][0]);
    assert.equal(modelArg(proc.meta.args), opus);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8')).model, opus, 'kept on the job, for a run prepared after a restart');
  }
  // Off it (a box-level skip), the profile goes in as its alias, which Claude Code's own login takes.
  {
    const { home, b, a } = askBox();
    a.startRun(runMsg(RUN, { model: opus }), path.join(home, 'proj'));
    assert.equal(modelArg((await until(() => [...b.procs.values()][0])).meta.args), 'opus');
  }
  // None, or one this runner can't launch: no --model, the box's default, as before --model.
  for (const model of [undefined, 'gpt-5; rm -rf /', 42]) {
    const { home, b, a } = askBox();
    a.startRun(runMsg(RUN, model === undefined ? {} : { model }), path.join(home, 'proj'));
    assert.equal(modelArg((await until(() => [...b.procs.values()][0])).meta.args), null);
  }
});

test('ask-chat: an ask\'s effort (termag ask --effort) is its turn\'s --effort, kept on the job; anything else is none', async () => {
  assert.ok(CAPABILITIES.includes('ask-effort-v1'));
  const effortArg = (args) => (args.includes('--effort') ? args[args.indexOf('--effort') + 1] : null);
  {
    const { home, b, a } = askBox();
    a.startRun(runMsg(RUN, { model: 'opus', effort: 'xhigh' }), path.join(home, 'proj'));
    const proc = await until(() => [...b.procs.values()][0]);
    assert.equal(effortArg(proc.meta.args), 'xhigh');
    const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
    assert.equal(kept.effort, 'xhigh', 'kept on the job, for a run prepared after a restart');
  }
  for (const effort of [undefined, 'default', 'ultra', '--model x', 7]) {
    const { home, b, a } = askBox();
    a.startRun(runMsg(RUN, effort === undefined ? {} : { effort }), path.join(home, 'proj'));
    assert.equal(effortArg((await until(() => [...b.procs.values()][0])).meta.args), null, `no --effort for ${String(effort)}`);
  }
});

test('ask-chat: a run on Fireworks (termag ask --model fireworks:<id>) goes to the runner on that backend, as an ask', async () => {
  assert.ok(CAPABILITIES.includes('ask-backend-v1'));
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const FAST = 'accounts/fireworks/models/deepseek-v4p1-flash';
  const FW = { env: { ANTHROPIC_BASE_URL: 'https://gw/fireworks/inference', ANTHROPIC_MODEL: KIMI }, apiKeyHelper: '/h' };
  const asked = [];
  const { home, b, a, chats } = askBox({ launchSettings: async x => { asked.push(x); return FW; } });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI, fastModel: FAST, context: 262144 }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  const args = proc.meta.args;
  assert.deepEqual(asked, [{ backend: 'fireworks', model: KIMI, fastModel: FAST, context: 262144 }], "the backend's launch settings, for its model, fast model and window");
  assert.equal(proc.meta.backend, 'fireworks');
  assert.equal(args[args.indexOf('--model') + 1], KIMI);
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://gw/fireworks/inference', 'one --settings, the backend\'s');
  // Still an ask's turn: its system prompt, and no wakeup or cron to keep claude -p up.
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'ScheduleWakeup CronCreate');
  assert.ok(args[args.indexOf('--append-system-prompt') + 1].includes('RULES'));
  assert.equal(proc.meta.ask.runId, RUN);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.deepEqual([kept.backend, kept.model, kept.fastModel, kept.context], ['fireworks', KIMI, FAST, 262144], 'kept on the job, for a run prepared after a restart');
  b.finish(proc.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: proc.meta.cwd });
  await chats.poll();
  // A person's message in the thread's chat, which keeps Fireworks: the same backend.
  const sent = await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this',
    backend: 'fireworks', model: KIMI, ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  const second = b.procs.get(sent.turnId);
  assert.equal(second.meta.backend, 'fireworks');
  assert.equal(second.meta.args[second.meta.args.indexOf('--model') + 1], KIMI);
});

test('ask-chat: a Vercel ask and chat follow-up launch with the selected model and context', async () => {
  const model = 'meta/muse-ember';
  const displayId = `claude-code/${model}[1m]`;
  const choice = { backend: 'vercel', model, fastModel: model, context: 1_048_576, models: 'W10=' };
  const asked = [];
  const { home, b, a, chats } = askBox({ launchSettings: async fields => {
    asked.push(fields);
    return { env: { ANTHROPIC_MODEL: displayId }, apiKeyHelper: '/h' };
  } });
  a.startRun(runMsg(RUN, choice), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.deepEqual(asked, [choice]);
  assert.equal(proc.meta.backend, 'vercel');
  assert.equal(proc.meta.args[proc.meta.args.indexOf('--model') + 1], displayId);
  b.finish(proc.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: proc.meta.cwd });
  await chats.poll();
  const sent = await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this',
    ...choice, ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  const second = b.procs.get(sent.turnId);
  assert.equal(second.meta.backend, 'vercel');
  assert.equal(second.meta.args[second.meta.args.indexOf('--model') + 1], displayId);
});

test('ask-chat: a run on Codex (ask-codex-v1) goes to the chat runner on the codex engine, its profile and gateway, kept on the job; a person\'s message there too', async () => {
  assert.ok(CAPABILITIES.includes('ask-codex-v1'));
  const SOL = 'us.openai.gpt-6.2-sol';
  const GATEWAY = 'https://gateway.example.test/openai/v1';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-codex-'));
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/termag-subagent-run'), FAKE_RUNNER, { mode: 0o755 });
  fs.mkdirSync(path.join(home, 'proj'));
  const sent = [];
  const sessions = new Map();
  const chats = {
    readSession: k => sessions.get(k) || {}, setSession: (k, v) => sessions.set(k, v),
    sendMessage: async m => { sent.push(m); return { turnId: 't1' }; },
  };
  const env = { ...process.env, HOME: home };
  const a = createAskChat({ home, chats, spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, env }) });
  a.startRun(runMsg(RUN, { engine: 'codex', model: SOL, codexGateway: GATEWAY, effort: 'high', live: true }), path.join(home, 'proj'));
  await until(() => sent.length);
  assert.deepEqual([sent[0].engine, sent[0].model, sent[0].codexGateway, sent[0].permissionMode, sent[0].effort], ['codex', SOL, GATEWAY, 'bypassPermissions', 'high']);
  assert.equal(sent[0].ask.systemPrompt, 'RULES');
  assert.equal(sent[0].ask.runId, RUN);
  assert.equal(sent[0].backend, undefined);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.deepEqual([kept.engine, kept.model, kept.codexGateway, kept.effort], ['codex', SOL, GATEWAY, 'high'], 'kept on the job, for a run prepared after a restart');
  // A Claude tier or a Fireworks id is no Codex profile: dropped, so the runner refuses the turn (no profile) rather than guess.
  sent.length = 0;
  await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this',
    engine: 'codex', model: 'opus', codexGateway: GATEWAY, ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  assert.deepEqual([sent[0].engine, sent[0].model, sent[0].codexGateway], ['codex', undefined, GATEWAY]);
});

test('ask-chat: a Fireworks run with tool search (fireworks-tool-search-enabled) keeps it on the job and hands it to the launch settings', async () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const FW = { env: { ANTHROPIC_BASE_URL: 'https://gw/fireworks/inference', ANTHROPIC_MODEL: KIMI }, apiKeyHelper: '/h' };
  const asked = [];
  const { home, b, a } = askBox({ launchSettings: async x => { asked.push(x); return FW; } });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI, toolSearch: true }), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  assert.deepEqual(asked, [{ backend: 'fireworks', model: KIMI, toolSearch: true }]);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.equal(kept.toolSearch, true, 'kept on the job, for a run prepared after a restart');
});

test('ask-chat: tool search is only for a backend, and only a true one', async () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const asked = [];
  const { home, b, a } = askBox({ launchSettings: async x => { asked.push(x); return { env: {}, apiKeyHelper: '/h' }; } });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI, toolSearch: 'yes' }), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  assert.deepEqual(asked, [{ backend: 'fireworks', model: KIMI }]);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.equal('toolSearch' in kept, false);
});

test('ask-chat: a Fireworks run on a box where Fireworks is not set up fails with the reason, never on Claude', async () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const { home, b, a, chats } = askBox({ launchSettings: async () => { throw new Error('fireworks is not ready on this box: skipped on this box'); } });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI }), path.join(home, 'proj'));
  const outcome = () => ['reported.json', 'failed.txt'].map(f => path.join(home, f)).filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8')).join('');
  const reported = await until(async () => { await chats.poll(); return outcome(); });
  assert.equal(b.procs.size, 0, 'no Claude was started');
  assert.match(reported, /fireworks is not ready on this box: skipped on this box/);
});

test('ask-backend-fallback-v1: modelOf passes a Fireworks run\'s fallback (no model, or a Claude one) and drops any other', () => {
  assert.ok(CAPABILITIES.includes('ask-backend-fallback-v1'));
  assert.equal(ASK_BACKEND_FALLBACK_CAPABILITY, 'ask-backend-fallback-v1');
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const of = extra => modelOf({ backend: 'fireworks', model: KIMI, ...extra }).backendFallback;
  assert.deepEqual(of({ backendFallback: { model: null } }), { model: null });
  assert.deepEqual(of({ backendFallback: {} }), { model: null }, 'no model is the box\'s default');
  assert.deepEqual(of({ backendFallback: { model: 'sonnet' } }), { model: 'sonnet' });
  assert.deepEqual(of({ backendFallback: { model: 'us.anthropic.claude-sonnet-5-5' } }), { model: 'us.anthropic.claude-sonnet-5-5' });
  for (const bad of [undefined, null, true, 'sonnet', [], { model: KIMI }, { model: 'gpt-6' }, { model: 'opus;rm -rf' }]) {
    assert.equal(of({ backendFallback: bad }), undefined, `fallback ${JSON.stringify(bad)}`);
  }
  assert.equal(modelOf({ backend: 'vercel', model: 'anthropic/claude-x', backendFallback: { model: null } }).backendFallback, undefined, 'Fireworks only');
  assert.equal(modelOf({ model: 'sonnet', backendFallback: { model: null } }).backendFallback, undefined, 'none without a backend');
  // Applied twice (the job keeps modelOf(msg), the send takes modelOf(job)): the same.
  const once = modelOf({ backend: 'fireworks', model: KIMI, backendFallback: { model: 'sonnet' } });
  assert.deepEqual(modelOf(once), once);
});

test('ask-backend-fallback-v1: a reply says where a defaulted turn ran, and a fallback leads it with a line', () => {
  const r = { type: 'result', result: 'the answer', is_error: false };
  assert.equal(withFallbackNotice(r, {}), r, 'a turn without a fallback: unchanged');
  assert.equal(withFallbackNotice(r, { ranOn: 'bedrock' }), r);
  assert.deepEqual(withFallbackNotice(r, { ranOn: 'fireworks' }), { ...r, ranOn: 'fireworks' });
  const fell = withFallbackNotice(r, { ranOn: 'claude', fellBack: true, fallbackReason: 'fireworks is not ready on this box: skipped on this box' });
  assert.equal(fell.ranOn, 'claude');
  assert.equal(fell.fellBack, true);
  assert.equal(fell.fallbackReason, 'fireworks is not ready on this box: skipped on this box');
  assert.equal(fell.result, "[termag: Fireworks, termag's default, could not start on this box (fireworks is not ready on this box: skipped on this box), so this turn ran on Claude.]\n\nthe answer");
  // A turn whose start says it never had a process ran nowhere, even with the fallback still in its meta (a meta.json
  // the runner couldn't rewrite): no notice, no ranOn.
  const fellMeta = { ranOn: 'claude', fellBack: true, fallbackReason: 'skipped' };
  const log = `${JSON.stringify({ type: 'turn-start', turnId: 't1', ranOn: 'claude', notStarted: true })}\n${JSON.stringify({ type: 'error', message: 'could not start the turn: tmux: no server' })}\n`;
  assert.equal(withFallbackNotice(r, fellMeta, log), r);
  assert.equal(withFallbackNotice(r, fellMeta, `${JSON.stringify({ type: 'turn-start', turnId: 't1', ranOn: 'claude' })}\n`).fellBack, true, 'a turn that started keeps it');
});

test('ask-backend-fallback-v1: a defaulted run on a box where Fireworks is not set up runs on Claude, and its report says so', async () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const { home, b, a, chats } = askBox({ launchSettings: async () => { throw new Error('fireworks is not ready on this box: skipped on this box'); } });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI, backendFallback: { model: null } }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`), 'utf8'));
  assert.deepEqual(kept.backendFallback, { model: null }, 'kept on the job, for a run prepared after a restart');
  assert.equal(proc.meta.backend, undefined, 'a Claude turn');
  assert.equal(proc.meta.args.includes('--model'), false, "an ask's fallback is the box's default model");
  assert.equal(proc.meta.ranOn, 'claude');
  assert.equal(proc.meta.fellBack, true);
  // Still an ask's turn.
  assert.ok(proc.meta.args[proc.meta.args.indexOf('--append-system-prompt') + 1].includes('RULES'));
  b.finish(proc.meta.turnId, [{ type: 'result', result: 'the answer', session_id: 'sess-1234-abcd' }]);
  const reported = await until(async () => { await chats.poll(); return fs.existsSync(path.join(home, 'reported.json')) && JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')); });
  assert.equal(reported.ranOn, 'claude');
  assert.equal(reported.fellBack, true);
  assert.match(reported.result, /^\[termag: Fireworks, termag's default, could not start on this box \(fireworks is not ready on this box: skipped on this box\), so this turn ran on Claude\.\]\n\nthe answer$/);
});

test('ask-backend-fallback-v1: a defaulted run where Fireworks is set up runs there, and its report says ranOn fireworks', async () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const FW = { env: { ANTHROPIC_BASE_URL: 'https://gw/fireworks/inference', ANTHROPIC_MODEL: KIMI }, apiKeyHelper: '/h' };
  const { home, b, a, chats } = askBox({ launchSettings: async () => FW });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: KIMI, backendFallback: { model: null } }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.equal(proc.meta.backend, 'fireworks');
  assert.equal(proc.meta.ranOn, 'fireworks');
  assert.equal(proc.meta.fellBack, undefined);
  b.finish(proc.meta.turnId, [{ type: 'result', result: 'the answer', session_id: 'sess-1234-abcd' }]);
  const reported = await until(async () => { await chats.poll(); return fs.existsSync(path.join(home, 'reported.json')) && JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')); });
  assert.equal(reported.ranOn, 'fireworks');
  assert.equal(reported.fellBack, undefined);
  assert.equal(reported.result, 'the answer');
});

test('ask-chat: a backend run with a model the runner cannot start is refused, not run on the default', async () => {
  const { home, b, a } = askBox({ launchSettings: async () => ({}) });
  a.startRun(runMsg(RUN, { backend: 'fireworks', model: 'opus' }), path.join(home, 'proj'));
  const failed = await until(() => fs.existsSync(path.join(home, 'failed.txt')) && fs.readFileSync(path.join(home, 'failed.txt'), 'utf8'));
  assert.equal(b.procs.size, 0);
  assert.match(failed, /the chat runner did not take the turn: bad backend/);
});

test('ask-chat: the capability needs a runner with the phases', () => {
  const { home } = askBox();
  assert.equal(askChatCapable(home), true);
  fs.writeFileSync(path.join(home, '.local/bin/termag-subagent-run'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(askChatCapable(home), false);
});

test('ask-chat: a run is prepared, runs as a turn in the thread\'s clone and is reported from its result', async () => {
  const { home, b, a } = askBox();
  const res = a.startRun(runMsg(RUN), path.join(home, 'proj'));
  assert.deepEqual(res, { ok: true, started: true, chat: 'p1--wsask' });
  assert.equal(a.status({ runId: RUN }).running, true);
  const proc = await until(() => [...b.procs.values()][0]);
  const repo = path.join(home, 'threads', THREAD, 'repo');
  assert.equal(proc.meta.cwd, repo);
  assert.equal(proc.meta.text, 'please look');
  assert.equal(proc.meta.ask.runId, RUN);
  assert.equal(proc.meta.mode, 'bypassPermissions');
  assert.equal(proc.meta.args.includes('--strict-mcp-config'), false, 'Claude can load the target box’s user MCP configuration');
  assert.equal(proc.meta.env.TERMAG_ASK_PR_BODY_FILE, path.join(repo, '.git/termag-pr-body.md'), 'where --report reads the PR description');
  assert.equal(proc.meta.env.TERMAG_ASK_PR_DIR, path.join(repo, '.git/termag-prs'));
  assert.equal(fs.readFileSync(path.join(home, 'threads', THREAD, 'system-prompt.txt'), 'utf8'), 'RULES');
  assert.equal(a.status({ runId: RUN }).stage, 'sent');
  b.finish(proc.meta.turnId, [{ type: 'result', subtype: 'success', is_error: false, result: 'the answer', session_id: 'sess-1234-abcd', num_turns: 1 }]);
  await a.onTurnDone(proc.meta, proc.dir);
  // Read again until whole: the stub's report can be caught half written (CI, #2688).
  const reported = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')); } catch { return null; } });
  assert.equal(reported.result, 'the answer');
  await until(() => !fs.existsSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`)));
  await a.onTurnDone(proc.meta, proc.dir);
  assert.equal(fs.readFileSync(path.join(home, 'runner-calls'), 'utf8').match(/--report/g).length, 1, 'reported once');
});

test('ask-chat: a person\'s message runs in the clone with the thread\'s prompt and no run', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await chats.poll();
  const sent = await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and also this',
    model: 'opus', images: [{ data: PNG64 }],
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  const second = b.procs.get(sent.turnId);
  assert.deepEqual(second.meta.args.slice(second.meta.args.indexOf('--model'), second.meta.args.indexOf('--model') + 2), ['--model', 'opus'], 'the project\'s model');
  assert.equal(second.meta.images.length, 1, 'the attached image goes to Claude');
  assert.equal(second.meta.cwd, first.meta.cwd);
  assert.equal(second.meta.ask.runId, undefined);
  assert.deepEqual(second.meta.args.slice(-2), ['--resume', 'sess-1234-abcd'], 'the same session, so the asker\'s next ask sees it');
  assert.ok(second.meta.args.includes('RULES'));
  assert.equal(second.meta.env.TERMAG_ASK_PR_DIR, path.join(first.meta.cwd, '.git/termag-prs'), 'a person\'s turn can describe the thread\'s PRs too');
  assert.deepEqual(fs.readdirSync(path.join(home, '.termag/subagent/jobs')).filter(f => f.startsWith('msg-')), [], 'its prepare job is gone');
});

test('ask-chat: an ask\'s run and a person\'s message in its chat both load the chat\'s own space (Bugbot, #769)', async () => {
  const { home, b, a, chats } = askBox();
  const seen = [];
  const send = chats.sendMessage;
  chats.sendMessage = m => { seen.push(m); return send(m); };
  a.startRun(runMsg(RUN, { spaceMemory: { space: 'design' } }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await chats.poll();
  await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and also this',
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' }, spaceMemory: { space: null },
  }, path.join(home, 'proj'));
  assert.deepEqual(seen.map(m => m.spaceMemory), [{ space: 'design' }, { space: null }]);
  // Without one (an older backend), none is passed: the box's default, as before.
  a.startRun(runMsg('runbbbb0001', { chat: { chatKey: 'p2--wsask', projectId: 'p2', workstream: `ask-${THREAD}`, workstreamId: 'wsask2' } }), path.join(home, 'proj'));
  await until(() => seen.length === 3);
  assert.equal(seen[2].spaceMemory, undefined);
});

test('ask-chat: the PR paths are the ones --prepare names, and only inside the clone\'s .git', async () => {
  for (const [named, want] of [['repo/.git/termag-prs', 'repo/.git/termag-prs'], ['elsewhere/prs', 'repo/.git/termag-prs']]) {
    const { home, b, a } = askBox();
    const base = path.join(home, 'threads', THREAD);
    fs.writeFileSync(path.join(home, 'prepare-prdir'), path.join(base, named));
    a.startRun(runMsg(RUN), path.join(home, 'proj'));
    const proc = await until(() => [...b.procs.values()][0]);
    assert.equal(proc.meta.env.TERMAG_ASK_PR_DIR, path.join(base, want), named);
    assert.equal(proc.meta.env.TERMAG_ASK_PR_BODY_FILE, path.join(base, 'repo/.git/termag-pr-body.md'));
  }
});

test('ask-chat: cancel during --prepare stops it and the clone under it, and nothing is reported', async () => {
  const { home, a } = askBox();
  fs.writeFileSync(path.join(home, 'prepare-hangs'), '');
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  const pidOf = f => Number(fs.readFileSync(path.join(home, f), 'utf8'));
  await until(() => fs.existsSync(path.join(home, 'prepare-child')) && fs.existsSync(path.join(home, 'prepare-pid')));
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const script = pidOf('prepare-pid'); const git = pidOf('prepare-child');
  const res = await a.cancel({ runId: RUN });
  assert.equal(res.stopped, true);
  assert.equal(res.stage, 'preparing');
  await until(() => !alive(script) && !alive(git));
  assert.ok(!alive(git), 'the clone stops with the script, so it lets go of the thread lock');
  assert.ok(!fs.existsSync(path.join(home, 'failed.txt')) && !fs.existsSync(path.join(home, 'reported.json')), 'a canceled run reports nothing');
  assert.equal(a.status({ runId: RUN }).running, false);
});

test('ask-chat: a reconnect while a run is prepared does not prepare it twice', async () => {
  const { home, a } = askBox();
  fs.writeFileSync(path.join(home, 'prepare-hangs'), '');
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  await until(() => fs.existsSync(path.join(home, 'prepare-pid')));
  await a.reconcile();
  await a.reconcile();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(fs.readFileSync(path.join(home, 'runner-calls'), 'utf8').match(/--prepare/g).length, 1);
  await a.cancel({ runId: RUN });
});

test('ask-chat: a clone made again starts a new session; a thread from the headless runner resumes its session', async () => {
  const { home, b, a, chats } = askBox();
  chats.setSession('p1--wsask', { sessionId: 'sess-old0-0000', cwd: '/elsewhere' });
  a.startRun(runMsg(RUN, { resumeSessionId: 'sess-9999-0000' }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  assert.ok(!first.meta.args.includes('--resume'), 'fresh clone, fresh session');
  b.finish(first.meta.turnId, []);
  await chats.poll();
  chats.setSession('p1--wsask', { sessionId: null, cwd: null });
  a.startRun(runMsg('runaaaa0002', { resumeSessionId: 'sess-9999-0000' }), path.join(home, 'proj'));
  const second = await until(() => [...b.procs.values()].find(p => p.meta.turnId !== first.meta.turnId));
  assert.deepEqual(second.meta.args.slice(-2), ['--resume', 'sess-9999-0000']);
});

test('ask-chat: cancel drops the job and the queued turn; a failed prepare and a lost turn still answer', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  a.startRun(runMsg('runaaaa0002'), path.join(home, 'proj'));
  await until(() => chats.findAsk('runaaaa0002')?.state === 'queued');
  const c = await a.cancel({ runId: 'runaaaa0002' });
  assert.equal(c.stopped, true);
  assert.equal(chats.findAsk('runaaaa0002'), null);
  assert.equal(a.status({ runId: 'runaaaa0002' }).known, false);

  fs.writeFileSync(path.join(home, 'prepare-fails'), 'no checkout');
  a.startRun(runMsg('runaaaa0003'), path.join(home, 'proj'));
  await until(() => !fs.existsSync(path.join(home, '.termag/subagent/jobs/runaaaa0003.json')));
  fs.rmSync(path.join(home, 'prepare-fails'));

  const jobs = path.join(home, '.termag/subagent/jobs');
  fs.writeFileSync(path.join(jobs, 'runaaaa0004.json'), JSON.stringify({ ...runMsg('runaaaa0004'), mode: 'chat', stage: 'sent' }));
  await a.reconcile();
  await until(() => fs.existsSync(path.join(home, 'failed.txt')));
  assert.match(fs.readFileSync(path.join(home, 'failed.txt'), 'utf8'), /lost when the box agent restarted/);
});

// ── steering: a follow-up into the running ask turn (ask-steer-v1) ───────────────

const { turnTarget } = require('./ask-chat');
const R2 = 'runaaaa0002';
const R3 = 'runaaaa0003';
const replay = text => ({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
const result = text => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sess-1234-abcd', num_turns: 1 });
// What chat-turn.js does with an inbox file once it has written it to Claude.
const deliver = dir => {
  const inbox = path.join(dir, 'inbox');
  for (const f of fs.readdirSync(inbox).filter(n => /^\d+\.json$/.test(n))) fs.renameSync(path.join(inbox, f), path.join(inbox, f.replace(/\.json$/, '.sent')));
};

test('steer: the reply goes to the last follow-up that reached Claude; one taken out for the next turn supersedes the rest', () => {
  const steered = [{ runId: R2, inbox: '000001.json', text: 'B' }, { runId: R3, inbox: '000002.json', text: 'C' }];
  const facts = (delivered, waiting = []) => ({ delivered: e => delivered.includes(e.runId), waiting: e => waiting.includes(e.runId) });
  assert.deepEqual(turnTarget(RUN, [], facts([])), { runId: RUN, after: null, superseded: [], report: true, lost: [] });
  assert.deepEqual(turnTarget(RUN, steered, facts([R2, R3])), { runId: R3, after: 'C', superseded: [RUN, R2], report: true, lost: [] });
  // C was steered in after Claude's last read: it is the next turn, which reports it.
  assert.deepEqual(turnTarget(RUN, steered, facts([R2])), { runId: R2, after: 'B', superseded: [RUN], report: false, lost: [] });
  assert.deepEqual(turnTarget(RUN, steered.slice(0, 1), facts([])), { runId: RUN, after: null, superseded: [], report: false, lost: [] });
  // A stopped turn leaves its inbox: the follow-up still there never ran.
  assert.deepEqual(turnTarget(RUN, steered, facts([R2], [R3])), { runId: R2, after: 'B', superseded: [RUN], report: false, lost: [R3] });
});

test('steer: the reply is Claude\'s last result after it took the follow-up in, else an error saying so', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  assert.equal(turnResult(log([result('A'), replay('B'), result('B')]), 'B').result, 'B');
  assert.equal(turnResult(log([replay('B'), result('A and B')]), 'B').result, 'A and B', 'a follow-up taken into the work under way');
  const none = turnResult(log([{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, result('A'), replay('B'), { type: 'runner-error', message: 'Claude exited 1' }]), 'B');
  assert.equal(none.is_error, true);
  assert.match(none.result, /stopped before Claude answered this follow-up\. Claude exited 1/);
  assert.equal(none.session_id, 'sess-1234-abcd');
  assert.equal(turnResult(log([result('A'), result('B')]), 'B').result, 'B', 'no replay (an older Claude): the last result');
  const blocks = { type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'B' }] } };
  assert.equal(turnResult(log([blocks, result('B')]), 'B').result, 'B');
});

test('a stopped turn\'s reply carries the last text Claude wrote in it, never an earlier turn\'s or a subagent\'s', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  const said = (text, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, ...extra });
  const tool = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] }, parent_tool_use_id: null };
  const stop = { type: 'runner-error', message: 'Claude exited 143' };
  const asked = 'I need two more boxes for the load test: please create them.';
  const r = turnResult(log([replay('run the perf test'), said('Starting.'), tool, said(asked), tool, said('subagent detail', { parent_tool_use_id: 't1' }), stop]));
  assert.equal(r.subtype, 'error_turn_stopped');
  assert.equal(r.result, `The ask's turn on the target box stopped before Claude answered. Claude exited 143\n\nClaude's last message in this turn, before it stopped:\n\n${asked}`);
  // Only text since the prompt it answers: an earlier turn's, or one before the follow-up, is not this turn's.
  assert.equal(turnResult(log([replay('A'), said('about A'), replay('B'), tool, stop]), 'B').result, 'The ask\'s turn on the target box stopped before Claude answered this follow-up. Claude exited 143');
  assert.equal(turnResult(log([said('earlier'), replay('next'), tool, stop])).result, 'The ask\'s turn on the target box stopped before Claude answered. Claude exited 143');
  // A turn with a result keeps it as the reply.
  assert.equal(turnResult(log([replay('A'), said('working'), result('done')])).result, 'done');
});

test('a usage-only verdict from a stopped Codex turn is not the reply: the ask keeps Codex\'s last message', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  const said = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The build passed; tests are still running.' }] }, parent_tool_use_id: null };
  // What codex-app.js emits when a stop takes the app server before its completion (codex-events.js keeps it as the
  // result the chat prices the turn from).
  const usageOnly = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Interrupted', usageOnly: true, usage: { input_tokens: 8, output_tokens: 184, cache_read_input_tokens: 10091, cache_creation_input_tokens: 10315 }, session_id: 'sess-1234-abcd', num_turns: 0 };
  const r = turnResult(log([replay('run the tests'), said, usageOnly]));
  assert.equal(r.subtype, 'error_turn_stopped');
  assert.match(r.result, /stopped before Claude answered\.\n\nClaude's last message in this turn, before it stopped:\n\nThe build passed; tests are still running\.$/);
  // A usage-only verdict alone says only that the turn stopped.
  const alone = turnResult(log([replay('run the tests'), usageOnly]));
  assert.equal(alone.result, "The ask's turn on the target box stopped before Claude answered.");
  // The real result still wins when Codex answered: a usage-only verdict never replaces it.
  assert.equal(turnResult(log([usageOnly, result('done')])).result, 'done');
});

test('a wake-up after the answer adds to the reply, never replaces it', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  const report = 'The full measurement report.';
  const closing = 'The watch that just expired was my own log watcher. The report above is final.';
  const note = '<task-notification>\n<task-id>m1</task-id>\n<status>completed</status>\n</task-notification>';
  const wake = { type: 'system', subtype: 'task_notification', task_id: 'm1', status: 'completed' };
  // A wake-up with no user line, one replayed as a user line, and one marked by its origin.
  assert.equal(turnResult(log([replay('measure'), result(report), wake, result(closing)])).result, `${report}\n\n${closing}`);
  assert.equal(turnResult(log([replay('measure'), result(report), replay(note), result(closing)])).result, `${report}\n\n${closing}`);
  const origin = { ...replay('watch done'), origin: { kind: 'task-notification' } };
  assert.equal(turnResult(log([result(report), origin, result(closing)])).result, `${report}\n\n${closing}`);
  // An empty wake-up result leaves the answer; the last result's fields stay.
  const quiet = turnResult(log([result(report), wake, { ...result(''), num_turns: 9 }]));
  assert.equal(quiet.result, report);
  assert.equal(quiet.num_turns, 9);
  // A steered follow-up's reply is its own results only, wake-ups included.
  assert.equal(turnResult(log([result('A'), replay('B'), result('B'), wake, result('done')]), 'B').result, 'B\n\ndone');
  // A new prompt taken in starts the reply over.
  assert.equal(turnResult(log([result('A'), replay('a person\'s message'), result('C')])).result, 'C');
});

test('ask-chat-steer-v1 (runner): the owner\'s message joins the thread\'s live ask turn, and the turn still answers its ask', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const done = [];
  const r = runner(home, b, { onTurnDone: async (meta) => { done.push(meta.ask.runId); } });
  const { turnId } = await r.sendMessage(askJob(RUN, 'please look', { liveInput: true }));
  assert.deepEqual(await r.sendMessage(askJob(null, 'and check the tests', { liveInput: true })), { queued: false, live: true, turnId });
  assert.equal(r.findAsk(RUN).state, 'running', 'still the ask\'s turn');
  b.finish(turnId, [{ type: 'result', result: 'answer', is_error: false }]);
  await r.poll();
  await r.poll();
  assert.deepEqual(done, [RUN], 'reported once, for its ask');
});

test('steer (runner): only the ask a live turn answers now takes a follow-up, through its inbox, and the chain survives on disk', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const r = runner(home, b);
  const { turnId } = await r.sendMessage(askJob(RUN, 'please look', { liveInput: true }));
  const { meta, dir } = b.procs.get(turnId);
  assert.equal(meta.live, true, 'an ask run can be a live turn');
  assert.ok(meta.args.includes('--replay-user-messages'));

  // Another ask never joins a running ask turn as a send (the owner's message does: ask-chat-steer-v1, below).
  assert.equal((await r.sendMessage(askJob('runzzzz0009', 'another ask', { liveInput: true }))).queued, true);
  assert.equal(fs.existsSync(path.join(dir, 'inbox')), false);

  assert.deepEqual(await r.steerAsk({ runId: RUN, newRunId: R2, text: 'actually, B' }), { steered: true, turnId });
  const [file] = fs.readdirSync(path.join(dir, 'inbox'));
  const job = JSON.parse(fs.readFileSync(path.join(dir, 'inbox', file), 'utf8'));
  assert.equal(job.text, 'actually, B');
  assert.equal(job.ask.runId, R2);
  assert.equal(job.ask.systemPrompt, 'RULES', 'the turn\'s own ask settings');
  assert.equal(job.liveInput, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'asks.json'), 'utf8')), [{ runId: R2, inbox: file, text: 'actually, B' }]);
  assert.deepEqual(r.findAsk(R2), { state: 'running', chatKey: 'p1--wsask', turnId });
  assert.deepEqual(await r.steerAsk({ runId: RUN, newRunId: R3, text: 'C' }), { steered: false, reason: 'superseded' }, 'the turn answers R2 now');
  assert.equal((await r.cancelAsk(RUN)).stopped, false, 'nor is it RUN\'s to stop');
  assert.equal((await r.steerAsk({ runId: R2, newRunId: R3, text: 'C' })).steered, true, 'several in a row');

  // An agent restart: a new runner on the same home finds the chain.
  const again = runner(home, b);
  await again.recover();
  assert.equal(again.findAsk(R3)?.state, 'running');

  assert.deepEqual(await r.steerAsk({ runId: 'runzzzz0009', newRunId: 'runzzzz0010', text: 'x' }), { steered: false, reason: 'queued' });
  b.finish(turnId, [result('A')]);
  assert.deepEqual(await r.steerAsk({ runId: R3, newRunId: 'runzzzz0011', text: 'too late' }), { steered: false, reason: 'finished' }, 'exit is there: the inbox may be drained already');
});

test('steer (runner): a turn that is not live takes no follow-up', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const r = runner(home, b);
  await r.sendMessage(askJob(RUN));
  assert.deepEqual(await r.steerAsk({ runId: RUN, newRunId: R2, text: 'B' }), { steered: false, reason: 'not_live' });
  assert.deepEqual(await r.steerAsk({ runId: 'runnone0001', newRunId: R2, text: 'B' }), { steered: false, reason: 'gone' });
});

test('steer (runner): a live turn whose wrapper closed stdin takes no follow-up, so it queues as the next turn', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const r = runner(home, b);
  const { turnId } = await r.sendMessage(askJob(RUN, 'please look', { liveInput: true }));
  const { dir } = b.procs.get(turnId);
  // chat-turn.js ended Claude's stdin; Claude may still run on (a background task woke it).
  fs.writeFileSync(path.join(dir, 'stdin-ended'), '');
  assert.deepEqual(await r.steerAsk({ runId: RUN, newRunId: R2, text: 'B' }), { steered: false, reason: 'input_closed' });
  assert.equal(fs.existsSync(path.join(dir, 'inbox')), false, 'nothing in the inbox nobody reads');
  assert.equal(fs.existsSync(path.join(dir, 'asks.json')), false, 'the turn still answers RUN');
  assert.equal(r.findAsk(R2), null);
});

test('steer (ask-chat): a follow-up to a turn that closed its input is refused, and the run reports its own answer', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  fs.writeFileSync(path.join(proc.dir, 'stdin-ended'), '');
  const res = await a.steerRun(steerMsg(R2, 'and B'), path.join(home, 'proj'));
  assert.deepEqual([res.started, res.steered, res.reason], [false, false, 'input_closed']);
  assert.equal(a.status({ runId: RUN }).running, true, 'not superseded');
  b.finish(proc.meta.turnId, [result('the answer to A')]);
  await chats.poll();
  const reported = await until(() => fs.existsSync(path.join(home, 'reported.json')) && JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')));
  assert.deepEqual(reportedRuns(home), [RUN]);
  assert.equal(reported.result, 'the answer to A');
  assert.equal([...b.procs.values()].some(p => p.meta.ask?.runId === R2), false, 'B waits for the orchestrator, not in this box\'s queue');
});

test('steer (runner): a turn on an engine with no live input takes the follow-up as the next turn', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-'));
  const b = box();
  const r = runner(home, b);
  const { turnId } = await r.sendMessage(askJob(RUN, 'please look', { liveInput: true }));
  // What a pi turn records (the chat runner's pi engine, example-org/termag#720); the runner holds this meta.
  b.procs.get(turnId).meta.engine = 'pi';
  const res = await r.steerAsk({ runId: RUN, newRunId: R2, text: 'B' });
  assert.deepEqual(res, { steered: false, reason: 'engine_no_live_input:pi' });
});

const steerMsg = (runId, prompt, extra = {}) => runMsg(runId, { prompt, steerOf: RUN, live: true, ...extra });
const reportedRuns = home => (fs.existsSync(path.join(home, 'runner-calls')) ? fs.readFileSync(path.join(home, 'runner-calls'), 'utf8') : '')
  .split('\n').filter(l => l.startsWith('--report')).map(l => path.basename(l.split(' ')[1], '.json'));

test('steer (ask-chat): a follow-up joins the live turn, supersedes the run, and the turn reports it with its own answer', async () => {
  const { home, b, a } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  assert.equal(proc.meta.live, true);
  const res = await a.steerRun(steerMsg(R2, 'no wait, do B'), path.join(home, 'proj'));
  assert.equal(res.steered, true);
  assert.equal(res.turnId, proc.meta.turnId);
  assert.deepEqual(a.status({ runId: RUN }), { running: false, known: true, stage: 'superseded', supersededBy: R2 });
  assert.equal(a.status({ runId: R2 }).running, true);
  assert.deepEqual(await a.cancel({ runId: RUN }), { stopped: false, stage: 'superseded', supersededBy: R2 }, 'canceling the superseded run stops nothing');
  deliver(proc.dir);
  b.finish(proc.meta.turnId, [result('the answer to A'), replay('no wait, do B'), result('the answer to B')]);
  await a.onTurnDone(proc.meta, proc.dir);
  const reported = await until(() => fs.existsSync(path.join(home, 'reported.json')) && JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')));
  assert.equal(reported.result, 'the answer to B');
  assert.deepEqual(reportedRuns(home), [R2], 'reported once, as the follow-up');
  assert.equal(fs.existsSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`)), false, 'the superseded run\'s tombstone is gone');
});

test('steer (ask-chat): a follow-up that misses Claude\'s last read is the next turn, and only it reports', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  assert.equal((await a.steerRun(steerMsg(R2, 'and B'), path.join(home, 'proj'))).steered, true);
  // stdin already closed: the wrapper never wrote it, Claude answered A and exited.
  b.finish(first.meta.turnId, [result('the answer to A')]);
  await chats.poll();
  assert.deepEqual(reportedRuns(home), [], 'A is superseded, so its answer is not the reply');
  const second = await until(() => [...b.procs.values()].find(p => p.meta.turnId !== first.meta.turnId));
  assert.equal(second.meta.text, 'and B');
  assert.equal(second.meta.ask.runId, R2);
  assert.equal(second.meta.live, true, 'the next turn can be steered too');
  b.finish(second.meta.turnId, [result('the answer to B')]);
  await chats.poll();
  const reported = await until(() => fs.existsSync(path.join(home, 'reported.json')) && JSON.parse(fs.readFileSync(path.join(home, 'reported.json'), 'utf8')));
  assert.deepEqual(reportedRuns(home), [R2]);
  assert.equal(reported.result, 'the answer to B');
});

// At most one turn runs in a thread's clone: a follow-up the box can't steer starts nothing here; the orchestrator holds it.
const preparedRuns = home => (fs.existsSync(path.join(home, 'runner-calls')) ? fs.readFileSync(path.join(home, 'runner-calls'), 'utf8') : '')
  .split('\n').filter(l => l.startsWith('--prepare')).map(l => path.basename(l.split(' ')[1], '.json'));

test('steer (ask-chat): a follow-up the turn can\'t take is refused, and nothing starts in the clone', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  // The turn has ended and is about to report: its --report still reads the clone.
  b.finish(first.meta.turnId, [result('the answer to A')]);
  const late = await a.steerRun(steerMsg(R2, 'B, late'), path.join(home, 'proj'));
  assert.deepEqual([late.started, late.steered, late.reason], [false, false, 'finished']);
  await chats.poll();
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(preparedRuns(home), [RUN], 'B was never prepared');
  assert.equal(fs.existsSync(path.join(home, '.termag/subagent/jobs', `${R2}.json`)), false);
  assert.equal([...b.procs.values()].some(p => p.meta.ask?.runId === R2), false, 'nor run as a turn');

  // While A's clone is still being prepared there is no turn to join either.
  const c = askBox();
  fs.writeFileSync(path.join(c.home, 'prepare-hangs'), '');
  c.a.startRun(runMsg(RUN, { live: true }), path.join(c.home, 'proj'));
  await until(() => fs.existsSync(path.join(c.home, 'prepare-pid')));
  const early = await c.a.steerRun(steerMsg(R2, 'B, early'), path.join(c.home, 'proj'));
  assert.deepEqual([early.started, early.steered, early.reason], [false, false, 'preparing']);
  assert.deepEqual(preparedRuns(c.home), [RUN]);
  await c.a.cancel({ runId: RUN });
});

test('steer (ask-chat): a follow-up to a headless run is refused, so it never prepares while that run holds the clone', async () => {
  const { home, a } = askBox();
  const jobs = path.join(home, '.termag/subagent/jobs');
  fs.mkdirSync(jobs, { recursive: true });
  // What agent/ask-run.js leaves for a full termag-subagent-run: no chat mode.
  fs.writeFileSync(path.join(jobs, `${RUN}.json`), JSON.stringify({ runId: RUN, threadId: THREAD, cwd: path.join(home, 'proj') }));
  const res = await a.steerRun(steerMsg(R2, 'B'), path.join(home, 'proj'));
  assert.deepEqual([res.started, res.steered, res.reason], [false, false, 'headless']);
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(preparedRuns(home), []);
});

test('steer (ask-chat): ask-run-status says whether a run is a live chat turn, which is all a follow-up can join', async () => {
  const { home, b, a } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  assert.deepEqual(a.status({ runId: RUN }), { running: true, known: true, stage: 'sent', mode: 'chat', live: true });
  a.startRun(runMsg(R3), path.join(home, 'proj'));
  await until(() => a.status({ runId: R3 }).stage === 'sent');
  assert.equal(a.status({ runId: R3 }).live, false);
});

test('steer (ask-chat): canceling the follow-up stops the turn and reports nothing; a stopped turn fails a follow-up it never read', async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  const proc = await until(() => [...b.procs.values()][0]);
  await a.steerRun(steerMsg(R2, 'B'), path.join(home, 'proj'));
  const stop = await a.cancel({ runId: R2 });
  assert.equal(stop.stopped, true);
  b.finish(proc.meta.turnId, []);
  await chats.poll();
  assert.deepEqual(reportedRuns(home), []);
  assert.deepEqual(fs.readdirSync(path.join(home, '.termag/subagent/jobs')).filter(f => f.endsWith('.json')), [], 'no tombstone left behind');

  // The chat is cleared under a steered turn: the follow-up still in its inbox is answered as failed.
  const c = askBox();
  c.a.startRun(runMsg(RUN, { live: true }), path.join(c.home, 'proj'));
  const p2 = await until(() => [...c.b.procs.values()][0]);
  await c.a.steerRun(steerMsg(R2, 'B'), path.join(c.home, 'proj'));
  await c.chats.clear('p1--wsask');
  c.b.finish(p2.meta.turnId, []);
  await c.chats.poll();
  const failed = await until(() => fs.existsSync(path.join(c.home, 'failed.txt')) && fs.readFileSync(path.join(c.home, 'failed.txt'), 'utf8'));
  // clear drops what waits in the inbox (onDropped); a turn that stops on its own leaves it to onTurnDone.
  assert.match(failed, /stopped before this (ask ran|follow-up went in)/);
});

test('steer (ask-chat): after an agent restart the follow-up is found in its turn, not reported lost', async () => {
  const { home, b, a } = askBox();
  a.startRun(runMsg(RUN, { live: true }), path.join(home, 'proj'));
  await until(() => [...b.procs.values()][0]);
  await a.steerRun(steerMsg(R2, 'B'), path.join(home, 'proj'));
  let a2 = null;
  const chats2 = runner(home, b, { onTurnDone: (m, d) => a2.onTurnDone(m, d), onDropped: j => a2.onDropped(j) });
  a2 = createAskChat({ home, chats: chats2, spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, env: { ...process.env, HOME: home } }) });
  await chats2.recover();
  await a2.reconcile();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(fs.existsSync(path.join(home, 'failed.txt')), false);
  assert.equal(chats2.findAsk(R2)?.state, 'running');
  assert.equal(a2.status({ runId: RUN }).supersededBy, R2);
});

test('ask-chat: an ask\'s run and a person\'s message in its chat both export as kind ask, saying who asked', async () => {
  const { home, b } = askBox();
  const asked = [];
  const ask = { thread: THREAD, hop: 2, parent: { box: 'devbox', project: 'termag', workstream: 'main', session: '0b7c2f7e-1c1d-4c55-9a43-2f0e6d1b8a10' } };
  const r = runner(home, b, { telemetrySettings: async o => { asked.push(o); return null; } });
  const a2 = createAskChat({ home, chats: r, spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, env: { ...process.env, HOME: home } }) });
  a2.startRun(runMsg(RUN, { telemetry: ask }), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  // The run's checkout goes with it, for the repository on the resource (termag.repo).
  assert.deepEqual(asked.at(-1), { project: undefined, workstream: `ask-${THREAD}`, kind: 'ask', cwd: first.meta.cwd, ask, inference: { backend: 'default', model: null } });
  assert.equal(first.meta.env.TERMAG_SESSION_KIND, 'ask', 'the run\'s environment names its kind too');
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  r.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await r.poll();
  const person = { thread: THREAD, parent: ask.parent };
  await a2.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', project: 'webapp', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and also this',
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com', telemetry: person },
  }, path.join(home, 'proj'));
  assert.deepEqual(asked.at(-1), { project: 'webapp', workstream: `ask-${THREAD}`, kind: 'ask', cwd: first.meta.cwd, ask: person, inference: { backend: 'default', model: null } });
  assert.equal([...b.procs.values()].at(-1).meta.env.TERMAG_SESSION_KIND, 'ask', 'a person\'s turn in the thread\'s chat is the same session');
  // An older orchestrator's message names no one: the thread alone, still kind ask.
  b.finish([...b.procs.values()].at(-1).meta.turnId, [{ type: 'result', result: 'b', session_id: 'sess-1234-abcd' }]);
  await r.poll();
  await a2.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'one more',
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  assert.deepEqual(asked.at(-1), { project: undefined, workstream: `ask-${THREAD}`, kind: 'ask', cwd: first.meta.cwd, ask: { thread: THREAD }, inference: { backend: 'default', model: null } });
});

test('ask-chat: the chat keeps the project\'s name for its telemetry, and an older orchestrator\'s chat has none', () => {
  const chat = { chatKey: 'p1--wsask', projectId: 'p1', workstream: 'ask-x', workstreamId: 'wsask' };
  assert.equal(chatOf({ chat: { ...chat, project: 'webapp' } }).project, 'webapp');
  assert.equal('project' in chatOf({ chat }), false);
  assert.equal('project' in chatOf({ chat: { ...chat, project: 7 } }), false);
});

test("ask-chat: a person's message sent again with its send id starts one turn (chat-send-ids.js)", async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await chats.poll();
  const msg = {
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this', sendId: 'ask-msg-0001',
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  };
  const sent = await a.sendMessage(msg, path.join(home, 'proj'));
  const again = await a.sendMessage(msg, path.join(home, 'proj'));
  assert.equal(again.duplicate, true);
  assert.equal(again.turnId, sent.turnId);
  assert.equal([...b.procs.values()].filter(p => p.meta.text === 'and this').length, 1);
});

test("ask-chat-steer-v1: the owner's message, sent through the chat-send RPC, joins the thread's running turn; a notice waits", async () => {
  const { home, b, a, chats } = askBox();
  a.startRun(runMsg(RUN), path.join(home, 'proj'));
  const first = await until(() => [...b.procs.values()][0]);
  b.finish(first.meta.turnId, [{ type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' }, { type: 'result', result: 'a', session_id: 'sess-1234-abcd' }]);
  chats.setSession('p1--wsask', { sessionId: 'sess-1234-abcd', cwd: first.meta.cwd });
  await chats.poll();
  const send = (text, extra) => a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text, ...extra,
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  const started = await send('please look', { liveInput: true });
  assert.equal(started.queued, false);
  assert.equal(b.procs.get(started.turnId).meta.live, true, 'the turn it starts reads stdin');
  assert.deepEqual(await send('and the tests', { liveInput: true }), { queued: false, live: true, turnId: started.turnId });
  assert.equal((await send('the ask is done', { liveInput: true, queueOnly: true })).queued, true, 'a notice never joins');
});

test('a user line the chat does not show as a message (a reminder, /compact\'s echo, a local command) keeps the reply', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  const report = 'The full measurement report.';
  const lines = [
    '<system-reminder>\nA reminder Claude Code adds for the model.\n</system-reminder>',
    '<local-command-stdout>Compacted </local-command-stdout>',
    '<command-name>/compact</command-name>\n<command-message>compact</command-message>',
    '<local-command-stdout>Some command output</local-command-stdout>',
    'This session is being continued from a previous conversation that ran out of context.',
    '[Request interrupted by user]',
  ];
  for (const text of lines) {
    assert.equal(turnResult(log([replay('measure'), result(report), replay(text), result('done')])).result, `${report}\n\ndone`, text);
  }
  const marked = [{ isCompactSummary: true }, { isMeta: true }, { isSynthetic: true }, { parent_tool_use_id: 'toolu_1' }];
  for (const mark of marked) {
    assert.equal(turnResult(log([result(report), { ...replay('text'), ...mark }, result('done')])).result, `${report}\n\ndone`, JSON.stringify(mark));
  }
  // An image the person sent is a prompt of its own.
  const image = { type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] } };
  assert.equal(turnResult(log([result(report), image, result('C')])).result, 'C');
});

test('an interrupted attempt\'s error is not part of a later answer; a final error is the reply', () => {
  const log = evs => evs.map(e => JSON.stringify(e)).join('\n');
  const interrupted = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Interrupted', num_turns: 0 };
  const wake = { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed' };
  // A turn-only interrupt, then the background build wakes Claude into its answer.
  const after = turnResult(log([replay('build it'), interrupted, wake, result('Build passed'), wake, result('That was my watcher.')]));
  assert.equal(after.result, 'Build passed\n\nThat was my watcher.');
  assert.equal(after.is_error, false);
  // An error after the answer is the outcome: the reply says it, and only it.
  const failed = turnResult(log([replay('build it'), result('Build passed'), wake, interrupted]));
  assert.equal(failed.result, 'Interrupted');
  assert.equal(failed.is_error, true);
});

const { withPushScopeNotice } = require('./ask-chat');
const { WORKFLOW_SCOPE_HINT, isWorkflowScopeRefusal } = require('./workflow-scope');
const OAUTH_REFUSAL = ' ! [remote rejected] HEAD -> termag-alice/t (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)\nerror: failed to push some refs';
const TIMEOUT_REFUSAL = ' ! [remote rejected] b -> b (Unable to determine if workflow can be created or updated due to timeout; `workflows` scope may be required)';
const bashResult = (content, isError = true) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content, is_error: isError }] } });
const logOf = (...events) => events.map(e => JSON.stringify(e)).join('\n');

test('workflow scope: both of GitHub\'s refusals are recognized, and nothing else', () => {
  assert.equal(isWorkflowScopeRefusal(OAUTH_REFUSAL), true);
  assert.equal(isWorkflowScopeRefusal(TIMEOUT_REFUSAL), true);
  assert.equal(isWorkflowScopeRefusal(' ! [rejected] b -> b (fetch first)'), false);
  assert.equal(isWorkflowScopeRefusal(undefined), false);
});

test('workflow scope: a turn whose push GitHub refused ends its reply with the hint, once', () => {
  for (const refusal of [OAUTH_REFUSAL, [{ type: 'text', text: `Exit code 1\n${TIMEOUT_REFUSAL}` }]]) {
    const log = logOf(replay('push it'), bashResult(refusal), result('The push failed.'));
    const out = withPushScopeNotice(turnResult(log), log);
    assert.equal(out.result, `The push failed.\n\n[${WORKFLOW_SCOPE_HINT}]`);
    assert.deepEqual(withPushScopeNotice(out, log), out);
  }
});

test("workflow scope: no hint without a refusal, or for an earlier turn's", () => {
  const ok = logOf(replay('push it'), bashResult('To github.com:org/repo.git\n   abc..def  HEAD -> b', false), result('Pushed.'));
  assert.equal(withPushScopeNotice(turnResult(ok), ok).result, 'Pushed.');
  const earlier = logOf(replay('push it'), bashResult(OAUTH_REFUSAL), result('Failed.'), replay('now rebase and push'), bashResult('done', false), result('Pushed.'));
  assert.equal(withPushScopeNotice(turnResult(earlier), earlier).result, 'Pushed.');
});

// The ask clone's pre-push hook prints an advisory for any push that carries a workflow
// change; read from the script, so a change to its wording is tested too.
const HOOK_ADVISORY = (() => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'termag-subagent-run'), 'utf8');
  const m = /<<'SCOPE'\n([\s\S]*?)\nSCOPE\n/.exec(script);
  assert.ok(m, "termag-subagent-run's pre-push hook has its SCOPE advisory");
  return m[1];
})();

test("workflow scope: a successful push whose output holds the pre-push hook's advisory gets no hint", () => {
  const out = `${HOOK_ADVISORY}\nTo https://github.com/org/repo.git\n * [new branch]      HEAD -> termag-alice/t`;
  assert.equal(isWorkflowScopeRefusal(out), false);
  const log = logOf(replay('push it'), bashResult(out, false), result('Pushed.'));
  assert.equal(withPushScopeNotice(turnResult(log), log).result, 'Pushed.');
});

test('workflow scope: reading text that quotes the refusals gets no hint', () => {
  // Prose that quotes both refusals, as a doc about the token's scopes does.
  const docs = [
    'GitHub checks `workflow` on every push whose commits change a file under',
    '`.github/workflows` compared with GitHub\'s copy. A token without it is refused with',
    '"refusing to allow an OAuth App to create or update workflow … without `workflow` scope",',
    'or, on a large repository, "Unable to determine if workflow can be created or updated due',
    'to timeout; `workflows` scope may be required".',
  ].join('\n');
  for (const isError of [false, true]) {
    const log = logOf(replay('read the docs'), bashResult(docs, isError), result('Read them.'));
    assert.equal(withPushScopeNotice(turnResult(log), log).result, 'Read them.');
  }
});

// ask-codex-v1: the source checkout is judged before the thread's clone is made (review on #2171), and again after.
function codexAskBox(readFacts) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-codex-src-'));
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/termag-subagent-run'), FAKE_RUNNER, { mode: 0o755 });
  fs.mkdirSync(path.join(home, 'proj'));
  const sent = [];
  const sessions = new Map();
  const chats = {
    readSession: k => sessions.get(k) || {}, setSession: (k, v) => sessions.set(k, v),
    sendMessage: async m => { sent.push(m); return { turnId: 't1' }; },
    cancelAsk: async () => ({ stopped: false }),
  };
  const env = { ...process.env, HOME: home };
  const a = createAskChat({ home, chats, readFacts, spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, env }) });
  const calls = () => { try { return fs.readFileSync(path.join(home, 'runner-calls'), 'utf8'); } catch { return ''; } };
  return { home, sent, a, calls, jobs: path.join(home, '.termag/subagent/jobs') };
}
const OWN_TREE = { repo: true, branch: 'vk/x', originUrl: 'git@github.com:acme/app.git', upstreamRef: null, upstreamMerge: null, mainWorktree: true, startedOnOrigin: 'origin/main' };
const FOREIGN_TREE = { ...OWN_TREE, codexConfigChanged: { ref: 'origin/main', files: ['AGENTS.md'] } };
const CODEX_RUN = { engine: 'codex', model: 'us.openai.gpt-6.2-sol', codexGateway: 'https://gateway.example.test/openai/v1' };

test('ask-chat: a Codex ask on a source checkout Codex may not run on is refused before its clone, and reported', async () => {
  const read = [];
  const { home, sent, a, calls } = codexAskBox(async cwd => { read.push(cwd); return FOREIGN_TREE; });
  a.startRun(runMsg(RUN, CODEX_RUN), path.join(home, 'proj'));
  const failed = await until(() => { try { return fs.readFileSync(path.join(home, 'failed.txt'), 'utf8'); } catch { return null; } });
  assert.match(failed, /^Codex runs only on the project's own tree.*AGENTS\.md/);
  assert.deepEqual(read, [path.join(home, 'proj')], 'the source checkout, read once');
  assert.ok(!calls().includes('--prepare'), 'no clone was made');
  assert.equal(sent.length, 0, 'no turn');
  // A restart's reconcile does not prepare it again.
  await a.reconcile();
  assert.ok(!calls().includes('--prepare'));
});

test('ask-chat: canceled while the source checkout is read, a Codex ask is neither cloned nor reported', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { home, sent, a, calls } = codexAskBox(async () => { await gate; return FOREIGN_TREE; });
  a.startRun(runMsg(RUN, CODEX_RUN), path.join(home, 'proj'));
  await new Promise(r => setTimeout(r, 50));
  await a.cancel({ runId: RUN });
  assert.ok(!fs.existsSync(path.join(home, '.termag/subagent/jobs', `${RUN}.json`)), 'cancel dropped the job');
  release();
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!fs.existsSync(path.join(home, 'failed.txt')), 'nothing reported for a canceled ask');
  assert.ok(!calls().includes('--prepare'));
  assert.equal(sent.length, 0);
});

test('ask-chat: the project\'s own tree is cloned and run; a checkout that changes during the clone is still refused at the turn; a Claude ask is not gated', async () => {
  let n = 0;
  const { home, sent, a, calls } = codexAskBox(async () => (++n === 1 ? OWN_TREE : FOREIGN_TREE));
  a.startRun(runMsg(RUN, CODEX_RUN), path.join(home, 'proj'));
  await until(() => sent.length);
  assert.ok(calls().includes('--prepare'), 'cloned');
  assert.equal(n, 2, 'judged before and after the clone');
  assert.match(sent[0].ask.codexTreeRefused, /^Codex runs only on the project's own tree/, 'the second verdict rides to the turn, which refuses it');
  const claude = codexAskBox(async () => FOREIGN_TREE);
  claude.a.startRun(runMsg('runbbbb0002', { model: 'opus' }), path.join(claude.home, 'proj'));
  await until(() => claude.sent.length);
  assert.equal(claude.sent[0].ask.codexTreeRefused, undefined);
});

test('ask-chat: a person\'s Codex message in an ask thread on a refused source is refused before the clone is made again', async () => {
  const { home, sent, a, calls } = codexAskBox(async () => FOREIGN_TREE);
  await assert.rejects(a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this', ...CODEX_RUN,
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj')), /^Error: Codex runs only on the project's own tree/);
  assert.ok(!calls().includes('--prepare'));
  assert.equal(sent.length, 0);
  assert.ok(!fs.existsSync(path.join(home, '.termag/subagent/jobs')), 'no job written');
});

test('ask-chat: a person\'s Codex message waits for a pane checkout\'s first commit, as the thread\'s asks do', async () => {
  // The thread's own ask is still waiting for that same checkout, so an unborn HEAD refused here would drop the
  // person's message though the clone can still be made.
  let reads = 0;
  const { home, sent, a, calls } = codexAskBox(async () => (++reads === 1 ? { repo: true, unreadable: true } : OWN_TREE));
  await a.sendMessage({
    chatKey: 'p1--wsask', projectId: 'p1', workstream: `ask-${THREAD}`, workstreamId: 'wsask', text: 'and this', ...CODEX_RUN,
    ask: { threadId: THREAD, baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
  }, path.join(home, 'proj'));
  assert.ok(reads >= 3, 'an unborn HEAD was read again, not refused (and again after the clone)');
  assert.ok(calls().includes('--prepare'), 'the checkout landed, then the clone was made');
  assert.equal(sent.length, 1, 'the message ran');
  assert.equal(sent[0].ask.codexTreeRefused, undefined, 'the landed checkout is the project\'s own tree');
  // It landed inside the send's own wait: prepare has nothing to wait for.
  const job = JSON.parse(fs.readFileSync(path.join(home, 'last-prepare-job.json'), 'utf8'));
  assert.equal(job.waitForCheckout, false, 'no second wait once the source wait saw the first commit');
  assert.equal(job.checkoutWaitS, undefined);
});

test('ask-chat: a person send still landing past its source bound hands prepare a bounded checkout wait', async () => {
  // Without one, prepare skips the wait for a person's message (deploy/termag-subagent-run prepare_thread) and fails on
  // the unborn HEAD it finds, dropping a message whose checkout lands inside the RPC. The job names the shorter wait the
  // 60 s send allows; a child process, for the wait setting read at load (TERMAG_SUBAGENT_CHECKOUT_WAIT_S=1s).
  const script = `
    const path = require('path');
    const fs = require('fs');
    const os = require('os');
    const { spawn } = require('child_process');
    const { createAskChat } = require(path.join(process.argv[1], 'ask-chat.js'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-defer-'));
    fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local/bin/termag-subagent-run'), '#!/bin/sh\\nmode=$1; job=$2\\n' +
      'cp "$job" "$HOME/last-prepare-job.json"\\n' +
      't=$(sed -n "s/.*\\\\"threadId\\\\":\\\\"\\\\([a-z0-9]*\\\\)\\\\".*/\\\\1/p" "$job")\\n' +
      'mkdir -p "$HOME/threads/$t/repo"\\n' +
      'printf \\'{"repoDir":"%s","base":"b","repo":"o/r","fresh":true}\\\\n\\' "$HOME/threads/$t/repo"\\n', { mode: 0o755 });
    const proj = path.join(home, 'proj');
    fs.mkdirSync(proj);
    const chats = { readSession: () => ({}), setSession: () => {}, sendMessage: async () => ({ turnId: 't1' }), cancelAsk: async () => ({ stopped: false }) };
    const env = { ...process.env, HOME: home };
    const a = createAskChat({ home, chats, readFacts: async () => ({ repo: true, unreadable: true }), spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, env }) });
    const start = Date.now();
    a.sendMessage({
      chatKey: 'p1--wsask', projectId: 'p1', workstream: 'ask-${THREAD}', workstreamId: 'wsask', text: 'and this',
      engine: 'codex', model: 'us.openai.gpt-6.2-sol', codexGateway: 'https://gateway.example.test/openai/v1',
      ask: { threadId: '${THREAD}', baseSha: null, gitName: 'Ada', gitEmail: 'ada@example.com' },
    }, proj).then(() => {
      const job = JSON.parse(fs.readFileSync(path.join(home, 'last-prepare-job.json'), 'utf8'));
      process.stdout.write(JSON.stringify({ waitForCheckout: job.waitForCheckout, checkoutWaitS: job.checkoutWaitS, elapsed: Date.now() - start }));
    }).catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `;
  const { stdout } = await execFile(process.execPath, ['-e', script, __dirname], { env: { ...process.env, TERMAG_SUBAGENT_CHECKOUT_WAIT_S: '1' }, timeout: 20000 });
  const out = JSON.parse(stdout);
  assert.equal(out.waitForCheckout, true, 'still landing: prepare is told to wait for the checkout');
  assert.equal(out.checkoutWaitS, 20, 'on the bounded budget the send allows, not the runner\'s');
  assert.ok(out.elapsed >= 1000 && out.elapsed < 10000, `the source wait was its short bound (${out.elapsed}ms)`);
});

test('ask-chat: a person send\'s source wait is bounded, and a checkout still landing past it defers instead of refusing', async () => {
  // The send is awaited on the chat-send RPC, which the orchestrator drops after 60 s: an unborn HEAD held for the
  // runner's full checkout wait would drop the RPC while the box went on to run the turn (Cursor, #2198). Past the
  // shorter bound the wait must return no verdict, so the clone is made and the verdict taken again after it decides.
  const start = Date.now();
  const verdict = await codexSourceRefusal('/c/x', { engine: 'codex' }, async () => ({ repo: true, unreadable: true }), {
    waitForCheckout: true, waitMs: 120, deferIfStillLanding: true,
  });
  const elapsed = Date.now() - start;
  assert.equal(verdict, null, 'still landing past the bound: deferred, not refused as an unborn HEAD');
  assert.ok(elapsed >= 120 && elapsed < 5000, `waited its short bound, not the runner's five minutes (${elapsed}ms)`);
});

test('ask-chat: a deferring source wait still refuses a checkout that landed on a tree Codex may not run on', async () => {
  // Deferral is only for a checkout that is still landing. Once the first commit lands, the bounded wait judges it,
  // so a checkout that turns out to be a foreign tree is refused here rather than cloned and refused later.
  const start = Date.now();
  const read = async () => (Date.now() - start < 600 ? { repo: true, unreadable: true } : FOREIGN_TREE);
  const verdict = await codexSourceRefusal('/c/x', { engine: 'codex' }, read, {
    waitForCheckout: true, waitMs: 2000, deferIfStillLanding: true,
  });
  assert.match(verdict ?? '', /^Codex runs only on the project's own tree/, 'the landed foreign tree is refused');
});

test('ask-chat: the source wait keeps one poll interval of grace for the runner\'s last checkout read', async () => {
  // deploy/termag-subagent-run's wait_for_checkout steps two seconds and reads HEAD once more before its budget is
  // spent, so an odd budget's last read lands a second past it: a checkout landing in that gap must be judged here,
  // not refused first. A child process, for the wait setting read at load (TERMAG_SUBAGENT_CHECKOUT_WAIT_S=1s).
  const script = `
    const path = require('path');
    const { codexSourceRefusal } = require(path.join(process.argv[1], 'ask-chat.js'));
    const start = Date.now();
    const own = { repo: true, branch: 'vk/x', originUrl: 'git@github.com:acme/app.git', upstreamRef: null, upstreamMerge: null, mainWorktree: true, startedOnOrigin: 'origin/main' };
    // The first commit lands 1.5s in: after our budget (1s), before the runner's last read (2s).
    const read = async () => (Date.now() - start < 1500 ? { repo: true, unreadable: true } : own);
    codexSourceRefusal('/c/x', { engine: 'codex' }, read, { waitForCheckout: true })
      .then(verdict => process.stdout.write(JSON.stringify({ verdict, elapsed: Date.now() - start })));
  `;
  const { stdout } = await execFile(process.execPath, ['-e', script, __dirname], { env: { ...process.env, TERMAG_SUBAGENT_CHECKOUT_WAIT_S: '1' }, timeout: 20000 });
  const out = JSON.parse(stdout);
  assert.equal(out.verdict, null, 'the checkout that landed after the budget is judged, not refused');
  assert.ok(out.elapsed >= 1500, 'waited past the budget for the runner\'s last read');
});

test('ask-chat: a pane checkout that lands during the wait is judged once its first commit is there, not refused as an unborn HEAD', async () => {
  // The real readCheckoutFacts, not a mock: an unborn HEAD (a fresh pane checkout) reads as unreadable until its
  // first commit lands (review on #2171).
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-chat-unborn-'));
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  await execFile('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  await execFile('git', ['init', '-q', '-b', 'main', seed]);
  await execFile('git', ['-C', seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  await execFile('git', ['-C', seed, 'remote', 'add', 'origin', origin]);
  await execFile('git', ['-C', seed, 'push', '-q', 'origin', 'main']);
  const { home, sent, a, calls } = codexAskBox(readCheckoutFacts);
  const proj = path.join(home, 'proj');
  await execFile('git', ['init', '-q', '-b', 'main', proj]);
  await execFile('git', ['-C', proj, 'remote', 'add', 'origin', origin]);
  assert.equal((await readCheckoutFacts(proj)).unreadable, true, 'an unborn HEAD is unreadable');
  // The pane's fetch lands its first commit while the ask waits, as wait_for_checkout would see it.
  const land = (async () => {
    await new Promise(r => setTimeout(r, 300));
    await execFile('git', ['-C', proj, 'fetch', '-q', 'origin']);
    await execFile('git', ['-C', proj, 'reset', '-q', '--hard', 'origin/main']);
    await execFile('git', ['-C', proj, 'config', 'branch.main.remote', 'origin']);
    await execFile('git', ['-C', proj, 'config', 'branch.main.merge', 'refs/heads/main']);
  })();
  a.startRun(runMsg(RUN, CODEX_RUN), proj);
  await until(() => sent.length, 10000);
  await land;
  assert.ok(calls().includes('--prepare'), 'the checkout landed, then the clone was made');
  assert.equal(sent[0].ask.codexTreeRefused, undefined, 'the landed checkout is the project\'s own tree');
  assert.ok(!fs.existsSync(path.join(home, 'failed.txt')), 'not refused while it was still landing');
});

test('ask-chat: the source wait honors the runner\'s checkout wait setting, else five minutes', () => {
  assert.equal(checkoutWaitMs(undefined), 5 * 60 * 1000);
  assert.equal(checkoutWaitMs(''), 5 * 60 * 1000);
  assert.equal(checkoutWaitMs('30'), 30_000);
  assert.equal(checkoutWaitMs(' 30 '), 30_000);
  assert.equal(checkoutWaitMs('0'), 0, 'no wait, as the script: one look at the checkout');
  assert.equal(checkoutWaitMs('-5'), 5 * 60 * 1000);
  assert.equal(checkoutWaitMs('soon'), 5 * 60 * 1000);
});
