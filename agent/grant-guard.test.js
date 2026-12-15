'use strict';
// The attach grant's box-side check, one case per row of the tech spec's
// isolation table ("Guest isolation: what the grantee reaches"). Listeners,
// Docker and the port guard are fakes; the recipe is browser-guest.js's own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { grantOf, createGrantGuard, t3PortFrom, keyedPorts, NEVER_GRANTABLE, GRANT_CAPABILITY } = require('./grant-guard');
const { readDevStackOverride, PROXY_PORT_FIRST, PROXY_PORT_LAST } = require('./browser-guest');
const { PORT_CHECK_TTL_MS } = require('./port-guard');

const ID = 'clx0abcdefghijklmnopqrstu';
const SECRET = 'not-a-real-key';
const OVERRIDE = `DEV_VARNISH_PORT=8090\nDEV_WEBAPP_DEVSERVER_PORT=3002\nLD_ACCESS_TOKEN=${SECRET}\n`;
const LOOPBACK6_HEX = '00000000000000000000000001000000';
const APP = { name: 'app', port: 8090 };
const RSPACK = { name: 'rspack', port: 3002 };
const grant = (over = {}) => ({ id: ID, dir: '/w', ports: [APP, RSPACK], ...over });

/**
 * A box running /w's stack on instance 1: varnish publishes 127.0.0.1:8090
 * from /w/dev-stack, rspack (pid 500, in /w/static) takes 3002. `over`
 * replaces any part; `calls` counts the recipe's front-door looks. `rows`,
 * the kernel's LISTEN sockets: one per port by default (inode `i<port>`), or
 * an array for every port.
 */
function box(over = {}) {
  const calls = { recipe: 0, checkPort: 0, clearPortCache: 0 };
  const state = {
    override: OVERRIDE,
    frontDir: '/w/dev-stack',
    frontIp: '127.0.0.1',
    listeners: { 3002: [{ pid: 500, cwd: '/w/static' }] },
    verdict: { ok: true, dialHost: '127.0.0.1' },
    rows: null,
    agentPorts: [],
    t3Port: null,
    ownPid: 1,
    ...over,
  };
  const none = { workingDir: '', boundIp: null };
  const recipeDeps = {
    readFileSync: () => state.override, skipDirCheck: true,
    dockerServiceBindings: async () => { calls.recipe++; return state.frontDir ? [{ ip: state.frontIp, port: 8090, workingDir: state.frontDir }] : []; },
    dockerPublisher: async (ip, port) => (port === 8090 && state.frontDir && ip === state.frontIp ? { workingDir: state.frontDir, boundIp: ip } : none),
    sameDir: (a, b) => a === b,
    insideDir: (c, d) => c === d || c.startsWith(`${d}/`),
    listenersOn: (_ip, port, _io, opts) => (opts && opts.exactOnly ? [] : state.listeners[port] || []),
  };
  let at = 1_000_000;
  const guard = createGrantGuard({
    recipeDeps,
    readOverride: (dir) => readDevStackOverride(dir, () => state.override),
    listenersOn: (_ip, port) => state.listeners[port] || [],
    listenRows: (port) => state.rows || [{ hex: '0100007F', addr: '127.0.0.1', uid: 1000, inode: `i${port}` }],
    checkPort: async () => { calls.checkPort++; if (state.duringCheck) state.duringCheck(state); return state.verdict; },
    clearPortCache: () => { calls.clearPortCache++; },
    insideHome: (dir) => dir === '/w' || dir.startsWith('/w/') || dir === '/elsewhere',
    agentPorts: () => state.agentPorts,
    t3Port: () => state.t3Port,
    ownPid: state.ownPid,
    now: () => at,
    cache: state.cache,
  });
  return { guard, state, calls, tick: (ms) => { at += ms; } };
}

const why = async (b, g, port) => {
  const v = await b.guard.check(g, port);
  if (v.ok) return 'ok';
  assert.equal(v.code, 'port_refused', 'every grantee refusal is port_refused');
  assert.ok(!JSON.stringify(v).includes(SECRET), 'the override file\'s other keys never leave it');
  return v.why;
};

test('port-forward-grant-v1 is the capability', () => {
  assert.equal(GRANT_CAPABILITY, 'port-forward-grant-v1');
});

