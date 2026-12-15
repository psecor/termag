'use strict';
// The review tier (review-chat-approvals-enabled): a review chat's turn on a pull request's
// checkout, with the send's `approvals`, runs as the lab's review pane runs its reviewer instead of read-only, and its
// agent asks the person before it runs something. Which turns get it, and what each engine runs with.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CAPABILITIES, DEVIN_DRIVER, createChatRunner } = require('./chat-runner');
const { turnStartEvent } = require('./chat-turn');

const own = { repo: true, branch: 'review/termag-4242', checkout: 'own', mainWorktree: false, originUrl: 'git@github.com:example-org/termag.git', upstreamUrl: 'git@github.com:example-org/termag.git', upstreamRef: 'origin/main', upstreamMerge: 'refs/heads/main', fork: false };
const pr = { ...own, checkout: 'pr' };
const fork = { ...own, checkout: 'fork' };

function box() {
  const procs = new Map();
  const sessions = new Set();
  return {
    procs,
    startProcess: async (meta, dir) => { sessions.add(meta.session); procs.set(meta.turnId, { meta, dir }); },
    sessionAlive: async name => sessions.has(name),
    signalPid: () => {},
  };
}
function runner(home, b, facts, extra = {}) {
  return createChatRunner({
    investigationFor: () => null,
    home, username: 'alice', claudeBin: '/bin/claude', env: { PATH: '/usr/bin' },
    send: () => true, startProcess: b.startProcess, sessionAlive: b.sessionAlive, signalPid: b.signalPid,
    stopSession: async () => {}, interruptGraceMs: 5,
    readCheckout: async () => facts,
    telemetrySettings: async () => null, titleGenerator: async () => null, headingGenerator: async () => null,
    planUsage: { current: async () => null },
    ...extra,
  });
}
const job = (extra = {}) => ({ chatKey: 'p1--review-4242', cwd: '/w/p1', text: 'Review termag#4242', projectId: 'p1', workstream: 'review-4242', ...extra });
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const settingsOf = args => JSON.parse(args[args.indexOf('--settings') + 1]);

test('the runner says it has the review tier and takes answers', () => {
  assert.ok(CAPABILITIES.includes('chat-approvals-v1'));
});

test("Claude's review turn on a PR checkout: default mode, every tool, asks put to the person on stdin, and the checkout's config still kept out", async () => {
  const b = box();
  const r = runner(tmp('tier-claude-'), b, pr);
  const { turnId } = await r.sendMessage(job({ permissionMode: 'bypassPermissions', approvals: true }));
  const { meta } = b.procs.get(turnId);
  assert.equal(meta.mode, 'default');
  assert.equal(meta.approvals, true);
  assert.equal(meta.readOnly, undefined, 'not read-only: no read-only notice');
  const a = meta.args;
  assert.deepEqual(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2), ['--permission-mode', 'default']);
  assert.ok(!a.includes('--tools'), 'every built-in tool, as the lab gives it');
  assert.deepEqual(a.slice(a.indexOf('--permission-prompt-tool'), a.indexOf('--permission-prompt-tool') + 2), ['--permission-prompt-tool', 'stdio']);
  assert.deepEqual(a.slice(a.indexOf('--input-format'), a.indexOf('--input-format') + 2), ['--input-format', 'stream-json']);
  // None of the PR's own startup config: no checkout settings, hooks or MCP servers, as the read tier.
  assert.ok(a.includes('--strict-mcp-config'));
  assert.deepEqual(a.slice(a.indexOf('--setting-sources'), a.indexOf('--setting-sources') + 2), ['--setting-sources', 'user']);
  assert.ok(meta.configDir, "the runner's own config folder, not the box user's");
  const settings = settingsOf(a);
  assert.equal(settings.disableAllHooks, true);
  // Any gh command, and a push, is always asked, whatever rule allows it.
  assert.deepEqual(settings.permissions.ask, ['Bash(gh:*)', 'Bash(git push:*)']);
  assert.equal(turnStartEvent(meta).approvals, true, "turn-start says so, for the chat");
  assert.equal(turnStartEvent(meta).readOnly, undefined);
});

