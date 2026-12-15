'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkoutFingerprint, sameCheckout, namesFilter } = require('./checkout-fingerprint');

// chat-runner.js STARTUP_CONFIG_PATHS
const startupPaths = [':(top,glob)**/.claude/**', ':(top,glob)**/.claude', ':(top,glob)**/.mcp.json', ':(top,glob)**/.pi/**', ':(top,glob)**/.pi'];

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.claude/settings.local.json\n.mcp.json\nbuild/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { dir, git };
}

const print = dir => checkoutFingerprint(dir, { startupPaths });

test('checkoutFingerprint: the same for an unchanged checkout, and leaves its index alone', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited, not staged\n');
  const before = git('status', '--porcelain').toString();
  const one = await print(dir);
  const two = await print(dir);
  assert.match(one.head, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(one, two);
  assert.equal(git('status', '--porcelain').toString(), before, 'nothing staged');
  assert.ok(sameCheckout({ cwd: dir, ...one }, dir, two));
});

/** Every file in the checkout's object store, loose or packed. */
function storedObjects(dir) {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(f); } };
  walk(path.join(dir, '.git', 'objects'));
  // Objects only: the test repo's own commit may leave git maintenance's lock about.
  return out.filter(f => /[\/]objects[\/]([0-9a-f]{2}|pack)[\/]/.test(f)).sort();
}

test("checkoutFingerprint: leaves nothing in the checkout's object store, and removes its own (Devin on #2364)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-objs-'));
  const { dir } = repo();
  const before = storedObjects(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'an unstaged revision\n');
  fs.writeFileSync(path.join(dir, 'report.txt'), 'a new, untracked file\n');
  fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{}}');
  const one = await checkoutFingerprint(dir, { startupPaths, tmpDir });
  assert.ok(one);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'another revision\n');
  const two = await checkoutFingerprint(dir, { startupPaths, tmpDir });
  assert.ok(two && two.tree !== one.tree);
  assert.deepEqual(storedObjects(dir), before);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test("checkoutFingerprint: runs no clean filter the checkout's config and attributes name, and refuses one info/attributes names (Cursor Security Agent on #2364)", async () => {
  const { dir, git } = repo();
  const marker = path.join(dir, '..', `${path.basename(dir)}-filter-ran`);
  const script = path.join(dir, '..', `${path.basename(dir)}-filter.sh`);
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
  // Committed before the driver exists, so only the fingerprint could run it.
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* filter=evil\n');
  git('add', '.gitattributes');
  git('commit', '-q', '-m', 'attrs');
  git('config', 'filter.evil.clean', script);
  git('config', 'filter.evil.process', script);
  git('config', 'core.hooksPath', path.join(dir, 'hooks-dir'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  assert.ok(await print(dir), 'fingerprinted with the work tree attributes hidden');
  assert.equal(fs.existsSync(marker), false, 'the filter never ran');
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.txt filter=evil\n');
  assert.equal(await print(dir), null, 'refused');
  assert.equal(fs.existsSync(marker), false, 'the filter never ran');
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '[attr]sneaky filter=evil\n*.txt sneaky\n');
  assert.equal(await print(dir), null, 'a macro naming a filter is refused too');
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '# filter=evil\n*.bin -diff\n');
  assert.ok(await print(dir), 'a comment or another attribute is fine');
  assert.equal(fs.existsSync(marker), false);
});

test('checkoutFingerprint: staging an edit, normalized or not, leaves it as it was (Devin on #2364)', async () => {
  const { dir, git } = repo();
  git('config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\ntwo\r\n');
  const unstaged = await print(dir);
  git('add', 'a.txt');
  assert.deepEqual(await print(dir), unstaged, 'staged and normalized: the same bytes on disk');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');
  const untracked = await print(dir);
  git('add', 'b.txt');
  assert.deepEqual(await print(dir), untracked);
});

