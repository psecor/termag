'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CAPABILITIES, spaceTurnOf, spaceTurnRefusal, memoryLoadedOf, uncheckedMemory, guestEnv, guestMirrorRoot, guestMemoryRoot, guestPermissions, guestReadAllowed, prepareGuestConfigDir, guestNotice,
  guestRootRefusal, guestLinkRefusal, sessionAuthorOf, mayResume, pinMemory, unpinMemory, cacheGenerationOf, NO_AUTO_MEMORY, takeSwapLock,
} = require('./chat-guest');
const { prepareChatConfigDir } = require('./chat-runner');

/** A box home: the orchestrator project, two spaces' mirrors, and the things a guest must never read. */
function boxHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-guest-')));
  const mk = (rel, body = 'x') => { fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); fs.writeFileSync(path.join(home, rel), body); };
  mk('space-payments/AGENTS.md');
  mk('termag/spaces/payments/notes.md');
  mk('termag/spaces/other/secret-plan.md');
  mk('termag/projects-list.json');
  mk('.config/gh/hosts.yml', 'oauth_token: gho_x');
  mk('.config/termag/agent.json', '{"token":"tmag_x"}');
  mk('.aws/credentials');
  mk('.ssh/id_ed25519');
  mk('.claude/settings.json', '{}');
  mk('.claude.json', '{}');
  mk('other-checkout/.env');
  return home;
}

test('capability: chat-guest-v1', () => {
  assert.deepEqual(CAPABILITIES, ['chat-guest-v1']);
});

test('spaceTurnOf: none of the fields is not a space turn; an unknown profile is guest and an unstated context is mixed', () => {
  assert.equal(spaceTurnOf({}), null);
  assert.deepEqual(spaceTurnOf({ promptAuthorUserId: 'u1', ownerUserId: 'u1' }), { profile: 'guest', promptAuthorUserId: 'u1', ownerUserId: 'u1', mixed: true, elevated: false, memoryChecked: null });
  assert.equal(spaceTurnOf({ profile: 'admin' }).profile, 'guest');
  assert.equal(spaceTurnOf({ profile: 'owner', mixed: 'no' }).mixed, true);
  assert.equal(spaceTurnOf({ profile: 'owner', elevated: 'yes' }).elevated, false);
  assert.equal(spaceTurnOf({ profile: 'owner', promptAuthorUserId: '../x' }).promptAuthorUserId, null);
});

test('spaceTurnRefusal: an open mode only for the owner\'s own prompt over an unmixed or elevated context', () => {
  const owner = { profile: 'owner', promptAuthorUserId: 'u-owner', ownerUserId: 'u-owner', mixed: false, elevated: false };
  assert.equal(spaceTurnRefusal('auto', owner), null);
  assert.equal(spaceTurnRefusal('auto', { ...owner, mixed: true, elevated: true }), null);
  // Every refusal is mode-refused, so the backend reads it as the box's own no.
  for (const [mode, turn] of [
    ['auto', { ...owner, promptAuthorUserId: 'u-editor' }],
    ['auto', { ...owner, promptAuthorUserId: null, ownerUserId: null }],
    ['auto', { ...owner, mixed: true }],
    ['auto', { ...owner, profile: 'guest' }],
    ['bypassPermissions', owner],
  ]) assert.match(spaceTurnRefusal(mode, turn), /^mode-refused: /, `${mode} ${JSON.stringify(turn)}`);
  // A read-only turn is never refused; a send that isn't a space turn is never this module's.
  assert.equal(spaceTurnRefusal('dontAsk', { ...owner, promptAuthorUserId: 'u-editor', mixed: true }), null);
  assert.equal(spaceTurnRefusal('bypassPermissions', null), null);
});

test('guestEnv: strips every TERMAG_* variable and the GitHub tokens, keeps the rest', () => {
  assert.deepEqual(guestEnv({ PATH: '/bin', HOME: '/h', TERMAG_TOKEN: 'tmag_x', TERMAG_ASK_THREAD: 't', GH_TOKEN: 'gho', GITHUB_TOKEN: 'ghp', ANTHROPIC_BASE_URL: 'u' }),
    { PATH: '/bin', HOME: '/h', ANTHROPIC_BASE_URL: 'u' });
});