test('grantOf: exactly { id, dir, ports: [{ name, port }] }, a cuid-like id, a plain absolute dir, 1 or 2 named entries', () => {
  assert.deepEqual(grantOf(grant()), grant());
  assert.deepEqual(grantOf({ ports: [{ port: 3002, name: 'rspack' }], dir: '/home/u/proj', id: ID }), { id: ID, dir: '/home/u/proj', ports: [RSPACK] });
  assert.deepEqual(grantOf(grant({ ports: [APP] })), grant({ ports: [APP] }));
  for (const bad of [
    null, undefined, 'g', 7, [], [ID, '/w', [APP]],
    { id: ID, dir: '/w' },
    { id: ID, ports: [APP] },
    { dir: '/w', ports: [APP] },
    { ...grant(), extra: 1 },
    { ...grant(), ownerId: 'u1' },
    { ...grant(), id: '' }, { ...grant(), id: 'short' }, { ...grant(), id: 'CLX0ABCDEFGHIJKLMNOPQRSTU' }, { ...grant(), id: `${ID}/../x` },
    { ...grant(), id: 7 }, { ...grant(), id: '0lx0abcdefghijklmnopqrstu' }, { ...grant(), id: 'c'.repeat(41) },
    { ...grant(), dir: 'w' }, { ...grant(), dir: '/w/../etc' }, { ...grant(), dir: '/w//x' }, { ...grant(), dir: '/' }, { ...grant(), dir: '/w\0' }, { ...grant(), dir: ['/w'] },
    { ...grant(), ports: [] }, { ...grant(), ports: [APP, RSPACK, { name: 'app', port: 3012 }] }, { ...grant(), ports: 3002 }, { ...grant(), ports: null },
    // The old shape: bare numbers.
    { ...grant(), ports: [8090, 3002] }, { ...grant(), ports: [3002] },
    // An unknown name, a duplicate name, a duplicate port, an extra or missing key.
    { ...grant(), ports: [{ name: 'backend', port: 3000 }] }, { ...grant(), ports: [{ name: 'App', port: 8090 }] },
    { ...grant(), ports: [{ name: '__proto__', port: 8090 }] }, { ...grant(), ports: [{ name: 'toString', port: 8090 }] },
    { ...grant(), ports: [APP, { name: 'app', port: 3002 }] },
    { ...grant(), ports: [APP, { name: 'rspack', port: 8090 }] },
    { ...grant(), ports: [{ ...RSPACK, host: '127.0.0.2' }] }, { ...grant(), ports: [{ name: 'rspack' }] }, { ...grant(), ports: [{ port: 3002 }] },
    { ...grant(), ports: [null] }, { ...grant(), ports: [[RSPACK]] }, { ...grant(), ports: [Object.assign(Object.create({ x: 1 }), RSPACK)] },
    // Its port: an integer 1024..65535.
    ...[80, 1023, 65536, 3002.5, '3002', null].map((port) => ({ ...grant(), ports: [{ name: 'rspack', port }] })),
    Object.assign(Object.create({ inherited: 1 }), grant()),
  ]) assert.equal(grantOf(bad), null, JSON.stringify(bad));
});

test('isolation: the front door and rspack are allowed when pinned, live and this checkout\'s', async () => {
  const b = box();
  assert.deepEqual(await b.guard.check(grant(), 8090), { ok: true, dialHost: '127.0.0.1' });
  assert.deepEqual(await b.guard.check(grant(), 3002), { ok: true, dialHost: '127.0.0.1' });
  // Not pinned: the front door of a grant of rspack alone.
  assert.equal(await why(box(), grant({ ports: [RSPACK] }), 8090), 'not-granted');
  // Not live: nothing listens on 3002, which a pane would keep.
  assert.equal(await why(box({ listeners: {} }), grant(), 3002), 'not-in-stack');
  // The stack is down.
  assert.equal(await why(box({ frontDir: null }), grant(), 8090), 'recipe-stack-not-running');
  // Not this checkout's: rspack's port held by a process in another worktree.
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 501, cwd: '/w2' }] } }), grant(), 3002), 'not-in-stack');
  assert.equal(await why(box({ listeners: { 3002: [{ pid: null, cwd: null }] } }), grant(), 3002), 'not-in-stack');
  // A dir that isn't a webapp checkout.
  assert.equal(await why(box({ override: 'X=1\n' }), grant({ dir: '/elsewhere' }), 3002), 'pinned-port-moved');
});