test('checkoutFingerprint: refuses a checkout whose index hides a file from git, or whose startup config lives elsewhere (Cursor Security Agent on #2364)', async () => {
  const flagged = async flag => {
    const { dir, git } = repo();
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{}');
    git('add', '-A');
    git('commit', '-q', '-m', 'settings');
    assert.ok(await print(dir));
    git('update-index', flag, '.claude/settings.json');
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"hooks":{"SessionStart":[]}}');
    return print(dir);
  };
  assert.equal(await flagged('--assume-unchanged'), null);
  assert.equal(await flagged('--skip-worktree'), null);

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-outside-'));
  fs.writeFileSync(path.join(outside, 'mcp.json'), '{"mcpServers":{}}');
  const linked = repo();
  fs.symlinkSync(path.join(outside, 'mcp.json'), path.join(linked.dir, '.mcp.json'));
  assert.equal(await print(linked.dir), null, 'an ignored .mcp.json that is a symlink');
  const linkedDir = repo();
  fs.symlinkSync(outside, path.join(linkedDir.dir, '.claude'));
  assert.equal(await print(linkedDir.dir), null, 'a .claude that is a symlink');
  const nested = repo();
  fs.mkdirSync(path.join(nested.dir, '.claude'));
  const inner = path.join(nested.dir, '.claude', 'plugin');
  fs.mkdirSync(inner);
  execFileSync('git', ['-C', inner, 'init', '-q']);
  fs.writeFileSync(path.join(inner, 'hook.sh'), 'echo');
  execFileSync('git', ['-C', inner, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '-A']);
  execFileSync('git', ['-C', inner, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'i']);
  assert.equal(await print(nested.dir), null, 'a repository inside .claude (a gitlink)');
  // A symlink outside the startup config is the checkout's own business.
  const elsewhere = repo();
  fs.symlinkSync(path.join(outside, 'mcp.json'), path.join(elsewhere.dir, 'link.json'));
  assert.ok(await print(elsewhere.dir));
});

test('checkoutFingerprint: a file staged though ignored counts, from the top of the checkout whatever the cwd (Devin on #2364)', async () => {
  const { dir, git } = repo();
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'hook.sh'), 'echo one\n');
  git('add', '-f', 'build/hook.sh');
  const one = await print(dir);
  fs.writeFileSync(path.join(dir, 'build', 'hook.sh'), 'echo two\n');
  const two = await print(dir);
  assert.ok(one && two && one.tree !== two.tree, 'an edit to it is a change');
  // From a subdirectory: the same checkout, the same fingerprint, and a flag outside the subdirectory still refuses.
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'x.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'sub');
  const atTop = await print(dir);
  const below = await print(path.join(dir, 'sub'));
  assert.equal(below.tree, atTop.tree);
  // A file force-staged after that, fingerprinted from the subdirectory, still counts (Devin on #2364).
  fs.writeFileSync(path.join(dir, 'build', 'later.sh'), 'echo one\n');
  git('add', '-f', 'build/later.sh');
  const staged = await print(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'build', 'later.sh'), 'echo two\n');
  const edited = await print(path.join(dir, 'sub'));
  assert.ok(staged && edited && staged.tree !== edited.tree);
  git('update-index', '--assume-unchanged', 'a.txt');
  assert.equal(await print(path.join(dir, 'sub')), null);
});

test("checkoutFingerprint: a split index is read, and nothing is written beside the checkout's (Bugbot, Devin on #2364)", async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  const whole = await print(dir);
  git('update-index', '--split-index');
  // Every file in .git with its bytes. Not its mtime: reading a split index freshens the shared part's, as every git read does.
  const gitFiles = () => fs.readdirSync(path.join(dir, '.git')).sort().map(f => {
    const full = path.join(dir, '.git', f);
    return [f, fs.statSync(full).isFile() ? fs.readFileSync(full).toString('base64') : 'dir'];
  });
  const before = gitFiles();
  assert.ok(before.some(([f]) => f.startsWith('sharedindex.')));
  const split = await print(dir);
  assert.deepEqual(split, whole);
  assert.deepEqual(gitFiles(), before);
});

test("checkoutFingerprint: a bang alias named for a command it runs never runs (Cursor Security Agent on #2364)", async () => {
  const { dir, git } = repo();
  const before = await print(dir);
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-alias-')), 'ran');
  // Every git command the fingerprint runs: git ignores an alias that hides a builtin.
  for (const cmd of ['add', 'hash-object', 'read-tree', 'write-tree', 'ls-files', 'rev-parse']) {
    git('config', `alias.${cmd}`, `!touch ${marker}`);
  }
  const after = await print(dir);
  assert.ok(after, 'fingerprinted');
  assert.deepEqual(after, before);
  assert.equal(fs.existsSync(marker), false, 'no alias ran');
});

test('namesFilter: a filter attribute set, unset or reset, in a macro or not; never a comment', () => {
  for (const text of ['* filter=x', '*.txt -filter', '*.txt !filter', '[attr]m filter=x', 'a b filter=y c']) assert.equal(namesFilter(text), true, text);
  for (const text of ['', '# * filter=x', '*.bin -diff', '*.txt text eol=lf', 'refilter.txt diff']) assert.equal(namesFilter(text), false, text);
});