test('the review tier is only for a PR checkout, only with the send\'s approvals, and never what a send asks for itself', async () => {
  const modeOf = async (facts, extra) => {
    const b = box();
    const r = runner(tmp('tier-which-'), b, facts);
    const { turnId } = await r.sendMessage(job(extra));
    return b.procs.get(turnId).meta;
  };
  // A fork's checkout too: the tier loads none of it, and asks before anything but a look.
  assert.equal((await modeOf(fork, { permissionMode: 'dontAsk', approvals: true })).mode, 'default');
  assert.equal((await modeOf(pr, { permissionMode: 'dontAsk', approvals: true })).mode, 'default');
  // A multi-repo workstream: its root is no checkout, and one member is the PR's.
  assert.equal((await modeOf({ repo: false, members: [{ name: 'api', ...own }, { name: 'web', ...pr }] }, { permissionMode: 'bypassPermissions', approvals: true })).mode, 'default');
  assert.equal((await modeOf({ repo: false, members: [{ name: 'api', ...own }] }, { permissionMode: 'dontAsk', approvals: true })).mode, 'dontAsk');
  // No approvals: read-only, as before, and it says why.
  const before = await modeOf(pr, { permissionMode: 'bypassPermissions' });
  assert.equal(before.mode, 'dontAsk');
  assert.match(before.readOnly, /checked out from a pull request/);
  // The project's own tree keeps its trust; an untrusted one that isn't a PR's stays read-only.
  assert.equal((await modeOf(own, { permissionMode: 'bypassPermissions', approvals: true })).mode, 'bypassPermissions');
  assert.equal((await modeOf({ ...own, checkout: null }, { permissionMode: 'dontAsk', approvals: true })).mode, 'dontAsk');
  // A send can't ask for the tier by its name: it is the runner's to settle.
  const named = await modeOf(pr, { permissionMode: 'default' });
  assert.equal(named.mode, 'dontAsk');
  assert.equal(named.approvals, undefined);
});

test("Devin's review turn: the approve tier, as the box user, its approvals in the turn's folder, and gh writes asked by its own folder's config", async () => {
  const home = tmp('tier-devin-');
  const bin = path.join(home, 'devin');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  // Signed out: the approve tier is the box user's own Devin, which may be signed in another way, so it isn't held.
  const b = box();
  const r = runner(home, b, pr, { devinBin: bin });
  const { turnId } = await r.sendMessage(job({ engine: 'devin', permissionMode: 'dontAsk', approvals: true }));
  const { meta, dir } = b.procs.get(turnId);
  assert.equal(meta.mode, 'default');
  assert.equal(meta.args[0], DEVIN_DRIVER);
  const a = meta.args;
  assert.equal(a[a.indexOf('--tier') + 1], 'approve');
  assert.equal(a[a.indexOf('--approvals') + 1], dir);
  assert.ok(!a.includes('--home'), "the box user's HOME, as the lab's review pane runs Devin");
  const workspace = a[a.indexOf('--cwd') + 1];
  const config = JSON.parse(fs.readFileSync(path.join(workspace, '.devin', 'config.json'), 'utf8'));
  // Any gh command and a push, with no allow carving gh's reads out (review, #1923).
  assert.deepEqual(config.permissions, { ask: ['Exec(gh)', 'Exec(git push)'] });
  // Read-only, file and folder, so the turn can't rewrite its own rules or add a config.local.json beside them.
  assert.equal(fs.statSync(path.join(workspace, '.devin', 'config.json')).mode & 0o777, 0o400);
  assert.equal(fs.statSync(path.join(workspace, '.devin')).mode & 0o777, 0o500);
  // gh on its own, never after a cd, so the ask rule sees it at the start of the command.
  const notice = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
  assert.match(notice, /checked out at \/w\/p1: work on its files there/);
  assert.match(notice, /git -C \/w\/p1/);
  assert.match(notice, /gh on its own, never after a cd/);
  // The chat's next turn makes the folder afresh, read-only .devin and all.
  fs.writeFileSync(path.join(workspace, 'left-by-the-turn'), '');
  const next = await runner(home, box(), pr, { devinBin: bin }).sendMessage(job({ engine: 'devin', permissionMode: 'dontAsk', approvals: true }));
  assert.ok(next.turnId);
  assert.ok(!fs.existsSync(path.join(workspace, 'left-by-the-turn')));
  assert.equal(fs.statSync(path.join(workspace, '.devin')).mode & 0o777, 0o500);
  // A read-only Devin turn on the same box still says it isn't signed in.
  const ro = await runner(tmp('tier-devin-ro-'), box(), pr, { devinBin: bin }).sendMessage(job({ engine: 'devin', permissionMode: 'dontAsk' }));
  assert.ok(ro.turnId);
});