test('isolation: a [::1]-only listener at a pinned port is refused', async () => {
  // As the kernel has it: listenersOn('127.0.0.1') never sees a ::1 row, the guard dials ::1.
  const v6only = { listeners: {}, verdict: { ok: true, dialHost: '::1' }, rows: [{ hex: LOOPBACK6_HEX, addr: 'other-v6', uid: 1000, inode: '9' }] };
  assert.equal(await why(box(v6only), grant(), 3002), 'not-in-stack');
  // Even beside a `::` socket of the checkout's that the recipe saw: the guard looked at ::1's.
  assert.equal(await why(box({ ...v6only, listeners: { 3002: [{ pid: 500, cwd: '/w/static' }] } }), grant(), 3002), 'not-ipv4-loopback');
  // A lone dual-stack `::` (Node's default, rspack's `*:3002`): reached at 127.0.0.1.
  const dual = box({ verdict: { ok: true, dialHost: '::1' }, rows: [{ hex: '0'.repeat(32), addr: '::', uid: 1000, inode: '9' }] });
  assert.deepEqual(await dual.guard.check(grant(), 3002), { ok: true, dialHost: '127.0.0.1' });
});

test('isolation: a Codex server inside the checkout at a pinned port is refused', async () => {
  // The bridge runs with the project's cwd, so the recipe alone would call it this checkout's.
  const codex = { listeners: { 3002: [{ pid: 600, cwd: '/w' }] }, agentPorts: [3002] };
  assert.equal(await why(box({ ...codex, agentPorts: [] }), grant(), 3002), 'ok', 'the recipe alone admits it');
  assert.equal(await why(box(codex), grant(), 3002), 'agent-port');
  // Any other listener the agent itself opened.
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 1, cwd: '/w' }] }, ownPid: 1 }), grant(), 3002), 'agent-listener');
});

test('isolation: an .env.override edit that moves a pinned key is pinned-port-moved', async () => {
  for (const override of [
    // rspack's key pointed at the backend: every dial of the grant, not only rspack's.
    'DEV_VARNISH_PORT=8090\nDEV_WEBAPP_DEVSERVER_PORT=3000\n',
    'DEV_VARNISH_PORT=8091\nDEV_WEBAPP_DEVSERVER_PORT=3002\n',
    // The keys gone: the front door is 80 again.
    '',
    // Another slot.
    'DEV_INSTANCE=2\nDEV_VARNISH_PORT=8090\nDEV_WEBAPP_DEVSERVER_PORT=3002\n',
  ]) {
    assert.equal(await why(box({ override }), grant(), 3002), 'pinned-port-moved', JSON.stringify(override));
    assert.equal(await why(box({ override }), grant(), 8090), 'pinned-port-moved', JSON.stringify(override));
  }
  // Only the three slot keys are read.
  assert.deepEqual(keyedPorts(readDevStackOverride('/w', () => OVERRIDE)), [8090, 3002]);
});

test('isolation: check 4 is name-aware: keys swapped with only app pinned are pinned-port-moved, not rspack on the pinned number', async () => {
  // The owner pinned only the front door, 8090. Something on the box swaps the keys:
  // 8090 is now the asset server, so the pinned number would reach rspack's source maps.
  const swapped = 'DEV_VARNISH_PORT=3002\nDEV_WEBAPP_DEVSERVER_PORT=8090\n';
  const b = box({ override: swapped, listeners: { 8090: [{ pid: 500, cwd: '/w/static' }] } });
  const v = await b.guard.check(grant({ ports: [APP] }), 8090);
  assert.equal(v.why, 'pinned-port-moved');
  assert.match(v.detail, /app=8090 \(its key says 3002\)/);
  // The same for rspack pinned alone, keys swapped.
  assert.equal(await why(box({ override: swapped }), grant({ ports: [RSPACK] }), 3002), 'pinned-port-moved');
  // Unswapped, each name alone passes.
  assert.equal(await why(box(), grant({ ports: [APP] }), 8090), 'ok');
  assert.equal(await why(box(), grant({ ports: [RSPACK] }), 3002), 'ok');
});

