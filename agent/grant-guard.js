'use strict';
// An attach grant's box-side check ("The
// box side: grantee mode"). A grantee is someone other than the box's owner,
// forwarding the owner's webapp dev stack to their own laptop. The
// orchestrator has already refused any port outside the grant's pinned set;
// this is the second layer, on the box, before the port guard's own check.
//
// A grantee's dial to port P of grant { id, dir, ports: [{ name, port }] }
// (name 'app', the front door, or 'rspack', the asset server, as the
// orchestrator pinned them) is allowed only when all of these hold, in this
// order (the first that fails is the reason):
//
//   not-granted        P is one of the entries' ports
//   not-in-home        dir is inside this user's home: it is wire input, and
//                      the recipe reads files and resolves paths under it
//   never-grantable    P isn't 3000, 3001, 8765 or a data store's port
//   agent-port         P isn't one of the agent's own: the t3 server's, a Codex
//                      bridge's (its app server listens there), a guest
//                      pane proxy's (47100-47131)
//   pinned-port-moved  the slot's port keys in dir/dev-stack/.env.override
//                      still give each entry's number under its own name:
//                      an `app` entry is the front door, an `rspack` one the
//                      asset server, on instance 1. So an edit can't point a
//                      pinned name at another server, the other name's
//                      included (keys swapped, with only `app` pinned, would
//                      otherwise hand the grantee rspack's source maps)
//   recipe-<reason>    the webapp-dev-stack recipe resolves for dir, with a
//                      live listener required and dir/.worktrees excluded (a
//                      listener under it is another workstream's checkout)
//   not-in-stack       P is one of its origins on 127.0.0.1, with a live
//                      listener this checkout's (an origin nothing listens on
//                      is refused here, where a pane would keep it)
//   agent-listener     what listens on 127.0.0.1:P isn't this agent process
//   not-ipv4-loopback  no socket is bound to ::1 itself on P: the guard
//                      checked who takes ::1, and a grantee is dialed only at
//                      127.0.0.1, so a `[::1]`-only listener is never reached.
//                      The guard answers dialHost ::1 for a lone `::` too,
//                      which is how Node (and webapp's rspack, `*:3002`)
//                      listens by default: dual-stack, it takes 127.0.0.1, and
//                      with no ::1-bound socket beside it the guard's ::1
//                      takers are exactly the `::` sockets 127.0.0.1 reaches.
//                      A v6-only `::` just refuses the connect (port_closed).
//   guard              the guard refused (its reason in the log)
//   listener-changed   the port's LISTEN sockets are the same after the look
//                      as before it: otherwise the recipe and the guard may
//                      each have judged another listener (a socket bound in
//                      between), so nothing vouches for the one a dial would
//                      reach. Never cached; the next dial looks again
//
// Every refusal is `port_refused`. What goes back on the wire names only the
// slug; the log line has the detail. The .env.override file is read through
// browser-guest.js's readDevStackOverride, which keeps three numeric keys and
// nothing else (the file holds a live API key).
//
// Verdicts are cached per (grant id, port) for the guard's own TTL, except the
// ones a starting server would change (nothing listens yet), as the guard
// never caches port_closed. An allowed verdict holds only for the listener it
// approved: it is cached with the port's LISTEN sockets (address, uid and
// inode, from the kernel's table, a cheap read), and a hit whose sockets
// differ now is checked again in full; a full check whose sockets after it
// differ from those before it is refused (listener-changed). Two snapshots,
// so a socket bound and closed between them isn't seen, nor there to reach. So a process that takes the port
// after the approval (the stack stopped, something else bound it) is never
// reached on the old verdict. An approval with no LISTEN socket to pin (a
// Docker publish by DNAT alone) is not cached. A full check also clears the
// port guard's own cache for the port first, so the guard looks again too.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const portGuard = require('./port-guard');
const browserGuest = require('./browser-guest');
const localListeners = require('./local-listeners');

const GRANT_CAPABILITY = 'port-forward-grant-v1';
const GRANT_ID_RE = /^[a-z][a-z0-9]{19,39}$/;
const GRANT_ID_MAX = 40;
const MAX_GRANT_PORTS = 2;
const GRANT_KEYS = ['dir', 'id', 'ports'];
const ENTRY_KEYS = ['name', 'port'];
/** A pinned entry's name, and which of keyedPorts' [front, asset] it must be. */
const SLOT_INDEX = { app: 0, rspack: 1 };
// ::1 as /proc/net/tcp6 shows it (local-listeners.js and port-guard.js read it the same way).
const LOOPBACK6_HEX = '00000000000000000000000001000000';

/**
 * Ports a grant never reaches, whatever the pinned set says: webapp's
 * backend and private API, the flag dev-server (it holds the owner's
 * keys), and every data store of the stack (Floci's API is root on the box;
 * Postgres and Redis can run code in the stack's containers).
 */