test("Cursor's review turn: the lab's plan mode with auto-review, which can't ask, so what it would ask about is refused", async () => {
  const home = tmp('tier-cursor-');
  const bin = path.join(home, 'cursor-agent');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  const b = box();
  const r = runner(home, b, pr, { cursorBin: bin });
  const { turnId } = await r.sendMessage(job({ engine: 'cursor', permissionMode: 'dontAsk', approvals: true }));
  const { meta } = b.procs.get(turnId);
  assert.equal(meta.mode, 'default');
  const a = meta.args;
  assert.deepEqual(a.slice(a.indexOf('--mode'), a.indexOf('--mode') + 3), ['--mode', 'plan', '--auto-review']);
  assert.ok(!a.includes('--force'));
  assert.ok(meta.agentEnv.HOME, "a confined HOME: none of the box user's hooks");
});

test("Review (#1923): a message goes into a running turn only if it would run in the same tier, else it queues", async () => {
  const live = extra => job({ permissionMode: 'dontAsk', liveInput: true, ...extra });
  // A running review turn: a send without approvals (a sharee's) would run read-only, so it waits for its own turn.
  let b = box();
  let r = runner(tmp('tier-live-'), b, pr);
  const review = await r.sendMessage(live({ approvals: true }));
  assert.equal(b.procs.get(review.turnId).meta.mode, 'default');
  assert.deepEqual(await r.sendMessage(live({ approvals: true, text: 'and this' })), { queued: false, live: true, turnId: review.turnId });
  assert.deepEqual(await r.sendMessage(live({ text: 'a sharee' })), { queued: true, position: 1 });
  // A running read-only turn: a send with approvals would run the review tier, so it queues too.
  b = box();
  r = runner(tmp('tier-live-ro-'), b, pr);
  const ro = await r.sendMessage(live());
  assert.equal(b.procs.get(ro.turnId).meta.mode, 'dontAsk');
  assert.deepEqual(await r.sendMessage(live({ approvals: true, text: 'the owner' })), { queued: true, position: 1 });
});

test("Review (#1923): a resumed review turn keeps the tier, and its asks join any the settings carry", () => {
  const { turnArgs } = require('./chat-runner');
  const a = turnArgs('abc-12345678', 'default', { approvals: true, settings: { permissions: { ask: ['Bash(npm publish:*)'] } } });
  assert.deepEqual(a.slice(-2), ['--resume', 'abc-12345678']);
  assert.deepEqual(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2), ['--permission-mode', 'default']);
  assert.ok(a.includes('--permission-prompt-tool'));
  assert.deepEqual(settingsOf(a).permissions.ask, ['Bash(npm publish:*)', 'Bash(gh:*)', 'Bash(git push:*)']);
  // Without the tier's word (another caller), `default` is read-only.
  const other = turnArgs('abc-12345678', 'default');
  assert.equal(other[other.indexOf('--permission-mode') + 1], 'dontAsk');
});

test('pi has no review tier: its turn stays read-only', async () => {
  const home = tmp('tier-pi-');
  const bin = path.join(home, 'termag-pi-headless');
  fs.writeFileSync(bin, '#!/bin/sh\n# --headless --check\n', { mode: 0o755 });
  const b = box();
  const r = runner(home, b, pr, { piBin: bin });
  const sent = await r.sendMessage(job({ engine: 'pi', permissionMode: 'dontAsk', approvals: true }));
  // Started or not (a stand-in launcher), it never runs the review tier.
  assert.notEqual(b.procs.get(sent.turnId)?.meta.mode, 'default');
  assert.equal(b.procs.get(sent.turnId)?.meta.approvals, undefined);
});

// --- No prompts: the owner's choice, which the server checked for this send ---