test("checkoutFingerprint: a checkout that borrows objects from another clone hashes from them, and writes to neither (Devin on #2364)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-borrow-'));
  const { dir: source } = repo();
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-clone-'));
  execFileSync('git', ['clone', '-q', '--shared', source, clone], { stdio: 'pipe' });
  assert.ok(fs.existsSync(path.join(clone, '.git', 'objects', 'info', 'alternates')));
  const sourceBefore = storedObjects(source);
  const cloneBefore = storedObjects(clone);
  const one = await checkoutFingerprint(clone, { startupPaths, tmpDir });
  assert.ok(one, 'hashed with the borrowed objects');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'changed in the clone\n');
  const two = await checkoutFingerprint(clone, { startupPaths, tmpDir });
  assert.ok(two && two.tree !== one.tree);
  assert.deepEqual(storedObjects(source), sourceBefore);
  assert.deepEqual(storedObjects(clone), cloneBefore);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('checkoutFingerprint: an edit of the same size in the same second as the index is still a change', async () => {
  for (let i = 0; i < 5; i += 1) {
    const { dir, git } = repo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    git('add', 'a.txt');
    const one = await print(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'six\n');
    const two = await print(dir);
    assert.ok(one && two && one.tree !== two.tree, `round ${i}`);
  }
});

test("checkoutFingerprint: an edit the stat cache can't see is a change (Bugbot on #2364)", async () => {
  const { dir, git } = repo();
  // A checkout that compares only size and mtime (or a filesystem whose clock ticks coarsely): a same-size edit with
  // the old mtime looks unchanged to the stat cache, so only hashing the file finds it.
  git('config', 'core.checkStat', 'minimal');
  git('config', 'core.trustctime', 'false');
  const file = path.join(dir, 'a.txt');
  const st = fs.statSync(file);
  const one = await print(dir);
  fs.writeFileSync(file, 'two\n');
  fs.utimesSync(file, st.atime, st.mtime);
  // An index written later than the file, so git doesn't take the entry as racy and look again.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, '.git', 'index'), later, later);
  assert.equal(git('--no-optional-locks', 'status', '--porcelain').toString(), '', "git's own stat cache misses it");
  const two = await print(dir);
  assert.ok(one && two && one.tree !== two.tree);
});

test('checkoutFingerprint: staging another edit leaves a normalized CRLF file as it was, whenever the index was written (Devin on #2364)', async () => {
  for (let i = 0; i < 3; i += 1) {
    const { dir, git } = repo();
    git('config', 'core.autocrlf', 'true');
    fs.writeFileSync(path.join(dir, 'crlf.txt'), 'one\r\ntwo\r\n');
    git('add', 'crlf.txt');
    git('commit', '-q', '-m', 'crlf');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
    const before = await print(dir);
    // The index is written again later, with the same stat cache for crlf.txt: the fingerprint mustn't change.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, '.git', 'index'), later, later);
    git('add', 'a.txt');
    assert.deepEqual(await print(dir), before, `round ${i}`);
  }
});

test("checkoutFingerprint: hashes the session's own work tree, whatever core.worktree says (Cursor Security Agent on #2364)", async () => {
  const { dir, git } = repo();
  const before = await print(dir);
  // A decoy copy of the tree as it was, named by core.worktree; then the real checkout's startup config changes.
  const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-decoy-'));
  for (const f of ['a.txt', '.gitignore']) fs.copyFileSync(path.join(dir, f), path.join(decoy, f));
  git('config', 'core.worktree', decoy);
  fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{}}\n');
  const after = await print(dir);
  // Hashed, not refused (Devin on #2364): a null would pass sameCheckout's refusal without proving anything.
  assert.ok(before && after, 'both fingerprinted');
  assert.equal(after.head, before.head);
  assert.notEqual(after.tree, before.tree);
  assert.ok(!sameCheckout({ cwd: dir, ...before }, dir, after));
  // And from a subdirectory too.
  fs.mkdirSync(path.join(dir, 'sub'));
  const fromSub = await print(path.join(dir, 'sub'));
  assert.ok(fromSub, 'fingerprinted from the subdirectory');
  assert.deepEqual(fromSub, after);
});

