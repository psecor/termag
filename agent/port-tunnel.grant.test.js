'use strict';
// Grantee mode of the port forward ("The
// box side"): a `port` target naming an attach grant, decided by
// grant-guard.js, counted and logged apart; and the owner's forward left
// exactly as it was. The guard's own rows are in grant-guard.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const WebSocket = require('ws');
const { createPortTunnels, openTunnelRpc, tunnelTarget, capabilities } = require('./port-tunnel');
const { readDevStackOverride, PROXY_PORT_FIRST, PROXY_PORT_LAST } = require('./browser-guest');
const { NEVER_GRANTABLE } = require('./grant-guard');

const ID = 'clx0abcdefghijklmnopqrstu';
let idSeq = 0;
const newId = () => crypto.createHash('sha256').update(`grant-${++idSeq}`).digest('hex');
const until = async (ok, ms = 5000, what = 'condition') => {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
// A port the guard refuses by number (a guest proxy's 47100-47131 is in Linux's ephemeral range) would fail a
// test that expects a grantee to reach it, so listen again until the kernel hands out one it doesn't (Devin, #1625).
const refusedByNumber = (p) => (p >= PROXY_PORT_FIRST && p <= PROXY_PORT_LAST) || NEVER_GRANTABLE.some(([lo, hi]) => p >= lo && p <= hi);
const listen = async (server) => {
  server.on('connection', (c) => c.on('error', () => {}));
  for (;;) {
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    if (!refusedByNumber(port)) return port;
    await new Promise((r) => server.close(r));
  }
};
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };

/** The orchestrator's end of dial-backs, each with every frame it got. */
async function fakeOrchestrator() {
  const server = http.createServer();
  const wss = new WebSocket.Server({ noServer: true, perMessageDeflate: false });
  const dials = [];
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== 'Bearer tmag_box') { socket.end('HTTP/1.1 401 No\r\nContent-Length: 0\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const d = { ws, frames: [], closed: null };
      ws.on('message', (data, isBinary) => d.frames.push({ binary: isBinary, data: Buffer.from(data) }));
      ws.on('close', (code) => { d.closed = code; });
      dials.push(d);
    });
  });
  const port = await listen(server);
  return {
    dials,
    termagUrl: `ws://127.0.0.1:${port}/termag/ws/agent`,
    close: () => { for (const c of wss.clients) c.terminate(); server.closeAllConnections?.(); server.close(); },
  };
}

const bytesOf = (d) => Buffer.concat(d.frames.filter((f) => f.binary).map((f) => f.data));

function tunnels(orch, over = {}) {
  const logs = [];
  const seen = { checkPort: [], checkGrant: [], clearGrant: [] };
  const t = createPortTunnels({
    termagUrl: orch.termagUrl, token: 'tmag_box', WebSocket, log: (m) => logs.push(m),
    checkPort: async (port) => { seen.checkPort.push(port); return { ok: true, dialHost: '127.0.0.1' }; },
    clearPortCache: () => {},
    checkGrant: async (grant, port) => { seen.checkGrant.push([grant.id, port]); return { ok: true, dialHost: '127.0.0.1' }; },
    clearGrant: (grant, port) => seen.clearGrant.push([grant.id, port]),
    ...over,
  });
  return { t, logs, seen };
}

test('hello advertises port-forward-grant-v1 beside the forward, only where the guard can read the kernel tables', () => {
  assert.ok(capabilities({ canCheckPorts: () => true }).includes('port-forward-grant-v1'));
  assert.deepEqual(capabilities({ canCheckPorts: () => false }), []);
});