const NEVER_GRANTABLE = [
  [3000, 3001],
  [8765, 8765],
  [26257, 26257], [8082, 8082],
  [5432, 5499],
  [6379, 6399],
  [7001, 7006],
  [4566, 4567], [9000, 9000], [8000, 8000], [9324, 9324], [14566, 14566],
];

const inRanges = (port, ranges) => ranges.some(([lo, hi]) => port >= lo && port <= hi);

/** An absolute path already in normal form (browser-guest.js's rule for a checkout). */
function isPlainAbsolutePath(p) {
  return typeof p === 'string' && p.length > 1 && p.length <= 4096 && !p.includes('\0') && path.isAbsolute(p) && path.normalize(p) === p;
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const hasExactly = (v, keys) => {
  const own = Object.keys(v).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};

/** A pinned entry `{ name: 'app' | 'rspack', port }`, exactly those keys, or null. */
function entryOf(raw) {
  if (!isPlainObject(raw) || !hasExactly(raw, ENTRY_KEYS)) return null;
  const { name, port } = raw;
  if (typeof name !== 'string' || !Object.hasOwn(SLOT_INDEX, name)) return null;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { name, port };
}

/**
 * A wire grant as `{ id, dir, ports: [{ name, port }] }`, or null for any
 * other shape: exactly those keys, id a cuid-like string, dir a plain
 * absolute path, ports 1 to 2 entries (entryOf) with distinct names and
 * distinct ports.
 */
function grantOf(raw) {
  if (!isPlainObject(raw) || !hasExactly(raw, GRANT_KEYS)) return null;
  const { id, dir, ports } = raw;
  if (typeof id !== 'string' || id.length > GRANT_ID_MAX || !GRANT_ID_RE.test(id)) return null;
  if (!isPlainAbsolutePath(dir)) return null;
  if (!Array.isArray(ports) || ports.length < 1 || ports.length > MAX_GRANT_PORTS) return null;
  const entries = ports.map(entryOf);
  if (entries.some((e) => e === null)) return null;
  if (new Set(entries.map((e) => e.name)).size !== entries.length) return null;
  if (new Set(entries.map((e) => e.port)).size !== entries.length) return null;
  return { id, dir, ports: entries };
}

/** The t3 server's port, from `<home>/.termag/t3.json` (t3-bridge.js), or null. */
function t3PortFrom(home, readFileSync = fs.readFileSync) {
  try {
    const s = JSON.parse(readFileSync(path.join(home, '.termag', 't3.json'), 'utf8'));
    return Number.isInteger(s && s.port) && s.port > 0 && s.port < 65536 ? s.port : null;
  } catch { return null; }
}

/**
 * The two ports the slot's keys name now: its front door and its asset
 * server, as webappSlotOrigins reads the file. Null when the file names no
 * slot on 127.0.0.1 (none, a bad instance, or another one).
 */
function keyedPorts(override) {
  const slot = browserGuest.webappSlotOrigins(override);
  if (!slot || slot.ip !== '127.0.0.1') return null;
  return [slot.frontPort, Number(slot.origins[1].split(':').pop())];
}

const refusal = (why, detail, { transient = false } = {}) => ({
  ok: false, code: 'port_refused', why, detail,
  reason: `port is not part of the granted stack right now (${why})`,
  transient,
});

/**
 * deps (all optional, for tests):
 *   checkPort, clearPortCache   port-guard.js's
 *   insideHome        dir -> whether it is inside this user's home (realpath)
 *   resolveRecipe     browser-guest.js's, called with recipeDeps
 *   recipeDeps        extra deps for resolveRecipe (its fakes in tests)
 *   readOverride      dir -> the slot keys (readDevStackOverride)
 *   listenersOn       local-listeners.js's, for the agent's own sockets
 *   listenRows        local-listeners.js's: a socket bound to ::1, and the
 *                     sockets an allowed verdict is cached with
 *   agentPorts        () -> ports the agent's children listen on (Codex bridges)
 *   t3Port            () -> the t3 server's port, or null
 *   ownPid            this process's pid
 *   now, cache
 */
function createGrantGuard(deps = {}) {
  const {
    checkPort = portGuard.checkPort,
    clearPortCache = portGuard.clearPortCache,
    insideHome = (dir) => localListeners.insideDir(dir, os.homedir()),
    resolveRecipe = browserGuest.resolveRecipe,
    recipeDeps = {},
    readOverride = (dir) => browserGuest.readDevStackOverride(dir),
    listenersOn = localListeners.listenersOn,
    listenRows = localListeners.listenRows,
    agentPorts = () => [],
    t3Port = () => t3PortFrom(os.homedir()),
    ownPid = process.pid,
    now = Date.now,
    cache = new Map(),
  } = deps;

  async function verdict(grant, port) {
    if (!grant.ports.some((e) => e.port === port)) return refusal('not-granted', `port ${port} is not in the grant's ports`);
    if (!insideHome(grant.dir)) return refusal('not-in-home', 'the grant\'s dir is not inside this user\'s home');
    if (inRanges(port, NEVER_GRANTABLE)) return refusal('never-grantable', `port ${port} is never granted`);
    if (inRanges(port, [[browserGuest.PROXY_PORT_FIRST, browserGuest.PROXY_PORT_LAST]])) return refusal('agent-port', `port ${port} is a guest pane proxy's`);
    if (port === t3Port()) return refusal('agent-port', `port ${port} is the t3 server's`);
    if ((agentPorts() || []).includes(port)) return refusal('agent-port', `port ${port} is a Codex bridge's`);

    const keyed = keyedPorts(readOverride(grant.dir) || {});
    const moved = keyed ? grant.ports.find((e) => keyed[SLOT_INDEX[e.name]] !== e.port) : grant.ports[0];
    if (moved) {
      return refusal('pinned-port-moved', `the slot's port keys no longer give ${moved.name}=${moved.port}${keyed ? ` (its key says ${keyed[SLOT_INDEX[moved.name]]})` : ''}`);
    }

    // Grantee mode: a live listener only, and never one under dir/.worktrees (another workstream's checkout).
    const recipe = await resolveRecipe({ kind: 'webapp-dev-stack' }, grant.dir, { ...recipeDeps, requireListener: true, excludeWorktrees: true });
    if (!recipe.ok) return refusal(`recipe-${recipe.reason}`, `the checkout's stack: ${recipe.reason}`, { transient: recipe.reason === 'stack-not-running' });
    const origin = `127.0.0.1:${port}`;
    if (!recipe.origins.includes(origin)) {
      const dropped = (recipe.dropped || []).find((d) => d.origin === origin);
      const why = dropped ? dropped.why : 'not one of its origins on 127.0.0.1';
      return refusal('not-in-stack', `${origin}: ${why}`, { transient: !!dropped && dropped.why === 'nothing listens on it' });
    }

    const holders = listenersOn('127.0.0.1', port);
    if (holders.some((l) => l.pid === ownPid)) return refusal('agent-listener', `the agent itself listens on ${origin}`);

    // The guard's own verdict may be up to its TTL old, from another listener.
    clearPortCache(port);
    const v = await checkPort(port);
    if (!v.ok) return refusal('guard', `${v.code}: ${v.reason}`, { transient: v.code === 'port_closed' });
    if (v.dialHost !== '127.0.0.1' && listenRows(port).some((r) => r.hex === LOOPBACK6_HEX)) {
      return refusal('not-ipv4-loopback', `a socket bound to [::1]:${port} takes the guard's look`);
    }
    return { ok: true, dialHost: '127.0.0.1' };
  }

  const keyOf = (grant, port) => `${grant.id}\0${port}`;

  /** The port's LISTEN sockets, as one string: what an allowed verdict is pinned to ('' for none). */
  function socketsOn(port) {
    try {
      return listenRows(port).map((r) => `${r.hex}/${r.uid}/${r.inode}`).sort().join(',');
    } catch { return null; }
  }

  /** The verdict for a grantee's dial: `{ ok: true, dialHost }`, or `{ ok: false, code, reason, why, detail }`. */
  function check(grant, port) {
    const key = keyOf(grant, port);
    const shape = JSON.stringify([grant.dir, grant.ports]);
    const at = now();
    // Drop the verdicts past their TTL, so a grant never seen again doesn't stay in memory (Devin, #1625).
    for (const [k, e] of cache) if (at - e.at >= portGuard.PORT_CHECK_TTL_MS || at < e.at) cache.delete(k);
    const hit = cache.get(key);
    const sockets = socketsOn(port);
    // A hit stands only for the sockets it was made with; a refusal can't widen anything, so it stands as it is.
    if (hit && hit.shape === shape && at - hit.at < portGuard.PORT_CHECK_TTL_MS && at >= hit.at && (!hit.ok || hit.sockets === sockets)) return hit.answer;
    const entry = { at, shape, sockets, ok: true };
    entry.answer = verdict(grant, port)
      .catch((err) => refusal('guard', `the grant check failed: ${err && err.message}`, { transient: true }))
      .then((v) => {
        // The port's sockets changed during the look: the recipe and the guard may each have judged another
        // listener, so the approval vouches for neither. Refused, and the next dial looks again (Bugbot, #1625).
        if (v.ok && socketsOn(port) !== sockets) v = refusal('listener-changed', `the LISTEN sockets on port ${port} changed during the check`, { transient: true });
        entry.ok = v.ok;
        // An approval is kept only when it can be pinned: some socket to hold it to.
        if ((v.transient || (v.ok && !sockets)) && cache.get(key) === entry) cache.delete(key);
        return v;
      });
    cache.set(key, entry);
    return entry.answer;
  }

  /** Forget one (grant, port)'s verdict: a connect after an allowed one failed. */
  function clear(grant, port) {
    cache.delete(keyOf(grant, port));
  }

  return { check, clear };
}

module.exports = { GRANT_CAPABILITY, NEVER_GRANTABLE, MAX_GRANT_PORTS, grantOf, t3PortFrom, keyedPorts, createGrantGuard };