// No prompts as the server sends it: the PR's branch and base repository (pr's origin is example-org/termag).
const bypass = (extra = {}) => ({ permissionMode: 'dontAsk', approvals: true, reviewBypass: true, reviewBypassBranch: pr.branch, reviewBypassRepo: 'example-org/termag', reviewBypassCheckedAt: Date.parse('2026-11-18T01:30:00Z'), ...extra });

test("No prompts on a PR's own-repo checkout: nothing asks, approve and merge included, and the checkout's config is still kept out", async () => {
  const b = box();
  const r = runner(tmp('bypass-claude-'), b, pr);
  const { turnId } = await r.sendMessage(job(bypass()));
  const { meta } = b.procs.get(turnId);
  assert.equal(meta.mode, 'review-bypass');
  assert.equal(meta.reviewBypass, true);
  assert.equal(meta.approvals, undefined, 'nothing to ask (2026-11-18)');
  const a = meta.args;
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(!a.includes('--tools'));
  assert.ok(!a.includes('--permission-prompt-tool'), 'no ask channel: gh pr review, gh pr merge and gh api run too');
  assert.equal(a[a.indexOf('--input-format') + 1], 'text');
  assert.ok(a.includes('--strict-mcp-config'), "the PR's own MCP servers never load");
  assert.equal(a[a.indexOf('--setting-sources') + 1], 'user');
  assert.ok(meta.configDir, "the runner's own config folder");
  const settings = settingsOf(a);
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.permissions, undefined, 'no ask rules');
  assert.equal(turnStartEvent(meta).reviewBypass, true);
  assert.equal(turnStartEvent(meta).approvals, undefined);
});

test("Ask mode and No prompts side by side: the review tier asks before any gh command or push, No prompts asks nothing (2026-11-18)", async () => {
  const argsOf = async (extra) => {
    const b = box();
    const { turnId } = await runner(tmp('modes-'), b, pr).sendMessage(job(extra));
    return b.procs.get(turnId).meta;
  };
  const ask = await argsOf({ permissionMode: 'dontAsk', approvals: true });
  assert.equal(ask.mode, 'default');
  assert.equal(ask.approvals, true);
  assert.ok(ask.args.includes('--permission-prompt-tool'));
  assert.deepEqual(settingsOf(ask.args).permissions.ask, ['Bash(gh:*)', 'Bash(git push:*)']);
  const none = await argsOf(bypass());
  assert.equal(none.mode, 'review-bypass');
  assert.equal(none.approvals, undefined);
  assert.ok(!none.args.includes('--permission-prompt-tool'));
  assert.equal(settingsOf(none.args).permissions, undefined);
});

test("Review (#1925): No prompts never runs on a fork's checkout, one that tracks a fork or a pull ref, whatever the server said, nor without approvals", async () => {
  const refusal = async (facts) => {
    const b = box();
    const { turnId } = await runner(tmp('bypass-fork-'), b, facts).sendMessage(job(bypass()));
    return b.procs.get(turnId).meta;
  };
  const marked = await refusal(fork);
  assert.equal(marked.mode, 'default', 'it asks instead');
  assert.equal(marked.reviewBypassRefused, "the checkout is a fork's, or tracks one");
  assert.equal(turnStartEvent(marked).reviewBypassRefused, "the checkout is a fork's, or tracks one");
  // Marked `pr`, but its upstream later pointed at another repository, or at a pull ref: the box's own word wins.
  assert.equal((await refusal({ ...pr, fork: true, upstreamUrl: 'git@github.com:someone/termag.git' })).mode, 'default');
  assert.equal((await refusal({ ...pr, upstreamRef: 'origin/pr/4242', upstreamMerge: 'refs/pull/4242/head' })).mode, 'default');
  // A multi-repo workstream with any fork member: the same.
  assert.equal((await refusal({ repo: false, members: [{ name: 'a', ...pr }, { name: 'b', ...fork }] })).mode, 'default');
  assert.equal((await refusal({ repo: false, members: [{ name: 'a', ...pr }, { name: 'b', ...pr, fork: true }] })).mode, 'default');
  // reviewBypass alone, with no approvals, is nothing.
  const b3 = box();
  const t3 = await runner(tmp('bypass-alone-'), b3, pr).sendMessage(job({ permissionMode: 'dontAsk', reviewBypass: true }));
  assert.equal(b3.procs.get(t3.turnId).meta.mode, 'dontAsk');
  assert.equal(b3.procs.get(t3.turnId).meta.reviewBypass, undefined);
});