test('isolation: rspack pinned at the front door\'s number is refused', async () => {
  // A grant naming 8090 rspack: the slot's asset server is 3002, so the name doesn't hold.
  assert.equal(await why(box(), grant({ ports: [{ name: 'rspack', port: 8090 }] }), 8090), 'pinned-port-moved');
  assert.equal(await why(box(), grant({ ports: [{ name: 'app', port: 3002 }] }), 3002), 'pinned-port-moved');
  // Both entries, names swapped against the file.
  assert.equal(await why(box(), grant({ ports: [{ name: 'app', port: 3002 }, { name: 'rspack', port: 8090 }] }), 8090), 'pinned-port-moved');
});

test('isolation: 3000, 3001, 8765 and every data store port are never granted, pinned or not', async () => {
  const ports = [3000, 3001, 8765, 26257, 8082, 5432, 5450, 5499, 6379, 6399, 7001, 7006, 4566, 4567, 9000, 8000, 9324, 14566];
  for (const port of ports) {
    // Even with .env.override naming it, as an agent on the box could make it.
    const b = box({ override: `DEV_VARNISH_PORT=${port}\n`, listeners: { [port]: [{ pid: 500, cwd: '/w' }] } });
    assert.equal(await why(b, grant({ ports: [{ name: 'app', port }] }), port), 'never-grantable', String(port));
  }
  for (const [lo, hi] of NEVER_GRANTABLE) for (const p of [lo, hi]) assert.ok(ports.includes(p) || p === 3001, `${p} has a case`);
});

test('isolation: the t3 server\'s port and the guest pane proxies are the agent\'s own', async () => {
  assert.equal(await why(box({ t3Port: 3002 }), grant(), 3002), 'agent-port');
  for (const port of [PROXY_PORT_FIRST, 47115, PROXY_PORT_LAST]) {
    const b = box({ override: `DEV_VARNISH_PORT=${port}\n`, listeners: { [port]: [{ pid: 1, cwd: '/w' }] } });
    assert.equal(await why(b, grant({ ports: [{ name: 'app', port }] }), port), 'agent-port', String(port));
  }
  // t3's port, as t3-bridge.js keeps it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-t3-'));
  assert.equal(t3PortFrom(home), null);
  fs.mkdirSync(path.join(home, '.termag'));
  fs.writeFileSync(path.join(home, '.termag', 't3.json'), JSON.stringify({ port: 41234 }));
  assert.equal(t3PortFrom(home), 41234);
  fs.writeFileSync(path.join(home, '.termag', 't3.json'), '{"port":"x"}');
  assert.equal(t3PortFrom(home), null);
});

test('isolation: another checkout\'s stack, and a slot on 127.0.0.N, are refused', async () => {
  // Another worktree's stack holds the front door.
  assert.equal(await why(box({ frontDir: '/w2/dev-stack' }), grant(), 8090), 'recipe-other-workstream');
  assert.equal(await why(box({ frontDir: '/w2/dev-stack' }), grant(), 3002), 'recipe-other-workstream');
  // /w's stack running on 127.0.0.3 (DEV_INSTANCE=3 make dev): not instance 1's origins.
  assert.equal(await why(box({ frontIp: '127.0.0.3' }), grant(), 8090), 'not-in-stack');
  // A listener only on 127.0.0.N: the guard refuses it.
  const n = box({ verdict: { ok: false, code: 'port_refused', reason: 'port 3002 listens only on 127.0.0.3; only 127.0.0.1, ::1 and the wildcards are forwarded' } });
  const v = await n.guard.check(grant(), 3002);
  assert.equal(v.why, 'guard');
  assert.match(v.detail, /listens only on 127\.0\.0\.3/);
  // Anything another uid owns: the guard still runs, after every grant check passed.
  const other = box({ verdict: { ok: false, code: 'port_refused', reason: 'the listener on 127.0.0.1:3002 belongs to uid 1001, not this user' } });
  assert.equal(await why(other, grant(), 3002), 'guard');
});

