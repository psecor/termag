'use strict';
/**
 * The chat runner's `guest` launch profile (capability chat-guest-v1, security
 * review 4449882498). A space orchestrator's turn for anyone but the box's owner, or the owner's own turn over
 * content someone else wrote ("mixed"), runs as guest:
 *
 * - **Tools:** `--permission-mode dontAsk`, which permissionArgs closes to Read, Grep and Glob, with an empty strict
 *   MCP config, no hooks and no checkout settings.
 * - **Paths:** the turn's scratch config dir allows reads under two roots only, the project's directory and this
 *   space's sync mirror `~/termag/spaces/<space>/` (cli/src/spaceSync.ts mirrorsDir), and denies everything else
 *   under the home (other spaces' mirrors, `~/.config/gh`, `~/.aws`, the box token in `~/.config/termag`, other
 *   checkouts, `~/.claude`) and the system's `/proc`, `/tmp` and the like. Deny rules outrank allow rules in Claude
 *   Code, so the deny list never names an ancestor of a root (guestPermissions). The mirror root is `lstat`ed
 *   component by component from `~/termag` down, as checkInMirrors does: a symlink or a non-directory leaves it out.
 *   A project at or above the home, or holding or inside ~/.aws, ~/.ssh, ~/.termag and the like, refuses the turn
 *   (`path-refused`, guestRootRefusal); a symlinked project is a root at its canonical target too.
 * - **Sessions:** a space turn resumes only a session its own prompt author's turns made (mayResume); another
 *   author's starts its own. The guest config loads no auto memory.
 * - **Environment:** every `TERMAG_*` variable, `GH_TOKEN` and `GITHUB_TOKEN` are stripped (guestEnv; chat-turn.js
 *   childEnv applies it to the turn's process).
 * - **Open modes refused:** a send that names a profile or a prompt author (a space turn) may ask for an open mode
 *   only when the prompt's author is the box's owner and the backend marked the context not mixed, or elevated
 *   for this one turn. Anything else is `mode-refused` and starts nothing, whatever the project's trust tick or a
 *   checkout with no origin (ownTreeRefusal) would allow. bypassPermissions is never a space turn's.
 *
 * - **Memory it was not judged on:** the send carries `memoryChecked`, the `(path, etag)` list the backend judged.
 *   An open turn whose session loaded anything else (a write landed between the backend's check and this box's
 *   fetch) runs as a guest instead, before its process starts, and turn-start says so (`memoryUnchecked`) with
 *   what was loaded (`memoryLoaded`), so the backend marks the session mixed (product owner's call on Q3). An open
 *   turn pins the space's cache until it ends (pinMemory), so no refresh swaps in unjudged memory mid-turn. What
 *   the pin can't hold: the open turn's own tools, which can fetch the space's current memory if it asks them to.
 *
 * A send with none of the space-turn fields is any other chat's, and nothing here applies to it.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CAPABILITIES = ['chat-guest-v1'];

const GUEST = 'guest';
const OWNER = 'owner';
const TRUSTED_MODE = 'bypassPermissions';
const AUTO_MODE = 'auto';

// A space name (the CLI's SPACE_NAME_RE), as space-sync.js checks it.
const SPACE_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
// A termag user id: a cuid, or a short test id.
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The send's space-turn fields, or null for a send that names none (any other chat). An unknown profile is
 * guest, and a context the send doesn't call unmixed is mixed: both fail closed.
 */
function spaceTurnOf({ profile, promptAuthorUserId, ownerUserId, mixed, elevated, memoryChecked } = {}) {
  if (profile === undefined && promptAuthorUserId === undefined && ownerUserId === undefined) return null;
  const id = v => (typeof v === 'string' && USER_ID_RE.test(v) ? v : null);
  return {
    profile: profile === OWNER ? OWNER : GUEST,
    promptAuthorUserId: id(promptAuthorUserId),
    ownerUserId: id(ownerUserId),
    mixed: mixed !== false,
    elevated: elevated === true,
    memoryChecked: memoryCheckedOf(memoryChecked),
  };
}