test("No prompts for Devin and Cursor: Devin's full tier (bypass) in its own folder with no rules, Cursor's --force under a confined HOME with no deny", async () => {
  const home = tmp('bypass-engines-');
  const devin = path.join(home, 'devin');
  const cursor = path.join(home, 'cursor-agent');
  for (const f of [devin, cursor]) fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  const b = box();
  const r = runner(home, b, pr, { devinBin: devin, cursorBin: cursor });
  const d = await r.sendMessage(job({ engine: 'devin', ...bypass() }));
  const da = b.procs.get(d.turnId).meta.args;
  assert.equal(da[da.indexOf('--tier') + 1], 'full', "Devin's bypass mode: nothing asks");
  assert.ok(!da.includes('--approvals') && !da.includes('--home'));
  const workspace = da[da.indexOf('--cwd') + 1];
  assert.equal(path.basename(workspace), 'workspace', 'its own folder, never the checkout');
  assert.ok(!fs.existsSync(path.join(workspace, '.devin', 'config.json')), 'no ask rules');
  const c = await r.sendMessage(job({ chatKey: 'p1--review-9', workstream: 'review-9', engine: 'cursor', ...bypass() }));
  const cm = b.procs.get(c.turnId).meta;
  assert.ok(cm.args.includes('--force'));
  assert.ok(cm.agentEnv.HOME, "a confined HOME: none of the box user's hooks");
  assert.ok(!fs.existsSync(path.join(cm.agentEnv.CURSOR_CONFIG_DIR, 'cli-config.json')), 'no deny list');
  // Devin's review tier (Ask mode) still asks, by its folder's rules.
  const ask = await runner(tmp('bypass-devin-ask-'), box(), pr, { devinBin: devin }).sendMessage(job({ engine: 'devin', permissionMode: 'dontAsk', approvals: true }));
  assert.ok(ask.turnId);
  assert.ok(CAPABILITIES.includes('chat-review-bypass-v1'));
});

test("No prompts runs only on the branch and repository of the PR the server checked, and passes on why the server refused it", async () => {
  const b = box();
  const r = runner(tmp('bypass-branch-'), b, pr);
  const other = await r.sendMessage(job(bypass({ reviewBypassBranch: 'someone-elses-pr' })));
  assert.equal(b.procs.get(other.turnId).meta.mode, 'default');
  assert.equal(b.procs.get(other.turnId).meta.reviewBypassRefused, "the checkout isn't on the pull request's branch in its repository");
  const none = await r.sendMessage(job({ chatKey: 'p1--review-7', workstream: 'review-7', ...bypass({ reviewBypassBranch: undefined }) }));
  assert.equal(b.procs.get(none.turnId).meta.mode, 'default', 'no branch named: never No prompts');
  // Any branch name git takes is compared as it is; one with a control character asks, and says why.
  const plus = runner(tmp('bypass-plus-'), b, { ...pr, branch: 'feature/c++' });
  const p = await plus.sendMessage(job({ chatKey: 'p1--review-6', workstream: 'review-6', ...bypass({ reviewBypassBranch: 'feature/c++' }) }));
  assert.equal(b.procs.get(p.turnId).meta.mode, 'review-bypass');
  const bad = await r.sendMessage(job({ chatKey: 'p1--review-5', workstream: 'review-5', ...bypass({ reviewBypassBranch: 'a\nb' }) }));
  assert.equal(b.procs.get(bad.turnId).meta.reviewBypassRefused, "the pull request's branch name isn't one termag can check");
  const refused = await r.sendMessage(job({ chatKey: 'p1--review-8', workstream: 'review-8', permissionMode: 'dontAsk', approvals: true, reviewBypassRefused: "teammate can't write to example-org/termag." }));
  assert.equal(b.procs.get(refused.turnId).meta.mode, 'default');
  assert.equal(turnStartEvent(b.procs.get(refused.turnId).meta).reviewBypassRefused, "teammate can't write to example-org/termag.");
});