test('tunnelTarget: a grant only on a port target, and only of exactly { id, dir, ports: [{ name, port }] }', () => {
  const grant = { id: ID, dir: '/home/u/termag/projects/webapp', ports: [{ name: 'app', port: 8090 }, { name: 'rspack', port: 3002 }] };
  assert.deepEqual(tunnelTarget({ kind: 'port', port: 3002, grant }), { kind: 'port', port: 3002, grant });
  for (const bad of [
    { kind: 'port', port: 3002, grant: null },
    { kind: 'port', port: 3002, grant: {} },
    { kind: 'port', port: 3002, grant: 'g' },
    { kind: 'port', port: 3002, grant: { ...grant, extra: true } },
    { kind: 'port', port: 3002, grant: { id: ID, dir: grant.dir } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [...grant.ports, { name: 'app', port: 3012 }] } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [] } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [{ name: 'rspack', port: 22 }] } },
    // The old shape, bare numbers; an unknown name; a duplicate name; an extra key.
    { kind: 'port', port: 3002, grant: { ...grant, ports: [8090, 3002] } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [{ name: 'backend', port: 3002 }] } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [{ name: 'rspack', port: 3002 }, { name: 'rspack', port: 3012 }] } },
    { kind: 'port', port: 3002, grant: { ...grant, ports: [{ name: 'rspack', port: 3002, ip: '127.0.0.1' }] } },
    { kind: 'port', port: 3002, grant: { ...grant, dir: 'relative' } },
    { kind: 'port', port: 3002, grant: { ...grant, id: 'x' } },
    { kind: 'port', port: 0, grant },
    { kind: 'preview', port: 3002, confine: null, grant },
    { kind: 'grant', port: 3002, grant },
  ]) assert.equal(tunnelTarget(bad), null, JSON.stringify(bad));
});

test('openTunnelRpc: a malformed grant is an unknown target and opens nothing; a valid one reaches the grantee path', async () => {
  const calls = [];
  const portTunnels = { openTunnel: async (a) => { calls.push(a); return { ok: true }; }, openPreviewTunnel: async () => { throw new Error('no'); } };
  const id = newId();
  await assert.rejects(openTunnelRpc({ tunnelId: id, target: { kind: 'port', port: 3002, grant: { id: ID, dir: '/w', ports: [{ name: 'rspack', port: 3002 }], ownerId: 'u' } } }, { t3: null, portTunnels }), /unknown tunnel target/);
  await assert.rejects(openTunnelRpc({ tunnelId: id, target: { kind: 'port', port: 3002, grant: null } }, { t3: null, portTunnels }), /unknown tunnel target/);
  assert.equal(calls.length, 0);
  await assert.rejects(openTunnelRpc({ tunnelId: id, target: { kind: 'port', port: 3002, grant: { id: ID, dir: '/w', ports: [3002] } } }, { t3: null, portTunnels }), /unknown tunnel target/, 'the old shape');
  assert.equal(calls.length, 0);
  await openTunnelRpc({ tunnelId: id, target: { kind: 'port', port: 3002, grant: { id: ID, dir: '/w', ports: [{ name: 'rspack', port: 3002 }] } } }, { t3: null, portTunnels });
  assert.deepEqual(calls, [{ tunnelId: id, port: 3002, grant: { id: ID, dir: '/w', ports: [{ name: 'rspack', port: 3002 }] } }]);
});