test('guestMirrorRoot: this space\'s mirror, only when every component from ~/termag is a real directory', () => {
  const home = boxHome();
  assert.equal(guestMirrorRoot(home, 'payments'), path.join(home, 'termag/spaces/payments'));
  assert.equal(guestMirrorRoot(home, 'missing'), null);
  assert.equal(guestMirrorRoot(home, '../.config'), null);
  // A symlinked mirror root is left out.
  fs.symlinkSync(path.join(home, '.config'), path.join(home, 'termag/spaces/linked'));
  assert.equal(guestMirrorRoot(home, 'linked'), null);
  // So is a mirror under a symlinked ~/termag/spaces.
  const other = boxHome();
  fs.rmSync(path.join(other, 'termag/spaces'), { recursive: true });
  fs.symlinkSync(path.join(home, 'termag/spaces'), path.join(other, 'termag/spaces'));
  assert.equal(guestMirrorRoot(other, 'payments'), null);
});

test('negative: a guest Read of credentials, the box token, another checkout or another space\'s mirror is denied', () => {
  const home = boxHome();
  const projectDir = path.join(home, 'space-payments');
  const perms = guestPermissions(home, { projectDir, mirrorRoot: guestMirrorRoot(home, 'payments') });
  const at = rel => path.join(home, rel);
  // The two roots.
  assert.equal(guestReadAllowed(at('space-payments/AGENTS.md'), perms), true);
  assert.equal(guestReadAllowed(at('termag/spaces/payments/notes.md'), perms), true);
  // Everything else.
  for (const rel of ['.config/gh/hosts.yml', '.aws/credentials', '.config/termag/agent.json', '.ssh/id_ed25519', '.claude/settings.json', '.claude.json',
    'other-checkout/.env', 'termag/spaces/other/secret-plan.md', 'termag/projects-list.json', 'space-payments/../.aws/credentials']) {
    assert.equal(guestReadAllowed(at(rel), perms), false, rel);
  }
  for (const abs of ['/proc/self/environ', '/etc/passwd', '/tmp/x']) assert.equal(guestReadAllowed(abs, perms), false, abs);
  // Each of those is denied explicitly, not only by not being allowed.
  for (const rel of ['.config', '.aws', '.ssh', '.claude', 'other-checkout', 'termag/spaces/other']) {
    assert.ok(perms.deny.includes(`Read(/${at(rel)}/**)`), rel);
  }
  // No deny rule covers a root (deny outranks allow).
  for (const rule of perms.deny) {
    const root = /^Read\(\/(.+?)(\/\*\*)?\)$/.exec(rule)[1];
    assert.ok(!projectDir.startsWith(`${root}/`) && projectDir !== root, rule);
  }
  assert.deepEqual(perms.allow, [`Read(/${projectDir}/**)`, `Read(/${at('termag/spaces/payments')}/**)`]);
  assert.equal(perms.defaultMode, 'dontAsk');
});

test('negative: with no usable mirror, the guest reads the project only', () => {
  const home = boxHome();
  const perms = guestPermissions(home, { projectDir: path.join(home, 'space-payments'), mirrorRoot: null });
  assert.equal(guestReadAllowed(path.join(home, 'termag/spaces/payments/notes.md'), perms), false);
  assert.equal(guestReadAllowed(path.join(home, 'space-payments/AGENTS.md'), perms), true);
});