test("Review (#1925): the branch check binds to the PR's repository: another repository's checkout on a branch of the same name isn't it", async () => {
  const settle = async (facts, extra = {}) => {
    const b = box();
    const { turnId } = await runner(tmp('bypass-repo-'), b, facts).sendMessage(job(bypass(extra)));
    return b.procs.get(turnId).meta;
  };
  // A checkout of another repository, on the same branch name.
  const elsewhere = { ...pr, originUrl: 'git@github.com:example-org/webapp.git', upstreamUrl: 'git@github.com:example-org/webapp.git' };
  assert.equal((await settle(elsewhere)).mode, 'default');
  assert.equal((await settle(elsewhere)).reviewBypassRefused, "the checkout isn't on the pull request's branch in its repository");
  // A multi-repo workstream: only the PR's repository's member counts, whatever its siblings' branches.
  assert.equal((await settle({ repo: false, members: [{ name: 'webapp', ...elsewhere }] })).mode, 'default');
  assert.equal((await settle({ repo: false, members: [{ name: 'webapp', ...elsewhere }, { name: 'termag', ...pr }] })).mode, 'review-bypass');
  // The repository matches however the origin spells it.
  assert.equal((await settle({ ...pr, originUrl: 'https://github.com/Example-Org/termag' })).mode, 'review-bypass');
  // None named, or not owner/name: never No prompts.
  assert.equal((await settle(pr, { reviewBypassRepo: undefined })).reviewBypassRefused, "the pull request's repository isn't one termag can check");
  assert.equal((await settle(pr, { reviewBypassRepo: 'termag' })).mode, 'default');
});

test("agent.js hands chat-send's No prompts to the runner, every field of it (it copies the fields it passes one by one)", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  // A field the runner takes but agent.js drops would refuse every No prompts send (Bugbot and Devin, #1925).
  for (const field of ['approvals', 'reviewBypass', 'reviewBypassBranch', 'reviewBypassRepo', 'reviewBypassCheckedAt', 'reviewBypassRefused']) {
    assert.match(src, new RegExp(`\\b${field}: msg\\.${field}\\b`), field);
  }
});

