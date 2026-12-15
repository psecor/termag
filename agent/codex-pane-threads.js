'use strict';
// Which Codex thread each termag agent pane holds, so the pane can take the
// same conversation up again when it is relaunched (agent.js startCodexSession).
//
// A Codex agent pane is a `--remote` client of an app server its own bridge
// started (agent/codex-status-bridge.js), and that bridge reports the pane's
// top-level, persistent thread on its stdout as it sees it start or wake
// (paneThreadOf below). This module keeps the last one per tmux session name
// in ~/.local/state/termag/codex-pane-threads.json, so it outlives the agent
// and its bridges, which both die on an agent restart.
//
// Reconstruction (a reconnect), a rename and a parked spawn brought back ask
// for `resumeThread`; `resumable` then says which id to resume, or why none:
//   * none: nothing recorded for this pane (a pane that never had a thread);
//   * cwd: recorded for another checkout (a session name reused for a
//     different directory), so it is not this pane's conversation;
//   * shared: another pane's record names the same thread. Recording moves a
//     thread to the pane that last reported it, so this only happens with a
//     file edited by hand; neither pane takes it;
//   * no-rollout: Codex has no rollout for it (a thread that never ran a turn
//     is never written, and `codex resume` would fail at the shell).
// Any of these starts the pane fresh, as every Codex pane started before.
// Never `codex resume --last`: that is the newest conversation of the cwd,
// which can be another pane's.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isCodexSessionId } = require('./codex-launch');

const STATE_FILE = path.join(os.homedir() || process.env.HOME || '/', '.local', 'state', 'termag', 'codex-pane-threads.json');
// A pane that has not reported in this long is gone; its record is dropped on the next write.
const MAX_AGE_MS = 90 * 24 * 3600 * 1000;

/**
 * Whether a thread the app server describes is a pane's own conversation: a
 * persistent, top-level thread, not a sub-agent's (Thread.parentThreadId,
 * a `subAgent` source) or an ephemeral one that is never written.
 */
function isPaneThread(thread) {
  if (!thread || typeof thread !== 'object' || !isCodexSessionId(thread.id)) return false;
  if (thread.ephemeral === true || thread.parentThreadId) return false;
  const src = thread.source;
  if (src && typeof src === 'object' && ('subAgent' in src || 'subagent' in src)) return false;
  return true;
}

/** The rollout file of a thread under CODEX_HOME's sessions (rollout-<time>-<id>.jsonl), or null. */
function findRollout(codexHome, threadId, fsImpl = fs) {
  if (!isCodexSessionId(threadId)) return null;
  const suffix = `-${threadId.toLowerCase()}.jsonl`;
  const stack = [path.join(codexHome, 'sessions')];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.name.startsWith('rollout-') && e.name.toLowerCase().endsWith(suffix)) return path.join(dir, e.name);
    }
  }
  return null;
}

function codexHomeOf(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir() || env.HOME || '/', '.codex');
}

function createPaneThreads({ file = STATE_FILE, fsImpl = fs, now = () => Date.now() } = {}) {
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      cache = parsed && typeof parsed === 'object' && parsed.panes && typeof parsed.panes === 'object' ? parsed.panes : {};
    } catch {
      cache = {};
    }
    return cache;
  }

  function save() {
    const panes = load();
    const cutoff = now() - MAX_AGE_MS;
    for (const [k, v] of Object.entries(panes)) if (!(v && v.at >= cutoff)) delete panes[k];
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ panes }, null, 1), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
    } catch (err) {
      console.warn(`[CODEX] pane threads: could not write ${file}: ${err.message}`);
    }
  }

  /** The pane now holds this thread; no other pane does any more. */
  function record(session, { threadId, cwd, paneKey }) {
    if (!session || !isCodexSessionId(threadId)) return false;
    const panes = load();
    const prev = panes[session];
    const key = paneKey ?? (prev && prev.threadId === threadId ? prev.paneKey : undefined) ?? null;
    if (prev && prev.threadId === threadId && prev.cwd === (cwd ?? null) && (prev.paneKey ?? null) === key) {
      prev.at = now();
      save();
      return false;
    }
    for (const [k, v] of Object.entries(panes)) if (k !== session && v && v.threadId === threadId) delete panes[k];
    panes[session] = { threadId, cwd: cwd ?? null, ...(key ? { paneKey: key } : {}), at: now() };
    save();
    return true;
  }

  /** A fresh start: the pane's old conversation is no longer its own. */
  function forget(session) {
    const panes = load();
    if (!(session in panes)) return;
    delete panes[session];
    save();
  }

  /**
   * The session was renamed. With the directory move (a project rename) the
   * record's cwd follows it; without (a workstream's tmux rename, whose
   * worktree moved separately) it is null, which the next start's cwd fills in.
   */
  function rename(from, to, { fromDir, toDir } = {}, { overwrite = true } = {}) {
    if (!from || !to || from === to) return false;
    const panes = load();
    const rec = panes[from];
    if (!rec) return false;
    // A record-only move (the pane is gone) never replaces another pane's:
    // session names of different projects can collide (Devin on #2465).
    if (!overwrite && panes[to]) return false;
    delete panes[from];
    let cwd = null;
    if (fromDir && toDir && rec.cwd) {
      if (rec.cwd === fromDir) cwd = toDir;
      else if (rec.cwd.startsWith(`${fromDir}/`)) cwd = toDir + rec.cwd.slice(fromDir.length);
    }
    panes[to] = { ...rec, cwd, at: now() };
    save();
    return true;
  }

  /** The thread to resume in this pane, or why there is none (see the header). */
  /** Marks a pane's record as in use, so the 90-day aging keeps it; false when there is none. */
  function touch(session) {
    const panes = load();
    if (!panes[session]) return false;
    panes[session].at = now();
    save();
    return true;
  }

  function resumable(session, cwd, { rolloutExists, paneKey = null }) {
    const panes = load();
    const rec = panes[session];
    if (!rec || !isCodexSessionId(rec.threadId)) return { threadId: null, reason: 'none' };
    // Another workstream's record under a reused name (its row id differs),
    // however the old one went: removed while its box was down, or its Codex
    // workflow removed first (Bugbot on #2465).
    if (paneKey && rec.paneKey && rec.paneKey !== paneKey) return { threadId: null, reason: 'pane' };
    // A record bound to no checkout (a rename that didn't say where the
    // checkout went) is never resumed: a session name can be another
    // project's, and a null cwd would let it take this thread (Cursor security
    // review on #2465).
    if (!rec.cwd || rec.cwd !== cwd) return { threadId: null, reason: 'cwd' };
    if (Object.entries(panes).some(([k, v]) => k !== session && v && v.threadId === rec.threadId)) {
      return { threadId: null, reason: 'shared' };
    }
    if (!rolloutExists(rec.threadId)) return { threadId: null, reason: 'no-rollout' };
    return { threadId: rec.threadId, reason: 'recorded' };
  }

  return { record, touch, forget, rename, resumable, get: (s) => load()[s] ?? null };
}

module.exports = { createPaneThreads, isPaneThread, findRollout, codexHomeOf, STATE_FILE };