test('prepareGuestConfigDir: the gateway credential with its env stripped, and the guest permissions, one dir per space and project', () => {
  const home = boxHome();
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({
    apiKeyHelper: '/usr/local/bin/key', env: { ANTHROPIC_BASE_URL: 'https://gw', TERMAG_TOKEN: 'tmag_x', GH_TOKEN: 'gho' },
    permissions: { allow: ['Read(//home/**)', 'Bash(*)'] },
  }));
  const projectDir = path.join(home, 'space-payments');
  const a = prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir });
  const settings = JSON.parse(fs.readFileSync(path.join(a.dir, 'settings.json'), 'utf8'));
  assert.equal(settings.apiKeyHelper, '/usr/local/bin/key');
  assert.deepEqual(settings.env, { ANTHROPIC_BASE_URL: 'https://gw', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  assert.equal(settings.autoMemoryEnabled, false);
  // The owner's own allow rules never load: only the guest's.
  assert.deepEqual(settings.permissions, a.permissions);
  assert.ok(!JSON.stringify(settings.permissions).includes('Bash'));
  assert.equal(a.mirrorRoot, path.join(home, 'termag/spaces/payments'));
  const b = prepareGuestConfigDir(home, { projectDir, space: 'other' }, { prepareChatConfigDir });
  assert.notEqual(a.dir, b.dir);
  assert.ok(a.dir.startsWith(path.join(home, '.termag/chat-guest-config/')));
});

test('memoryLoadedOf / uncheckedMemory: memory paths only, ETags compared bare, nothing checked means all unchecked', () => {
  const loaded = memoryLoadedOf({ files: { 'prompt.md': '"p1"', 'memory/a.md': 'W/"a1"', 'tools/t/x.json': '"t"', 'automations/x/n.md': '"n"' } });
  assert.deepEqual(loaded, [{ path: '.termag/memory/a.md', etag: 'a1' }, { path: '.termag/prompt.md', etag: 'p1' }]);
  assert.equal(memoryLoadedOf({ off: true, files: { 'prompt.md': 'p' } }), null);
  assert.equal(memoryLoadedOf(null), null);
  assert.deepEqual(uncheckedMemory(loaded, [{ path: '.termag/memory/a.md', etag: 'a1' }, { path: '.termag/prompt.md', etag: 'p1' }]), []);
  assert.deepEqual(uncheckedMemory(loaded, [{ path: '.termag/prompt.md', etag: 'p1' }]), [{ path: '.termag/memory/a.md', etag: 'a1' }]);
  assert.deepEqual(uncheckedMemory(loaded, null), loaded);
  assert.deepEqual(uncheckedMemory(null, null), []);
});

test('negative: a skill the session\'s index names is loaded too, so an unjudged one demotes the turn (review 4499319701)', () => {
  const loaded = memoryLoadedOf({ files: { 'prompt.md': '"p1"', 'skills/kit/SKILL.md': '"s1"' } });
  assert.deepEqual(loaded, [{ path: '.termag/prompt.md', etag: 'p1' }, { path: '.termag/skills/kit/SKILL.md', etag: 's1' }]);
  // The backend judged the prompt only: the editor's skill is unchecked.
  assert.deepEqual(uncheckedMemory(loaded, [{ path: '.termag/prompt.md', etag: 'p1' }]), [{ path: '.termag/skills/kit/SKILL.md', etag: 's1' }]);
});

test('a guest reads the memory its index and notices name, and nothing else under ~/.termag (review 4590635936)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-mem-'));
  const projectDir = path.join(home, 'termag/projects/space-payments');
  fs.mkdirSync(projectDir, { recursive: true });
  // The memory cache as cli/src/spaceMemory.ts lays it out (spaceDir: ~/.termag/spaces/<space>), with its index naming
  // `<dir>/files/memory/<name>.md` and a notice pointing at `<dir>/index.md`.
  const dir = path.join(home, '.termag/spaces/payments');
  fs.mkdirSync(path.join(dir, 'files/memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'files/skills/deploy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'files/memory/deploy.md'), 'x');
  fs.writeFileSync(path.join(dir, 'index.md'), `- deploy — how — ${path.join(dir, 'files', 'memory/deploy.md')}\n`);
  fs.mkdirSync(path.join(home, '.termag/spaces/other/files/memory'), { recursive: true });
  fs.mkdirSync(path.join(home, '.termag/spaces/.sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.termag/config.json'), '{"token":"tmag_x"}');
  assert.equal(guestMemoryRoot(home, 'payments'), dir);
  const g = prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir });
  assert.equal(g.memoryRoot, dir);
  const index = fs.readFileSync(path.join(dir, 'index.md'), 'utf8');
  const named = /— (\/\S+\.md)$/m.exec(index)[1];
  assert.equal(guestReadAllowed(named, g.permissions), true);
  assert.equal(guestReadAllowed(path.join(dir, 'index.md'), g.permissions), true);
  assert.equal(guestReadAllowed(path.join(dir, 'files/skills/deploy/SKILL.md'), g.permissions), true);
  for (const no of ['.termag/config.json', '.termag/spaces/other/files/memory/a.md', '.termag/spaces/.sessions/s.json', '.termag/spaces/default.json', '.termag/chat-guest-config']) {
    assert.equal(guestReadAllowed(path.join(home, no), g.permissions), false, no);
  }
  assert.match(guestNotice(null, null, g.memoryRoot), /the space's memory at /);
  // A symlink anywhere on the way is no memory root.
  const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-mem-link-'));
  fs.mkdirSync(path.join(linked, '.termag'));
  fs.symlinkSync(path.join(home, '.termag/spaces'), path.join(linked, '.termag/spaces'));
  assert.equal(guestMemoryRoot(linked, 'payments'), null);
});