test('owner tunnels are unchanged: no grant, no grant check, the same target, answer, count and log lines', async () => {
  // The target, as before: unknown fields dropped, no grant key.
  assert.deepEqual(tunnelTarget({ kind: 'port', port: 3002 }), { kind: 'port', port: 3002 });
  assert.deepEqual(tunnelTarget({ kind: 'port', port: 3002, extra: 1 }), { kind: 'port', port: 3002 });
  assert.deepEqual(tunnelTarget({ kind: 'port', port: 3002, grant: undefined }), { kind: 'port', port: 3002 });
  const calls = [];
  const portTunnels = { openTunnel: async (a) => { calls.push(a); return { ok: true }; } };
  await openTunnelRpc({ tunnelId: 'x', target: { kind: 'port', port: 3002 } }, { t3: null, portTunnels });
  assert.deepEqual(calls, [{ tunnelId: 'x', port: 3002 }], 'no grant key reaches openTunnel');

  const orch = await fakeOrchestrator();
  const echo = net.createServer((c) => c.pipe(c));
  const port = await listen(echo);
  // Any port at all, as the owner's forward is: the grant guard is never asked.
  const { t, logs, seen } = tunnels(orch, { checkGrant: async () => { throw new Error('an owner\'s forward never asks the grant guard'); } });
  try {
    assert.deepEqual(await t.openTunnel({ tunnelId: newId(), port }), { ok: true, port, dialHost: '127.0.0.1' });
    assert.deepEqual(seen.checkPort, [port]);
    assert.equal(t.openTunnels(), 1);
    assert.equal(t.openGrantTunnels(), 0);
    const d = orch.dials[0];
    d.ws.send(Buffer.from('owner'));
    await until(() => bytesOf(d).toString() === 'owner', 3000, 'the echo');
    d.ws.close(1000);
    await until(() => t.openTunnels() === 0 && logs.some((l) => l.startsWith('[FORWARD] close')), 3000, 'the close');
    assert.ok(logs.includes(`[FORWARD] open port=${port} dialHost=127.0.0.1`));
    assert.match(logs.find((l) => l.startsWith('[FORWARD] close')), new RegExp(`^\\[FORWARD\\] close port=${port} bytesIn=5 bytesOut=5 durationMs=\\d+ code=1000$`));
    assert.ok(!logs.some((l) => l.includes('grant=')));
    // The owner's refusal line, as before.
    const refused = tunnels(orch, { checkPort: async () => ({ ok: false, code: 'port_refused', reason: 'no' }) });
    assert.deepEqual(await refused.t.openTunnel({ tunnelId: newId(), port: 3002 }), { ok: false, code: 'port_refused', reason: 'no' });
    assert.deepEqual(refused.logs, ['[FORWARD] refused port=3002 code=port_refused reason=no']);
  } finally {
    echo.close();
    orch.close();
  }
});

test('a grantee tunnel: the grant guard decides, it counts as grant, not port, and its lines say grant=<id>', async () => {
  const orch = await fakeOrchestrator();
  const echo = net.createServer((c) => c.pipe(c));
  const port = await listen(echo);
  const { t, logs, seen } = tunnels(orch);
  const grant = { id: ID, dir: '/w', ports: [{ name: 'rspack', port }] };
  try {
    assert.deepEqual(await t.openTunnel({ tunnelId: newId(), port, grant }), { ok: true, port, dialHost: '127.0.0.1' });
    assert.deepEqual(seen.checkGrant, [[ID, port]]);
    assert.deepEqual(seen.checkPort, [], 'the guard runs inside the grant check, not again');
    assert.equal(t.openGrantTunnels(), 1);
    assert.equal(t.openTunnels(), 0, 'the owner\'s busy count never sees a grantee');
    const d = orch.dials[0];
    d.ws.send(Buffer.from('grantee'));
    await until(() => bytesOf(d).toString() === 'grantee', 3000, 'the echo');
    d.ws.close(1000);
    await until(() => t.openGrantTunnels() === 0 && logs.some((l) => l.includes(' close ')), 3000, 'the close');
    assert.ok(logs.includes(`[FORWARD] grant=${ID} open port=${port} dialHost=127.0.0.1`));
    assert.match(logs.find((l) => l.includes(' close ')), new RegExp(`^\\[FORWARD\\] grant=${ID} close port=${port} bytesIn=7 bytesOut=7 durationMs=\\d+ code=1000$`));
  } finally {
    echo.close();
    orch.close();
  }
});

test('openTunnel itself throws on a grant of any other shape, before any check', async () => {
  const orch = await fakeOrchestrator();
  const { t, seen } = tunnels(orch);
  try {
    for (const grant of [{}, { id: ID, dir: '/w', ports: [{ name: 'rspack', port: 3002 }], extra: 1 }, { id: ID, dir: '/w', ports: [] }, { id: ID, dir: '/w', ports: [3002] }, 'g']) {
      await assert.rejects(t.openTunnel({ tunnelId: newId(), port: 3002, grant }), /bad grant/, JSON.stringify(grant));
    }
    assert.deepEqual(seen.checkGrant, []);
    assert.deepEqual(seen.checkPort, []);
  } finally {
    orch.close();
  }
});