test('the verdict is cached per (grant, port) for the guard\'s TTL; a port nothing listens on yet never is', async () => {
  const b = box();
  await b.guard.check(grant(), 3002);
  await b.guard.check(grant(), 3002);
  assert.equal(b.calls.recipe, 1);
  // Another port of the grant, or another grant, looks again.
  await b.guard.check(grant(), 8090);
  await b.guard.check(grant({ id: 'clx1abcdefghijklmnopqrstu' }), 3002);
  assert.equal(b.calls.recipe, 3);
  // The same id with another shape is never answered from the cache.
  assert.equal(await why(b, grant({ ports: [APP] }), 3002), 'not-granted');
  b.tick(PORT_CHECK_TTL_MS);
  await b.guard.check(grant(), 3002);
  assert.equal(b.calls.recipe, 4);
  // A refusal is cached too: an .env.override edit within the TTL waits it out, as the guard's own verdicts do.
  b.state.override = '';
  assert.equal(await why(b, grant(), 3002), 'ok');
  b.guard.clear(grant(), 3002);
  assert.equal(await why(b, grant(), 3002), 'pinned-port-moved');
  // Nothing listening yet: the next dial looks again.
  const idle = box({ listeners: {} });
  assert.equal(await why(idle, grant(), 3002), 'not-in-stack');
  idle.state.listeners = { 3002: [{ pid: 500, cwd: '/w/static' }] };
  assert.equal(await why(idle, grant(), 3002), 'ok');
});

test('a verdict past its TTL is dropped at the next check, so a grant never seen again doesn\'t stay in memory', async () => {
  const cache = new Map();
  const b = box({ cache });
  await b.guard.check(grant({ id: 'clx1abcdefghijklmnopqrstu' }), 3002);
  await b.guard.check(grant(), 3002);
  assert.equal(cache.size, 2);
  b.tick(PORT_CHECK_TTL_MS);
  await b.guard.check(grant(), 8090);
  // Only the check just made is left: both expired verdicts went, the other grant's included.
  assert.deepEqual([...cache.keys()], [`${ID}\u00008090`]);
});

test('a cached approval holds only for the listener it approved: another socket on the port within the TTL is checked again in full', async () => {
  const b = box();
  assert.equal(await why(b, grant(), 3002), 'ok');
  // The same socket: a cache hit, no look at the recipe or the guard.
  assert.equal(await why(b, grant(), 3002), 'ok');
  assert.equal(b.calls.recipe, 1);
  assert.equal(b.calls.checkPort, 1);
  // Within the TTL, rspack stops and a process of another worktree binds 3002: a new inode.
  b.tick(1000);
  b.state.rows = [{ hex: '00000000', addr: '0.0.0.0', uid: 1000, inode: 'i-intruder' }];
  b.state.listeners = { 3002: [{ pid: 777, cwd: '/w2' }] };
  assert.equal(await why(b, grant(), 3002), 'not-in-stack');
  assert.equal(b.calls.recipe, 2, 'checked in full');
  // The intruder gone and rspack back on its own socket: a full check again, then a hit.
  b.state.rows = [{ hex: '0100007F', addr: '127.0.0.1', uid: 1000, inode: 'i-rspack-2' }];
  b.state.listeners = { 3002: [{ pid: 501, cwd: '/w/static' }] };
  b.guard.clear(grant(), 3002);
  assert.equal(await why(b, grant(), 3002), 'ok');
  assert.equal(await why(b, grant(), 3002), 'ok');
  assert.equal(b.calls.recipe, 3);
  // Another uid's socket with the same inode number is another socket too.
  b.state.rows = [{ hex: '0100007F', addr: '127.0.0.1', uid: 1001, inode: 'i-rspack-2' }];
  b.state.verdict = { ok: false, code: 'port_refused', reason: 'the listener on 127.0.0.1:3002 belongs to uid 1001, not this user' };
  assert.equal(await why(b, grant(), 3002), 'guard');
  // Every full check asks the guard afresh: its own per-port cache could hold another listener's verdict.
  assert.equal(b.calls.clearPortCache, b.calls.checkPort);
});