test('negative: a project at or above the home, or holding or inside a secret tree, is no guest root: the turn is refused (review 4622790594)', () => {
  const home = boxHome();
  const at = rel => path.join(home, rel);
  // A symlink that carries an innocent-looking path to the home.
  fs.mkdirSync(at('termag/projects'), { recursive: true });
  fs.symlinkSync(home, at('termag/projects/looks-fine'));
  for (const projectDir of [home, path.dirname(home), '/', at('.aws'), at('.ssh/keys'), at('.termag'), at('.config'), at('.claude/projects'), at('termag/projects/looks-fine'), 'relative/dir']) {
    assert.match(guestRootRefusal(home, projectDir) || '', /^path-refused: /, projectDir);
    assert.throws(() => prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir }), /path-refused/, projectDir);
    // guestPermissions alone never makes it a root either: the home's denies stand.
    const perms = guestPermissions(home, { projectDir, mirrorRoot: guestMirrorRoot(home, 'payments') });
    for (const rel of ['.aws/credentials', '.ssh/id_ed25519', '.config/termag/agent.json', '.termag/config.json']) {
      assert.equal(guestReadAllowed(at(rel), perms), false, `${projectDir}: ${rel}`);
    }
  }
  // A real project under the home is fine.
  assert.equal(guestRootRefusal(home, at('space-payments')), null);
});

test('negative: no guest root at or inside ~/.termag or any other held entry, by its path or a symlink to it (reviews 4623184975, 4623417839)', () => {
  const home = boxHome();
  const at = rel => path.join(home, rel);
  for (const rel of ['.termag/chats', '.termag/chats/p1--ws1', '.termag/spaces', '.termag/spaces/payments', '.termag/spaces/other/files', '.termag/subagent/threads/t1/repo']) fs.mkdirSync(at(rel), { recursive: true });
  fs.writeFileSync(at('.termag/chats/p1--ws1/events.jsonl'), '{"type":"text","text":"someone else\'s chat"}');
  fs.writeFileSync(at('.termag/spaces/other/files/secret.md'), 'another space');
  // Symlinks with innocent names, into the transcripts and another space's memory.
  fs.mkdirSync(at('projects'), { recursive: true });
  fs.symlinkSync(at('.termag/chats'), at('projects/chats-link'));
  fs.symlinkSync(at('.termag/spaces/other'), at('projects/space-link'));
  for (const rel of ['.termag', '.termag/chats', '.termag/chats/p1--ws1', '.termag/spaces', '.termag/spaces/payments', '.termag/spaces/other/files', '.termag/subagent/threads/t1/repo', '.netrc', '.claude.json', 'projects/chats-link', 'projects/space-link']) {
    const projectDir = at(rel);
    assert.match(guestRootRefusal(home, projectDir) || '', /^path-refused: .* is inside ~\/(\.termag|\.netrc|\.claude\.json),/, rel);
    assert.throws(() => prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir }), /path-refused/, rel);
    // Never a root, so the transcripts and the other space stay denied.
    const perms = guestPermissions(home, { projectDir, mirrorRoot: guestMirrorRoot(home, 'payments') });
    assert.equal(guestReadAllowed(at('.termag/chats/p1--ws1/events.jsonl'), perms), false, rel);
    assert.equal(guestReadAllowed(at('.termag/spaces/other/files/secret.md'), perms), false, rel);
  }
});