test("Security Agent (#1925): a queued message's No prompts grant lapses after 10 minutes, and turning it off drops it", async () => {
  let t = Date.parse('2026-11-18T01:30:00Z');
  const home = tmp('bypass-queue-');
  const b = box();
  const r = runner(home, b, pr, { now: () => t });
  // A turn runs; the owner's next message, with No prompts, queues behind it.
  const first = await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.deepEqual(await r.sendMessage(job(bypass({ text: 'and then this' }))), { queued: true, position: 1 });
  // Turned off while it waits (the orchestrator's time, after it read the choice): its turn asks, and says why,
  // wherever it waited (the queue here; an inbox, or a send still arriving, the same).
  t += 1000;
  assert.throws(() => r.reviewBypassOff('p1--review-4242'), /needs the time/);
  assert.deepEqual(r.reviewBypassOff('p1--review-4242', Date.parse('2026-11-18T01:30:01Z')), { ok: true });
  t += 1000;
  const { dir: d1 } = b.procs.get(first.turnId);
  fs.writeFileSync(path.join(d1, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(d1, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r.poll(); await r.poll();
  const waited = [...b.procs.values()].find(p => p.meta.text === 'and then this');
  assert.equal(waited.meta.mode, 'default');
  assert.equal(waited.meta.reviewBypassRefused, 'No prompts was turned off after this message was sent');
  // A grant that arrives after the off (the owner turned it on again) stands.
  const { dir: d2 } = b.procs.get(waited.meta.turnId);
  fs.writeFileSync(path.join(d2, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(d2, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r.poll(); await r.poll();
  t += 1000;
  const again = await r.sendMessage(job(bypass({ text: 'on again', reviewBypassCheckedAt: Date.parse('2026-11-18T01:30:05Z') })));
  assert.equal(b.procs.get(again.turnId).meta.mode, 'review-bypass');
  // A grant that waits more than 10 minutes to start asks instead.
  const b2 = box();
  const r2 = runner(tmp('bypass-stale-'), b2, pr, { now: () => t });
  const running = await r2.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  await r2.sendMessage(job(bypass({ text: 'later' })));
  t += 11 * 60 * 1000;
  const { dir } = b2.procs.get(running.turnId);
  fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r2.poll(); await r2.poll();
  const next = [...b2.procs.values()].find(p => p.meta.text === 'later');
  assert.ok(next, 'the queued message started');
  assert.equal(next.meta.mode, 'default', 'it asks');
  assert.match(next.meta.reviewBypassRefused, /more than 10 minutes before it started/);
  assert.ok(first.turnId);
});

test("history says whether the chat's last turn ran the review tier, for the composer's trust note", async () => {
  const b = box();
  const r = runner(tmp('tier-history-'), b, pr);
  await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.equal((await r.history('p1--review-4242')).approvals, true);
  const b2 = box();
  const r2 = runner(tmp('tier-history-own-'), b2, { ...own, checkout: null });
  await r2.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.equal((await r2.history('p1--review-4242')).approvals, undefined, 'an own tree with approvals still ran read-only');
});

test("the recorded tier is the owner's: a turn without approvals (a sharee's, a compact) leaves it as the owner's last said", async () => {
  const b = box();
  const r = runner(tmp('tier-owner-'), b, pr);
  const first = await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.equal((await r.history('p1--review-4242')).approvals, true);
  // The owner's turn ends (its wrapper wrote exit), then the sharee's message runs: no approvals, read-only.
  const { dir } = b.procs.get(first.turnId);
  fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r.poll(); await r.poll();
  const second = await r.sendMessage(job({ permissionMode: 'dontAsk' }));
  await r.poll();
  const ran = b.procs.get(second.turnId);
  assert.ok(ran, "the sharee's turn started");
  assert.equal(ran.meta.mode, 'dontAsk');
  assert.equal((await r.history('p1--review-4242')).approvals, true, "the owner's tier stands");
});

test("an owner's read-only turn (the flag off) rewrites the tier; turn-start says whose turn it was", async () => {
  const b = box();
  const r = runner(tmp('tier-owner-off-'), b, pr);
  const first = await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true, ownerTurn: true }));
  assert.equal(turnStartEvent(b.procs.get(first.turnId).meta).ownerTurn, true);
  const { dir } = b.procs.get(first.turnId);
  fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r.poll(); await r.poll();
  // The flag went off: the owner's send carries no approvals, and the turn ran read-only.
  const second = await r.sendMessage(job({ permissionMode: 'dontAsk', ownerTurn: true }));
  await r.poll();
  assert.equal(b.procs.get(second.turnId).meta.mode, 'dontAsk');
  assert.equal((await r.history('p1--review-4242')).approvals, undefined, "the owner's last turn ran read-only");
});

test("Bugbot (#1927): the box's history version stamps the tier file, so a changed tier is never answered notModified", async () => {
  const home = tmp('tier-version-');
  const r = runner(home, box(), pr);
  const before = await r.history('p1--review-4242');
  assert.equal((await r.history('p1--review-4242', { sinceVersion: before.version })).notModified, true);
  // The owner's last turn ran the review tier: the reply says approvals, so it can't be the one the browser holds.
  fs.mkdirSync(path.join(home, '.termag', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(home, '.termag', 'chats', 'p1--review-4242.tier.json'), JSON.stringify({ approvals: true }));
  const after = await r.history('p1--review-4242', { sinceVersion: before.version });
  assert.equal(after.notModified, undefined);
  assert.equal(after.approvals, true);
  assert.notEqual(after.version, before.version);
});

test("an unattended turn (chat-unattended-v1, a session follow's update) never asks: read-only where it would, no prompts where they apply", async () => {
  assert.ok(CAPABILITIES.includes('chat-unattended-v1'));
  const turn = async (facts, extra) => {
    const b = box();
    const { turnId } = await runner(tmp('unattended-'), b, facts).sendMessage(job(extra));
    return b.procs.get(turnId).meta;
  };
  // Ask mode (no No prompts): a person's turn asks; an unattended one runs read-only, and says why.
  assert.equal((await turn(pr, { permissionMode: 'dontAsk', approvals: true })).mode, 'default');
  const asked = await turn(pr, { permissionMode: 'dontAsk', approvals: true, unattended: true });
  assert.equal(asked.mode, 'dontAsk');
  assert.match(asked.readOnly, /nobody is watching this turn to answer/);
  // No prompts refused here (a fork's checkout): read-only, never the asks, with the box's reason.
  const forked = await turn(fork, bypass({ unattended: true }));
  assert.equal(forked.mode, 'dontAsk');
  assert.match(forked.readOnly, /No prompts didn't apply here \(the checkout is a fork's, or tracks one\)/);
  // No prompts on the PR's own-repo checkout: it runs with no prompts, as the owner's own message does.
  assert.equal((await turn(pr, bypass({ unattended: true }))).mode, 'review-bypass');
  // Unattended without approvals changes nothing: read-only as before.
  assert.equal((await turn(pr, { permissionMode: 'dontAsk', unattended: true })).mode, 'dontAsk');
});

test("an unattended turn never records the chat's tier, so its read-only fallback doesn't bring back the trust note (Bugbot, #2068)", async () => {
  const home = tmp('unattended-tier-');
  const r = runner(home, box(), pr);
  // The owner's own turn records the review tier.
  await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true, ownerTurn: true }));
  assert.equal((await r.history('p1--review-4242')).approvals, true);
  // Later (a runner with no turn running, the same chat's files): an unattended turn with approvals falls back to
  // read-only, and neither its turn-start nor the chat's tier says so.
  const b = box();
  const later = runner(home, b, pr);
  const update = await later.sendMessage(job({ permissionMode: 'dontAsk', approvals: true, unattended: true }));
  const meta = b.procs.get(update.turnId).meta;
  assert.equal(meta.mode, 'dontAsk');
  assert.equal(meta.ownerTurn, undefined);
  assert.equal((await later.history('p1--review-4242')).approvals, true, "the owner's tier stands");
});