test('a grantee refusal is port_refused with the slug on the wire and the detail in the log; nothing dials back', async () => {
  const orch = await fakeOrchestrator();
  const verdict = { ok: false, code: 'port_refused', why: 'pinned-port-moved', detail: 'the slot\'s port keys no longer give rspack=3002 (its key says 3012)', reason: 'port is not part of the granted stack right now (pinned-port-moved)', transient: false };
  const { t, logs } = tunnels(orch, { checkGrant: async () => verdict });
  try {
    assert.deepEqual(await t.openTunnel({ tunnelId: newId(), port: 3002, grant: { id: ID, dir: '/w', ports: [{ name: 'app', port: 8090 }, { name: 'rspack', port: 3002 }] } }),
      { ok: false, code: 'port_refused', reason: 'port is not part of the granted stack right now (pinned-port-moved)' });
    assert.deepEqual(logs, [`[FORWARD] grant=${ID} refused port=3002 code=port_refused reason=pinned-port-moved: the slot's port keys no longer give rspack=3002 (its key says 3012)`]);
    assert.equal(orch.dials.length, 0);
  } finally {
    orch.close();
  }
});

test('a grantee connect that fails after an allowed verdict clears that verdict, and says grant=', async () => {
  const orch = await fakeOrchestrator();
  const port = await freePort();
  const { t, logs, seen } = tunnels(orch);
  try {
    const r = await t.openTunnel({ tunnelId: newId(), port, grant: { id: ID, dir: '/w', ports: [{ name: 'rspack', port }] } });
    assert.equal(r.code, 'port_closed');
    assert.deepEqual(seen.clearGrant, [[ID, port]]);
    assert.ok(logs.some((l) => l.startsWith(`[FORWARD] grant=${ID} refused port=${port} code=port_closed`)));
  } finally {
    orch.close();
  }
});

test('end to end with the real grant guard: a pinned, live rspack port of this checkout is reached; an unpinned one is not', async () => {
  const orch = await fakeOrchestrator();
  const echo = net.createServer((c) => c.pipe(c));
  const port = await listen(echo);
  const override = `DEV_VARNISH_PORT=8090\nDEV_WEBAPP_DEVSERVER_PORT=${port}\nLD_ACCESS_TOKEN=secret-key\n`;
  const t = createPortTunnels({
    termagUrl: orch.termagUrl, token: 'tmag_box', WebSocket, log: () => {},
    checkPort: async () => ({ ok: true, dialHost: '127.0.0.1' }), clearPortCache: () => {},
    grantGuardDeps: {
      readOverride: (dir) => readDevStackOverride(dir, () => override),
      recipeDeps: {
        readFileSync: () => override, skipDirCheck: true,
        dockerServiceBindings: async () => [{ ip: '127.0.0.1', port: 8090, workingDir: '/w/dev-stack' }],
        dockerPublisher: async (ip, p) => (p === 8090 ? { workingDir: '/w/dev-stack', boundIp: '127.0.0.1' } : { workingDir: '', boundIp: null }),
        sameDir: (a, b) => a === b,
        insideDir: (c, d) => c === d || c.startsWith(`${d}/`),
        listenersOn: (_ip, p, _io, opts) => (!(opts && opts.exactOnly) && p === port ? [{ pid: 500, cwd: '/w/static' }] : []),
      },
      listenersOn: (_ip, p) => (p === port ? [{ pid: 500, cwd: '/w/static' }] : []),
      listenRows: () => [],
      agentPorts: () => [], t3Port: () => null, insideHome: (dir) => dir === '/w',
    },
  });
  try {
    assert.deepEqual(await t.openTunnel({ tunnelId: newId(), port, grant: { id: ID, dir: '/w', ports: [{ name: 'app', port: 8090 }, { name: 'rspack', port }] } }), { ok: true, port, dialHost: '127.0.0.1' });
    assert.equal(t.openGrantTunnels(), 1);
    const refused = await t.openTunnel({ tunnelId: newId(), port, grant: { id: 'clx1abcdefghijklmnopqrstu', dir: '/w', ports: [{ name: 'app', port: 8090 }] } });
    assert.deepEqual(refused, { ok: false, code: 'port_refused', reason: 'port is not part of the granted stack right now (not-granted)' });
  } finally {
    for (const d of orch.dials) d.ws.close(1000);
    echo.close();
    orch.close();
  }
});