test('a symlinked project is a root at its canonical target too, whose siblings stay denied (review 4622781946)', () => {
  const home = boxHome();
  const at = rel => path.join(home, rel);
  fs.mkdirSync(at('src/space-payments'), { recursive: true });
  fs.writeFileSync(at('src/space-payments/AGENTS.md'), 'x');
  fs.mkdirSync(at('src/unrelated'), { recursive: true });
  fs.writeFileSync(at('src/unrelated/.env'), 'SECRET=1');
  fs.mkdirSync(at('termag/projects'), { recursive: true });
  fs.symlinkSync(at('src/space-payments'), at('termag/projects/space-payments'));
  const perms = guestPermissions(home, { projectDir: at('termag/projects/space-payments'), mirrorRoot: guestMirrorRoot(home, 'payments') });
  assert.equal(guestReadAllowed(at('src/space-payments/AGENTS.md'), perms), true);
  assert.equal(guestReadAllowed(at('termag/projects/space-payments/AGENTS.md'), perms), true);
  for (const rel of ['src/unrelated/.env', '.aws/credentials', 'other-checkout/.env']) assert.equal(guestReadAllowed(at(rel), perms), false, rel);
  assert.ok(perms.deny.includes(`Read(/${at('src/unrelated')}/**)`));
  // No deny rule covers either path of the project.
  for (const rule of perms.deny) {
    const root = /^Read\(\/(.+?)(\/\*\*)?\)$/.exec(rule)[1];
    for (const p of [at('src/space-payments'), at('termag/projects/space-payments')]) assert.ok(!p.startsWith(`${root}/`) && p !== root, rule);
  }
});

test('negative: mayResume: a space turn resumes only its own author\'s session; no author, or none recorded, never (review 4622790571)', () => {
  const turn = id => spaceTurnOf({ profile: 'guest', promptAuthorUserId: id });
  assert.equal(sessionAuthorOf(turn('u-a')), 'user:u-a');
  assert.equal(mayResume(turn('u-a'), { author: 'user:u-a' }), true);
  assert.equal(mayResume(turn('u-b'), { author: 'user:u-a' }), false);
  assert.equal(mayResume(turn('u-b'), { author: null }), false);
  assert.equal(mayResume(turn(undefined), { author: null }), false);
  // Any other chat's turn is not this rule's.
  assert.equal(mayResume(null, { author: null }), true);
});

test('pinMemory / unpinMemory / cacheGenerationOf: a pin under the space\'s cache, only on the judged generation, under the swap lock (reviews 4622790585, 4623082837)', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guest-pin-')));
  const dir = path.join(home, '.termag/spaces/payments');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ generation: 'g1' }));
  assert.equal(cacheGenerationOf(home, 'payments'), 'g1');
  assert.equal(cacheGenerationOf(home, 'other'), null);
  const pins = path.join(home, '.termag/spaces/.payments.pins');
  // The cache moved past what the session was judged on: no pin, and none left behind.
  assert.equal(pinMemory(home, 'payments', 'p1--slack-old', 'g0'), null);
  assert.deepEqual(fs.readdirSync(pins), []);
  const pin = pinMemory(home, 'payments', 'p1--slack-abc', 'g1');
  assert.equal(pin, path.join(pins, 'p1--slack-abc'));
  assert.ok(fs.existsSync(pin));
  // The swap lock is released.
  assert.ok(!fs.existsSync(path.join(home, '.termag/spaces/.payments.swap')));
  const perms = guestPermissions(home, { projectDir: path.join(home, 'proj'), memoryRoot: guestMemoryRoot(home, 'payments') });
  assert.equal(guestReadAllowed(pin, perms), false);
  // Only a pin's path is removed.
  const other = path.join(home, '.termag/config.json');
  fs.writeFileSync(other, '{}');
  unpinMemory(home, other);
  assert.ok(fs.existsSync(other));
  unpinMemory(home, pin);
  assert.ok(!fs.existsSync(pin));
  // No real cache, or a name that is a path: no pin, so the turn can't be open.
  assert.equal(pinMemory(home, 'other', 'x', 'g1'), null);
  assert.equal(pinMemory(home, 'payments', '../escape', 'g1'), null);
});