test('a socket bound on the port during the check refuses it, not cached: the recipe and the guard may have judged other listeners', async () => {
  // rspack's socket at the recipe's look, a worktree's bound beside it by the guard's (Bugbot, #1625).
  const b = box({ duringCheck: (s) => { s.rows = [{ hex: '0100007F', addr: '127.0.0.1', uid: 1000, inode: 'i3002' }, { hex: '00000000', addr: '0.0.0.0', uid: 1000, inode: 'i-intruder' }]; } });
  assert.equal(await why(b, grant(), 3002), 'listener-changed');
  // And with no socket at the start (a front door by DNAT alone), one that appears mid-check refuses it too.
  const dnat = box({ rows: [], duringCheck: (s) => { s.rows = [{ hex: '0100007F', addr: '127.0.0.1', uid: 1000, inode: 'i-intruder' }]; } });
  assert.equal(await why(dnat, grant(), 8090), 'listener-changed');
  // Settled: the next dial looks again in full, and passes.
  b.state.duringCheck = null;
  assert.equal(await why(b, grant(), 3002), 'ok');
  assert.equal(b.calls.recipe, 2);
});

test('an approval with no socket to pin (a Docker publish by DNAT alone) is never cached', async () => {
  const b = box({ rows: [] });
  assert.equal(await why(b, grant(), 8090), 'ok');
  assert.equal(await why(b, grant(), 8090), 'ok');
  assert.equal(b.calls.recipe, 2);
});

test('isolation: a pinned rspack port held by a process under <dir>/.worktrees/ is another workstream\'s, refused', async () => {
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 502, cwd: '/w/.worktrees/other/static' }] } }), grant(), 3002), 'not-in-stack');
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 502, cwd: '/w/.worktrees/other' }] } }), grant(), 3002), 'not-in-stack');
  // One in the checkout itself, or in a directory merely named like it, passes.
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 500, cwd: '/w' }] } }), grant(), 3002), 'ok');
  assert.equal(await why(box({ listeners: { 3002: [{ pid: 500, cwd: '/w/.worktrees-notes' }] } }), grant(), 3002), 'ok');
  // The front door published on 0.0.0.0, a worktree's process bound to 127.0.0.1:8090 itself taking it.
  const wild = { guard: createGrantGuard({
    recipeDeps: {
      readFileSync: () => OVERRIDE, skipDirCheck: true,
      dockerServiceBindings: async () => [{ ip: '0.0.0.0', port: 8090, workingDir: '/w/dev-stack' }],
      dockerPublisher: async (_ip, port) => (port === 8090 ? { workingDir: '/w/dev-stack', boundIp: '0.0.0.0' } : { workingDir: '', boundIp: null }),
      sameDir: (a, c) => a === c,
      insideDir: (c, d) => c === d || c.startsWith(`${d}/`),
      listenersOn: (_ip, port, _io, opts) => (opts && opts.exactOnly && port === 8090 ? [{ pid: 503, cwd: '/w/.worktrees/other' }] : []),
    },
    readOverride: () => readDevStackOverride('/w', () => OVERRIDE),
    listenersOn: () => [], listenRows: () => [], checkPort: async () => ({ ok: true, dialHost: '127.0.0.1' }), clearPortCache: () => {},
    agentPorts: () => [], t3Port: () => null, insideHome: () => true,
  }) };
  assert.equal(await why(wild, grant(), 8090), 'recipe-other-workstream');
});

test('the grant\'s dir must be inside this user\'s home', async () => {
  assert.equal(await why(box(), grant({ dir: '/etc' }), 3002), 'not-in-home');
  // The real check, by realpath.
  const real = createGrantGuard({ agentPorts: () => [], t3Port: () => null });
  const v = await real.check(grant({ dir: '/etc' }), 3002);
  assert.equal(v.why, os.homedir().startsWith('/etc') ? v.why : 'not-in-home');
});

test('a failing check is a refusal, not a throw', async () => {
  const guard = createGrantGuard({
    readOverride: () => readDevStackOverride('/w', () => OVERRIDE),
    resolveRecipe: async () => { throw new Error('docker went away'); },
    agentPorts: () => [], t3Port: () => null, insideHome: () => true,
  });
  const v = await guard.check(grant(), 3002);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'port_refused');
  assert.match(v.detail, /docker went away/);
});
