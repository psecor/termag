'use strict';
// The Codex status bridges (agent/codex-status-bridge.js) of one pane that run
// as this user, found in /proc: the pids whose command line is
// `node …/codex-status-bridge.js --session <name> … --listen-only`, the form
// agent.js starts a pane's bridge in. A managed chat's app server and any other
// node process never match. Linux only; elsewhere none are found.

const fs = require('node:fs');
const path = require('node:path');

function bridgeSession(argv) {
  if (!argv[1] || path.basename(argv[1]) !== 'codex-status-bridge.js' || !argv.includes('--listen-only')) return null;
  const i = argv.indexOf('--session');
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

function findBridgeProcesses(sessionName, { proc = '/proc', fsImpl = fs, uid = process.getuid?.() } = {}) {
  let entries;
  try { entries = fsImpl.readdirSync(proc); } catch { return []; }
  const out = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (uid !== undefined && fsImpl.statSync(path.join(proc, name)).uid !== uid) continue;
      const argv = fsImpl.readFileSync(path.join(proc, name, 'cmdline'), 'utf8').split('\0').filter(Boolean);
      if (bridgeSession(argv) === sessionName) out.push(pid);
    } catch { /* gone, or not ours */ }
  }
  return out;
}

/** A /proc/<pid>/stat's parent and process group (fields 4 and 5, after the parenthesized command), or null. */
function statOf(pid, { proc = '/proc', fsImpl = fs } = {}) {
  try {
    const stat = fsImpl.readFileSync(path.join(proc, String(pid), 'stat'), 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: rest[0], ppid: Number(rest[1]), pgrp: Number(rest[2]) };
  } catch {
    return null;
  }
}

/**
 * What stopping a stray bridge must take down with it: its descendants (the
 * app server, and the telemetry wrapper's shell before its exec), found now,
 * while they are still its children, and whether it leads its own process
 * group. A bridge from before this change was started with exec() inside the
 * agent's group: signalling -pid then would miss, or hit other processes, so
 * only a group leader is signalled as a group.
 */
function inspectStray(pid, { proc = '/proc', fsImpl = fs } = {}) {
  const own = statOf(pid, { proc, fsImpl });
  const children = new Map();
  let entries = [];
  try { entries = fsImpl.readdirSync(proc); } catch { /* no /proc */ }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const st = statOf(name, { proc, fsImpl });
    if (!st) continue;
    if (!children.has(st.ppid)) children.set(st.ppid, []);
    children.get(st.ppid).push(Number(name));
  }
  const descendants = [];
  const stack = [pid];
  while (stack.length) {
    for (const c of children.get(stack.pop()) ?? []) {
      if (c === pid || descendants.includes(c)) continue;
      descendants.push(c);
      stack.push(c);
    }
  }
  return { descendants, leader: !!own && own.pgrp === pid };
}

/** Whether a pid still runs: a zombie (exited, not yet reaped) does not. */
function pidAlive(pid, { proc = '/proc', fsImpl = fs } = {}) {
  try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  const st = statOf(pid, { proc, fsImpl });
  return !st || st.state !== 'Z';
}

module.exports = { findBridgeProcesses, bridgeSession, inspectStray, pidAlive };