test('negative: a sync holding the swap lock (between its pin check and its swap) gets no pin under it; a stale lock is taken over (review 4623082837)', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guest-pin-')));
  const dir = path.join(home, '.termag/spaces/payments');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ generation: 'g1' }));
  const lock = path.join(home, '.termag/spaces/.payments.swap');
  // A live holder (this process stands in for the sync).
  const live = `${process.pid}:sync`;
  fs.writeFileSync(lock, live);
  assert.equal(pinMemory(home, 'payments', 'p1--slack-a', 'g1'), null);
  assert.ok(!fs.existsSync(path.join(home, '.termag/spaces/.payments.pins/p1--slack-a')));
  assert.equal(fs.readFileSync(lock, 'utf8'), live);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.ok(pinMemory(home, 'payments', 'p1--slack-b', 'g1'));
  assert.ok(!fs.existsSync(lock));
  // A holder that is gone is stale at once.
  fs.writeFileSync(lock, '999999999:dead');
  assert.ok(pinMemory(home, 'payments', 'p1--slack-c', 'g1'));
  assert.ok(!fs.existsSync(lock));
});

test('negative: breaking a stale swap lock never removes one another contender took meanwhile (review 4623256505)', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guest-swap-')));
  fs.mkdirSync(path.join(home, '.termag/spaces'), { recursive: true });
  const lock = path.join(home, '.termag/spaces/.payments.swap');
  fs.writeFileSync(lock, '999999999:dead');
  const theirs = `${process.pid}:theirs`;
  let raced = false;
  // Between this contender's stale read and its rename, another breaks the stale lock and takes it.
  const fsImpl = { ...fs, renameSync: (from, to) => { if (!raced && from === lock) { raced = true; fs.rmSync(lock); fs.writeFileSync(lock, theirs); } return fs.renameSync(from, to); } };
  assert.equal(takeSwapLock(home, 'payments', fsImpl), null);
  assert.ok(raced);
  // Theirs is back where it was, and nothing is left aside.
  assert.equal(fs.readFileSync(lock, 'utf8'), theirs);
  assert.deepEqual(fs.readdirSync(path.join(home, '.termag/spaces')).filter(n => n.includes('.break-')), []);
  // A release removes only its own lock.
  fs.rmSync(lock);
  const release = takeSwapLock(home, 'payments', fs);
  fs.writeFileSync(lock, theirs);
  release();
  assert.equal(fs.readFileSync(lock, 'utf8'), theirs);
});

test('negative: a holder that releases while a breaker has its lock aside leaves no lock behind (review 4623393472)', () => {
  for (const linkFirst of [false, true]) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guest-swap-')));
    const spaces = path.join(home, '.termag/spaces');
    fs.mkdirSync(spaces, { recursive: true });
    const lock = path.join(spaces, '.payments.swap');
    fs.writeFileSync(lock, '999999999:dead');
    let theirs = null;
    // This breaker judges the dead lock stale; before its rename, another breaks it and takes the lock (theirs).
    // Theirs is renamed aside, and its holder releases while it is there: before the link back, or just after it.
    const fsImpl = {
      ...fs,
      renameSync: (from, to) => { if (!theirs && from === lock) { theirs = takeSwapLock(home, 'payments', fs); assert.ok(theirs); } return fs.renameSync(from, to); },
      linkSync: (from, to) => {
        if (linkFirst) { fs.linkSync(from, to); theirs(); return; }
        theirs();
        return fs.linkSync(from, to);
      },
    };
    const mine = takeSwapLock(home, 'payments', fsImpl);
    assert.ok(mine, `${linkFirst}: the lock is free once theirs is released, so this breaker takes it`);
    assert.match(fs.readFileSync(lock, 'utf8'), new RegExp(`^${process.pid}:`));
    mine();
    assert.ok(!fs.existsSync(lock), `${linkFirst}: nothing is left under a live pid`);
    assert.deepEqual(fs.readdirSync(spaces).filter(n => n.includes('.break-')), []);
  }
});