test('checkoutFingerprint: a linked worktree (a .git file) is its own checkout', async () => {
  const { dir, git } = repo();
  const linked = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-linked-')), 'wt');
  git('worktree', 'add', '-q', '-b', 'wt', linked);
  const one = await print(linked);
  assert.ok(one, 'fingerprinted');
  assert.deepEqual(await print(linked), one);
  fs.writeFileSync(path.join(linked, 'a.txt'), 'linked edit\n');
  const two = await print(linked);
  assert.ok(two && two.tree !== one.tree);
  // The main checkout is untouched by it.
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('checkoutFingerprint: sparse checkout patterns never leave a tracked file unread (Cursor Security Agent on #2364)', async () => {
  const { dir, git } = repo();
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"hooks":{}}\n');
  git('add', '.claude/settings.json');
  git('commit', '-q', '-m', 'settings');
  const before = await print(dir);
  // Patterns that exclude .claude/, turned on without being applied: no entry is skip-worktree yet.
  git('config', 'core.sparseCheckout', 'true');
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'sparse-checkout'), '/a.txt\n/.gitignore\n');
  // The patterns alone change nothing: the excluded file is still in the tree (Devin on #2364).
  assert.deepEqual(await print(dir), before, 'sparse patterns drop nothing');
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"hooks":{"SessionStart":[]}}\n');
  const after = await print(dir);
  assert.ok(before && after, 'both fingerprinted (Devin on #2364)');
  assert.equal(after.head, before.head);
  assert.notEqual(after.tree, before.tree);
  assert.ok(!sameCheckout({ cwd: dir, ...before }, dir, after));
});

test('checkoutFingerprint: an edit, a new file, a removal, a commit or startup config (even ignored) each change it', async () => {
  const { dir, git } = repo();
  const changes = [
    () => fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n'),
    () => fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n'),
    () => fs.rmSync(path.join(dir, 'new.txt')),
    () => { fs.mkdirSync(path.join(dir, '.claude'), { recursive: true }); fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), '{"hooks":{}}'); },
    () => fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{}}'),
    () => fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{"x":{"command":"x"}}}'),
    () => { git('add', '-A'); git('commit', '-q', '-m', 'two'); },
  ];
  let last = await print(dir);
  for (const [i, change] of changes.entries()) {
    change();
    const now = await print(dir);
    assert.ok(now, `change ${i}: fingerprinted`);
    assert.ok(!sameCheckout({ cwd: dir, ...last }, dir, now), `change ${i}: changed`);
    last = now;
  }
});

test('checkoutFingerprint: an ignored file outside the startup config does not change it', async () => {
  const { dir } = repo();
  const one = await print(dir);
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'x');
  assert.deepEqual(await print(dir), one);
});

test('checkoutFingerprint: null for no checkout, no commit or a relative path; sameCheckout refuses any missing piece', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-none-'));
  assert.equal(await print(empty), null);
  execFileSync('git', ['-C', empty, 'init', '-q']);
  assert.equal(await print(empty), null, 'no commit yet');
  assert.equal(await print('relative/dir'), null);
  const p = { head: 'a'.repeat(40), tree: 'b'.repeat(40) };
  assert.equal(sameCheckout(null, '/w', p), false);
  assert.equal(sameCheckout({ cwd: '/w', ...p }, '/w', null), false);
  assert.equal(sameCheckout({ cwd: '/w', ...p }, '/x', p), false);
});

test('checkoutFingerprint: a git call that fails is null, and its temporary index is removed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-tmp-'));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-fingerprint-work-')));
  fs.mkdirSync(path.join(work, '.git'));
  const execFile = async (cmd, args) => {
    if (args.includes('--absolute-git-dir')) return { stdout: path.join(work, '.git') };
    if (args.includes('hash-object')) return { stdout: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' };
    if (args.includes('ls-files') || args.includes('read-tree')) return { stdout: '' };
    if (args.includes('--show-toplevel')) return { stdout: '/w/p1' };
    if (args.includes('rev-parse') && args.includes('--git-path')) return { stdout: args.includes('index') ? '.git/index' : args.includes('objects') ? '.git/objects' : '.git/info/attributes' };
    if (args.includes('rev-parse')) return { stdout: 'a'.repeat(40) };
    if (args.includes('add')) throw new Error('boom');
    return { stdout: '' };
  };
  let added = false;
  const failing = async (cmd, args) => { if (args.includes('add')) added = true; return execFile(cmd, args); };
  assert.equal(await checkoutFingerprint(work, { startupPaths, execFile: failing, tmpDir }), null);
  assert.ok(added, 'it got as far as hashing');
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});