const bareEtag = e => String(e).trim().replace(/^W\//, '').replace(/^"|"$/g, '');
// The `.termag/` paths a session loads (backend spaceMemory.ts isMemoryPath), and skills: not tools or automations.
// A skill is no memory, but the session's index names it (its name, description and SKILL.md path) and a change
// notice points at it, so another member's skill is content in the session: it is judged with the memory, and one
// the backend didn't judge demotes the turn as unjudged memory does (review 4499319701).
const NOT_MEMORY = ['tools/', 'automations/'];

/**
 * What the session has been given of its space's memory, from space-memory.js's session view (the CLI's
 * --session file, `files: { rel: etag }`, updated as change notices go out): `[{ path, etag }]`, or null for
 * none. Reported in turn-start (memoryLoaded), so the backend judges the session on what it actually loaded.
 */
function memoryLoadedOf(view) {
  const files = view && typeof view === 'object' && view.files && typeof view.files === 'object' ? view.files : null;
  if (!files || view.off) return null;
  return Object.entries(files)
    .filter(([rel, etag]) => typeof rel === 'string' && rel && !NOT_MEMORY.some(p => rel.startsWith(p)) && typeof etag === 'string')
    .map(([rel, etag]) => ({ path: `.termag/${rel}`, etag: bareEtag(etag) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The send's `memoryChecked`: the `(path, etag)` list the backend judged, or null when it sent none. */
function memoryCheckedOf(raw) {
  if (!Array.isArray(raw)) return null;
  return raw.filter(v => v && typeof v.path === 'string' && typeof v.etag === 'string').slice(0, 5000).map(v => ({ path: v.path, etag: bareEtag(v.etag) }));
}

/**
 * What the session loaded that the backend never judged (the first-turn race: a write by someone else between
 * the backend's check and this box's fetch). With no checked list at all, everything loaded is unchecked.
 */
function uncheckedMemory(loaded, checked) {
  if (!loaded || !loaded.length) return [];
  if (!checked) return loaded;
  const ok = new Set(checked.map(v => `${v.path}\0${v.etag}`));
  return loaded.filter(v => !ok.has(`${v.path}\0${v.etag}`));
}

/** Why this space turn may not run in the mode it asks for (`mode-refused: …`), or null. Pure. */
function spaceTurnRefusal(requestedMode, turn) {
  if (!turn) return null;
  if (requestedMode !== TRUSTED_MODE && requestedMode !== AUTO_MODE) return null;
  if (requestedMode === TRUSTED_MODE) return 'mode-refused: a space turn never runs bypassPermissions';
  if (turn.profile !== OWNER) return 'mode-refused: a guest turn runs read-only (dontAsk)';
  if (!turn.promptAuthorUserId || turn.promptAuthorUserId !== turn.ownerUserId) {
    return "mode-refused: only the box owner's own prompt may run with tools";
  }
  if (turn.mixed && !turn.elevated) {
    return 'mode-refused: the context holds content someone else wrote, and the owner did not allow tools for this turn';
  }
  return null;
}

/** The turn's environment without termag's tokens or a GitHub token: a guest turn has no use for either. */
function guestEnv(env) {
  const next = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (/^TERMAG_/.test(k) || k === 'GH_TOKEN' || k === 'GITHUB_TOKEN') continue;
    next[k] = v;
  }
  return next;
}

/** `<home>/<top>/spaces/<space>` when every component from `<home>/<top>` down is a real directory, else null. */
function realSpaceDir(home, top, space, fsImpl) {
  if (typeof space !== 'string' || !SPACE_RE.test(space)) return null;
  let at = path.join(home, top);
  for (const part of ['', 'spaces', space]) {
    at = part ? path.join(at, part) : at;
    let st;
    try { st = fsImpl.lstatSync(at); } catch { return null; }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return at;
}

/** `~/termag/spaces/<space>`, the space's synced files, when it is real directories all the way down, else null. */
function guestMirrorRoot(home, space, fsImpl = fs) {
  return realSpaceDir(home, 'termag', space, fsImpl);
}

/**
 * `~/.termag/spaces/<space>`, the space's memory cache (cli spaceMemory.ts spaceDir), whose index.md and files/
 * the session's index and its change notices name, when it is real directories all the way down, else null.
 * Only this space's: the rest of ~/.termag (tokens, other spaces, sessions) stays denied (review 4590635936).
 */
function guestMemoryRoot(home, space, fsImpl = fs) {
  return realSpaceDir(home, '.termag', space, fsImpl);
}

/** System trees a guest never reads (the process environments under /proc, other runs' temp files). */
const SYSTEM_DENY = ['/proc', '/sys', '/tmp', '/var', '/run', '/etc', '/root', '/srv', '/opt', '/mnt', '/media', '/dev'];

const within = (p, root) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);

/** A Claude Code permission rule for a path and everything under it (an absolute path takes `//`). */
const readRule = p => `Read(/${p}/**)`;
const readFileRule = p => `Read(/${p})`;

/** Home entries whose contents are secrets. */
const SECRET_TREES = ['.aws', '.ssh', '.gnupg', '.config', '.claude', '.docker', '.kube'];
/**
 * Home entries a guest's root must never be, hold or sit inside: the secrets, and ~/.termag, whose chats/ holds every
 * chat's transcript and spaces/ every space's memory, beside the box token (reviews 4623184975, 4623417839). A guest
 * turn is a space turn, never an ask, so nothing runs one from ~/.termag/subagent either.
 */
const HELD_ENTRIES = [...SECRET_TREES, '.termag', '.netrc', '.claude.json'];

/** `p` with its symlinks resolved, or as resolved when it doesn't exist (yet). */
const realOr = (p, fsImpl) => { try { return fsImpl.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * Why a guest may not have `projectDir` as a root (`path-refused: …`), or null. The box takes the turn's cwd from
 * the backend as it is, and a root outranks the home's denies below it: a project at or above the home, or one
 * at, holding or inside ~/.aws, ~/.ssh, ~/.termag and the like (~/.termag/chats, ~/.termag/spaces/<x>), would let a
 * guest read them (reviews 4622790594, 4623184975). Both
 * the path as given and its canonical target are checked, so a symlink can't carry the root there either.
 */
function guestRootRefusal(home, projectDir, fsImpl = fs) {
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return 'path-refused: a guest turn needs an absolute project directory';
  const homes = [...new Set([path.resolve(home), realOr(home, fsImpl)])];
  const dirs = [...new Set([path.resolve(projectDir), realOr(projectDir, fsImpl)])];
  for (const h of homes) {
    for (const d of dirs) {
      if (within(h, d)) return `path-refused: the project directory ${d} is the home or holds it, and a guest never reads the whole home`;
      const held = HELD_ENTRIES.find(e => within(path.join(h, e), d) && !within(d, path.join(h, e)));
      if (held) return `path-refused: the project directory ${d} holds ~/${held}, which a guest never reads`;
      const inside = HELD_ENTRIES.find(e => within(d, path.join(h, e)));
      if (inside) return `path-refused: the project directory ${d} is inside ~/${inside}, which a guest never reads`;
    }
  }
  return null;
}

/** How many entries guestLinkRefusal looks at under the roots before it refuses the turn rather than guess. */
const MAX_LINK_WALK = 200_000;

/**
 * Why a guest may not read under these roots (`path-refused: …`), or null: a symlink anywhere under them whose
 * target, every link on the way resolved (realpath; a dangling one by its text), is outside every root's canonical
 * path. Claude Code's Read rules are matched on the path asked for, and Read follows the link, so a link committed in
 * the checkout or unpacked with a dependency would carry a guest from `Read(/<root>/**)` to ~/.aws or ~/.ssh
 * (security review 4623140890). The guest has no tool that makes a link, so a walk at launch covers the turn; what
 * another process links meanwhile it does not. A tree over MAX_LINK_WALK entries is refused unread.
 */
function guestLinkRefusal(roots, fsImpl = fs, max = MAX_LINK_WALK) {
  const real = [...new Set(roots.filter(r => typeof r === 'string' && path.isAbsolute(r)).map(r => realOr(r, fsImpl)))];
  let seen = 0;
  const stack = [...real];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > max) return `path-refused: more than ${max} files under the guest's roots to check for links`;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let target;
        try { target = fsImpl.realpathSync(p); } catch {
          try { target = path.resolve(path.dirname(p), fsImpl.readlinkSync(p)); } catch { target = null; }
        }
        if (!target || !real.some(r => within(target, r))) {
          return `path-refused: ${p} links to ${target || 'somewhere unreadable'}, outside what a guest may read`;
        }
      } else if (e.isDirectory()) stack.push(p);
    }
  }
  return null;
}

/**
 * The guest's permission settings: allow reads under the roots; deny every other entry of the home, level by
 * level down the path to each root, and the system trees. A root inside a denied system tree is left out (deny
 * outranks allow, and the turn would read nothing there anyway). The project is a root at its path and at its
 * canonical target (a symlinked project, gotcha project-dir-symlinks), so reads by either path pass and the
 * target's siblings stay denied (review 4622781946); a project guestRootRefusal refuses is no root at all.
 */
function guestPermissions(home, { projectDir, mirrorRoot = null, memoryRoot = null }, fsImpl = fs) {
  const homeDir = path.resolve(home);
  // A system tree that holds the home itself (a home under /var) is denied entry by entry below instead.
  const systemDeny = SYSTEM_DENY.filter(d => !within(homeDir, d));
  const projectRoots = guestRootRefusal(home, projectDir, fsImpl) ? [] : [path.resolve(projectDir), realOr(projectDir, fsImpl)];
  const roots = [...new Set([...projectRoots, mirrorRoot, memoryRoot]
    .filter(r => typeof r === 'string' && path.isAbsolute(r))
    .map(r => path.resolve(r))
    .filter(r => !systemDeny.some(d => within(r, d))))];
  const deny = new Set();
  for (const d of systemDeny) deny.add(readRule(d));
  // Down from the home to each root: at each level, every sibling of the path is denied.
  const keep = new Set([homeDir]);
  for (const r of roots) {
    if (!within(r, homeDir)) continue;
    let at = r;
    while (at !== homeDir) { keep.add(at); at = path.dirname(at); }
  }
  for (const dir of keep) {
    if (roots.includes(dir)) continue;
    let entries = [];
    try { entries = fsImpl.readdirSync(dir); } catch { /* nothing to list */ }
    for (const name of entries) {
      const p = path.join(dir, name);
      if (keep.has(p)) continue;
      deny.add(readRule(p));
      deny.add(readFileRule(p));
    }
  }
  return {
    allow: roots.map(readRule),
    deny: [...deny].sort(),
    additionalDirectories: roots.filter(r => r !== projectRoots[0]),
    defaultMode: 'dontAsk',
  };
}

/**
 * Whether a guest's Read of `file` passes these permissions, as Claude Code decides it in dontAsk (deny first,
 * then allow, and anything not allowed is refused). For the tests and the box log, not the enforcement.
 */
function guestReadAllowed(file, permissions) {
  const p = path.resolve(file);
  const ruleRoot = rule => {
    const m = /^Read\(\/(.+?)(\/\*\*)?\)$/.exec(rule);
    return m ? { root: m[1], tree: !!m[2] } : null;
  };
  const matches = rule => {
    const r = ruleRoot(rule);
    return !!r && (r.tree ? within(p, r.root) : p === r.root);
  };
  if (permissions.deny.some(matches)) return false;
  return permissions.allow.some(matches);
}

/**
 * Claude Code's two switches for auto memory (its per-project MEMORY.md under the config dir's projects/), as Claude
 * Code 2.1.327 declares them: the settings key `autoMemoryEnabled` ("Enable auto-memory for this project. When
 * false, Claude will not read from or write to the auto-memory directory.") and the variable
 * `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, read with its truthy test ("1", "true", "yes", "on"). Either one turns it off.
 * chat-guest.test.js checks both against the installed `claude` binary when the box has one.
 */
const NO_AUTO_MEMORY = Object.freeze({ setting: 'autoMemoryEnabled', env: 'CLAUDE_CODE_DISABLE_AUTO_MEMORY' });

/**
 * A guest turn's scratch config dir: prepareChatConfigDir's gateway credential (apiKeyHelper and env, the env
 * stripped as guestEnv strips the process's), with the guest's permissions. One per space and project, so two
 * guests of different spaces never share a settings file. Returns { dir, mirrorRoot, permissions }.
 */
function prepareGuestConfigDir(home, { projectDir, space }, { prepareChatConfigDir, fsImpl = fs, stateDir = path.join(home, '.termag') }) {
  const refused = guestRootRefusal(home, projectDir, fsImpl);
  if (refused) throw new Error(refused);
  const tag = crypto.createHash('sha256').update(`${space || ''}\0${path.resolve(projectDir)}`).digest('hex').slice(0, 16);
  const dir = prepareChatConfigDir(home, fsImpl, { at: path.join(stateDir, 'chat-guest-config', tag) });
  const settingsFile = path.join(dir, 'settings.json');
  let gateway = {};
  try { gateway = JSON.parse(fsImpl.readFileSync(settingsFile, 'utf8')); } catch { /* an empty one still confines */ }
  const mirrorRoot = guestMirrorRoot(home, space, fsImpl);
  const memoryRoot = guestMemoryRoot(home, space, fsImpl);
  // Every path a guest can name under its roots resolves inside them, or the turn doesn't start (review 4623140890).
  const linked = guestLinkRefusal([projectDir, mirrorRoot, memoryRoot], fsImpl);
  if (linked) throw new Error(linked);
  const permissions = guestPermissions(home, { projectDir, mirrorRoot, memoryRoot }, fsImpl);
  // No auto memory: the projects link holds the owner's per-project memory, which a guest's session never loads (review 4622790571).
  const settings = { ...gateway, env: { ...guestEnv(gateway.env || {}), [NO_AUTO_MEMORY.env]: '1' }, [NO_AUTO_MEMORY.setting]: false, permissions };
  fsImpl.writeFileSync(`${settingsFile}.tmp`, JSON.stringify(settings), { mode: 0o600 });
  fsImpl.renameSync(`${settingsFile}.tmp`, settingsFile);
  return { dir, mirrorRoot, memoryRoot, permissions };
}

/**
 * Who a space turn's session is for: its prompt's author, or null (a turn with no author never resumes). The turn
 * wrapper writes it into the chat's state with the session id it names (chat-turn.js stateRecord), so the two
 * always describe the same session.
 */
function sessionAuthorOf(turn) {
  return turn && turn.promptAuthorUserId ? `user:${turn.promptAuthorUserId}` : null;
}

/**
 * Whether a turn may `--resume` the chat's session: any other chat's turn may; a space turn only a session its
 * own prompt author's turns made. Another author's turn, guest or owner, starts its own session, so it never has
 * the earlier author's transcript or tool output (review 4622790571). A session with no author recorded (one
 * from before this, or another chat's) is never a space turn's to resume.
 */
function mayResume(turn, state) {
  if (!turn) return true;
  const author = sessionAuthorOf(turn);
  return !!author && !!state && state.author === author;
}

/** How long a turn's pin holds a space's memory cache at most (the CLI's PIN_MAX_MS). */
const PIN_MAX_MS = 6 * 60 * 60 * 1000;
const PIN_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const pinsDirOf = (home, space) => path.join(home, '.termag', 'spaces', `.${space}.pins`);

/** How long the CLI's swap lock may be held before it is a killed sync's (the CLI's SWAP_LOCK_STALE_MS). */
const SWAP_LOCK_STALE_MS = 10_000;

/** Whether the process a lock's `<pid>:<token>` names is gone (this box's: the CLI and the agent share it). */
function holderGone(content) {
  const pid = Number.parseInt(String(content).split(':')[0], 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}

/**
 * `~/.termag/spaces/.<space>.swap`, the lock the CLI's sync holds from its last pin check to its swap: taken with an
 * exclusive create of `<pid>:<token>`, as the CLI takes it, waiting up to a second. A stale one (its process gone, or
 * held past SWAP_LOCK_STALE_MS) is broken by renaming it aside and checking that what moved is the very lock judged
 * stale: one another contender took meanwhile is linked back, never removed (review 4623256505). The release removes
 * the lock only while it still holds this token, and a copy of it a breaker has aside (releaseSwapLock). Returns the
 * release, or null.
 */
/**
 * Release a swap lock that holds `token`. A breaker may have it renamed aside (`<file>.break-*`) at this moment, to
 * link it back: the copy aside goes too, so that link finds nothing, and the lock is read again after, for a link
 * that landed first. Never a lock left under a live pid until it goes stale (review 4623393472).
 */
function releaseSwapLock(file, token, fsImpl) {
  const read = f => { try { return fsImpl.readFileSync(f, 'utf8'); } catch { return null; } };
  const drop = f => { if (read(f) === token) { try { fsImpl.rmSync(f, { force: true }); } catch { /* gone */ } } };
  drop(file);
  const prefix = `${path.basename(file)}.break-`;
  let names = [];
  try { names = fsImpl.readdirSync(path.dirname(file)); } catch { /* gone */ }
  for (const n of names) if (String(n).startsWith(prefix)) drop(path.join(path.dirname(file), String(n)));
  drop(file);
}

function takeSwapLock(home, space, fsImpl) {
  const file = path.join(home, '.termag', 'spaces', `.${space}.swap`);
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const read = f => { try { return fsImpl.readFileSync(f, 'utf8'); } catch { return null; } };
  for (let i = 0; i < 50; i++) {
    try {
      fsImpl.writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
      return () => releaseSwapLock(file, token, fsImpl);
    } catch { /* held */ }
    const held = read(file);
    let age = 0;
    try { age = Date.now() - fsImpl.lstatSync(file).mtimeMs; } catch { continue; }
    if (held !== null && (holderGone(held) || age > SWAP_LOCK_STALE_MS)) {
      const aside = `${file}.break-${crypto.randomBytes(4).toString('hex')}`;
      try { fsImpl.renameSync(file, aside); } catch { continue; }
      if (read(aside) !== held) { try { fsImpl.linkSync(aside, file); } catch { /* a third took it: theirs stands */ } }
      try { fsImpl.rmSync(aside, { force: true }); } catch { /* gone */ }
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return null;
}

/**
 * Freeze this space's memory cache for an open turn (review 4622790585): the CLI's sync leaves a cache that has a
 * live pin (`~/.termag/spaces/.<space>.pins/<name>`) as it is, so another chat's turn-start refresh can't swap in
 * memory nobody judged while this turn reads it. The pin goes down under the CLI's swap lock, and holds only when
 * the cache is still `generation` there (review 4623082837): a sync checks the pins under the same lock right
 * before it swaps, so either it sees this pin or this sees its swap. Returns the pin's path, or null (the cache
 * moved, the lock stayed held, the cache dir isn't real directories, a symlinked pins dir): the turn then can't be open.
 */
function pinMemory(home, space, name, generation, fsImpl = fs) {
  if (!guestMemoryRoot(home, space, fsImpl) || !PIN_NAME_RE.test(name) || typeof generation !== 'string') return null;
  const dir = pinsDirOf(home, space);
  const release = takeSwapLock(home, space, fsImpl);
  if (!release) return null;
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fsImpl.lstatSync(dir).isSymbolicLink()) return null;
    const file = path.join(dir, name);
    fsImpl.writeFileSync(file, JSON.stringify({ at: new Date().toISOString() }), { mode: 0o600 });
    if (cacheGenerationOf(home, space, fsImpl) === generation) return file;
    fsImpl.rmSync(file, { force: true });
    return null;
  } catch { return null; } finally { release(); }
}

/** Drop a pin pinMemory wrote; anything else is left alone. */
function unpinMemory(home, file, fsImpl = fs) {
  if (typeof file !== 'string') return;
  const dir = path.dirname(file);
  if (path.dirname(dir) !== path.join(home, '.termag', 'spaces') || !/^\.[a-z0-9-]+\.pins$/.test(path.basename(dir))) return;
  try { fsImpl.rmSync(file, { force: true }); } catch { /* gone */ }
}

/** The generation of the space's memory cache as it is now (its state.json), or null. */
function cacheGenerationOf(home, space, fsImpl = fs) {
  const root = guestMemoryRoot(home, space, fsImpl);
  if (!root) return null;
  try { const g = JSON.parse(fsImpl.readFileSync(path.join(root, 'state.json'), 'utf8')).generation; return typeof g === 'string' ? g : null; } catch { return null; }
}

/** The notice a guest turn's message leads with, so the model says what it can't do rather than retrying. */
function guestNotice(mirrorRoot, checkout = null, memoryRoot = null) {
  return [
    'termag runs this turn as a guest: only Read, Grep and Glob exist (no shell, no edits, no MCP servers),',
    `and they reach only the orchestrator's directory${mirrorRoot ? ` and the space's synced files at ${mirrorRoot}` : ''}${memoryRoot ? `${mirrorRoot ? ',' : ' and'} the space's memory at ${memoryRoot}` : ''}.`,
    'Any write or ask is a proposal a person confirms.',
    // A checkout refusal as well (an open turn demoted over unjudged memory): the read-only notice's reason and fix,
    // which the guest notice replaces, so the model can still say what the checkout needs (review 4499133963).
    ...(checkout && checkout.readOnly ? [
      `The checkout check also refused this turn's open mode, because ${checkout.readOnly}.`,
      checkout.fix
        ? `If the person asked for more than reading, tell them that, and the checkout's fix: ${checkout.fix}.`
        : 'If the person asked for more than reading, tell them that, and why.',
    ] : []),
  ].join(' ');
}

module.exports = {
  CAPABILITIES, GUEST, OWNER, spaceTurnOf, spaceTurnRefusal, memoryLoadedOf, memoryCheckedOf, uncheckedMemory, guestEnv, guestMirrorRoot, guestMemoryRoot, guestPermissions, guestReadAllowed,
  prepareGuestConfigDir, guestNotice, guestRootRefusal, guestLinkRefusal, NO_AUTO_MEMORY, sessionAuthorOf, mayResume, pinMemory, unpinMemory, cacheGenerationOf, PIN_MAX_MS, takeSwapLock,
};