test('NO_AUTO_MEMORY names the settings key and variable the installed Claude Code declares (review 4622790571)', t => {
  // The Claude Code on this box: CLAUDE_BIN, else `claude` on PATH, resolved through its npm shim to the binary.
  let bin = process.env.CLAUDE_BIN || '';
  if (!bin) { try { bin = require('node:child_process').execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim(); } catch { bin = ''; } }
  if (!bin || !fs.existsSync(bin)) { t.skip('no claude binary on this machine'); return; }
  const real = fs.realpathSync(bin);
  const bytes = fs.readFileSync(real);
  // The settings schema's declaration of the key, and the variable's read in the auto-memory switch.
  assert.ok(bytes.includes(`${NO_AUTO_MEMORY.setting}:()=>`), `${real} declares no setting ${NO_AUTO_MEMORY.setting}`);
  assert.ok(bytes.includes(`${NO_AUTO_MEMORY.setting}:()=>I().optional().describe("Enable auto-memory`) || bytes.includes(`${NO_AUTO_MEMORY.setting}===!1`), `${real}: ${NO_AUTO_MEMORY.setting} is not the auto-memory switch`);
  assert.ok(bytes.includes(`process.env.${NO_AUTO_MEMORY.env}`), `${real} reads no ${NO_AUTO_MEMORY.env}`);
});

test('negative: a symlink under the guest\'s roots that resolves outside them refuses the turn, however it gets there (security review 4623140890)', () => {
  const home = boxHome();
  const at = rel => path.join(home, rel);
  const projectDir = at('space-payments');
  const mirrorRoot = guestMirrorRoot(home, 'payments');
  const fresh = () => { fs.rmSync(at('space-payments/docs'), { recursive: true, force: true }); fs.mkdirSync(at('space-payments/docs/deep/er'), { recursive: true }); };
  const cases = {
    'a file link to ~/.aws/credentials': () => fs.symlinkSync(at('.aws/credentials'), at('space-payments/docs/creds')),
    'a relative directory link to ~/.ssh': () => fs.symlinkSync('../../.ssh', at('space-payments/docs/keys')),
    'a link to the box token deep in the tree': () => fs.symlinkSync(at('.config/termag/agent.json'), at('space-payments/docs/deep/er/agent.json')),
    'a chain: an inside link to an outside one': () => { fs.symlinkSync(at('.claude.json'), at('space-payments/docs/out')); fs.symlinkSync('out', at('space-payments/docs/in')); },
    'a dangling link into ~/.aws': () => fs.symlinkSync(at('.aws/not-yet'), at('space-payments/docs/later')),
    'a link to another checkout': () => fs.symlinkSync(at('other-checkout'), at('space-payments/docs/other')),
    'a link to the home': () => fs.symlinkSync(home, at('space-payments/docs/home')),
  };
  for (const [name, plant] of Object.entries(cases)) {
    fresh();
    plant();
    assert.match(guestLinkRefusal([projectDir, mirrorRoot]) || '', /^path-refused: .* outside what a guest may read$/, name);
    assert.throws(() => prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir }), /path-refused/, name);
  }
  // A link into the mirror too.
  fresh();
  fs.symlinkSync(at('termag/spaces/other/secret-plan.md'), at('termag/spaces/payments/plan.md'));
  assert.match(guestLinkRefusal([projectDir, mirrorRoot]) || '', /path-refused/);
  fs.rmSync(at('termag/spaces/payments/plan.md'));
  // Links that stay inside a root, into another root, or to the project's own canonical path are fine.
  fresh();
  fs.symlinkSync('../AGENTS.md', at('space-payments/docs/AGENTS.md'));
  fs.symlinkSync(at('termag/spaces/payments/notes.md'), at('space-payments/docs/notes.md'));
  assert.equal(guestLinkRefusal([projectDir, mirrorRoot]), null);
  assert.ok(prepareGuestConfigDir(home, { projectDir, space: 'payments' }, { prepareChatConfigDir }).dir);
  // A tree too big to check is refused rather than guessed at.
  assert.match(guestLinkRefusal([projectDir], fs, 2) || '', /more than 2 files/);
});