test('agent.js hands chat-send\'s unattended to the runner', () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /\bunattended: msg\.unattended === true\b/);
});

/** The running turn ends (its wrapper wrote exit), so the next message starts. */
async function endTurn(r, b, turnId) {
  const { dir } = b.procs.get(turnId);
  fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code: 0 }));
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: 0 })}\n`);
  await r.poll(); await r.poll();
}

test("the tier of the chat's last turn with approvals is kept apart, so an owner's turn without them doesn't hide a member's", async () => {
  const b = box();
  const r = runner(tmp('tier-asking-'), b, pr);
  // No turn with approvals yet: history says nothing of one.
  const owner = await r.sendMessage(job({ permissionMode: 'dontAsk', ownerTurn: true }));
  assert.equal((await r.history('p1--review-4242')).askingApprovals, undefined);
  await endTurn(r, b, owner.turnId);
  // A member's turn carries approvals and asks on the PR's checkout.
  const member = await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.equal(b.procs.get(member.turnId).meta.mode, 'default');
  assert.deepEqual([(await r.history('p1--review-4242')).approvals, (await r.history('p1--review-4242')).askingApprovals], [true, true]);
  await endTurn(r, b, member.turnId);
  // The owner's turn under review-chat-follows-permissions-enabled carries none: the last turn's tier says no, the asking one stands.
  const next = await r.sendMessage(job({ permissionMode: 'dontAsk', ownerTurn: true }));
  await r.poll();
  assert.equal(b.procs.get(next.turnId).meta.mode, 'dontAsk');
  const h = await r.history('p1--review-4242');
  assert.equal(h.approvals, undefined, "the owner's last turn ran no review tier");
  assert.equal(h.askingApprovals, true, "a turn with approvals asks on this checkout");
});

test('a turn with approvals on an ordinary checkout (a PR only linked to the session) says it ran no review tier', async () => {
  const b = box();
  const r = runner(tmp('tier-asking-own-'), b, { ...own, checkout: null });
  const member = await r.sendMessage(job({ permissionMode: 'dontAsk', approvals: true }));
  assert.equal(b.procs.get(member.turnId).meta.mode, 'dontAsk', 'read-only: no PR or fork mark');
  assert.equal((await r.history('p1--review-4242')).askingApprovals, false);
  await endTurn(r, b, member.turnId);
  await r.sendMessage(job({ permissionMode: 'dontAsk', ownerTurn: true }));
  assert.equal((await r.history('p1--review-4242')).askingApprovals, false, 'kept by a turn without approvals');
});
