'use strict';
// Box self-update, the agent's side. The update itself is
// deploy/termag-box-update, run by termag-box-update.service on a timer; this
// module tells the orchestrator which commit this agent runs, and starts that
// unit when the orchestrator asks (the `box-update` RPC), so a box whose agent
// is behind can be brought forward without waiting for the timer.
//
// Kept apart from agent.js so it can be tested with a fake execFile: the agent
// has no hot reload and runs on many boxes at once, so what goes into it
// should be small and proven.

const fs = require('fs');
const path = require('path');

// box-update-migrate-v1: the box-update RPC takes `migrate`, which runs the update
// without its pull (startBoxUpdate; deploy/termag-box-update reads the marker).
const CAPABILITIES = ['box-update-v1', 'box-update-migrate-v1'];
const BOX_UPDATE_UNIT = 'termag-box-update.service';

/**
 * The commit of the checkout this agent runs from, read once at startup: a
 * process keeps running the code it loaded, so the value belongs to the
 * process, not to the hello that carries it (a checkout pulled since still
 * runs the old code until the agent restarts, and that is exactly what the
 * orchestrator needs to see). `git rev-parse HEAD` on the checkout agent/ is
 * part of, and only when that checkout's top level is the directory itself:
 * git walks up to find a repository, and an agent copied into some other
 * repository must not report that repository's commit as its own. Null,
 * never a throw, when there is no git or no checkout.
 */
async function readCheckoutCommit(execFile, checkoutDir, realpath = fs.realpathSync) {
  try {
    const { stdout } = await execFile('git', ['-C', checkoutDir, 'rev-parse', '--show-toplevel', 'HEAD'], { timeout: 5000 });
    const [top, sha] = String(stdout).trim().split('\n').map((line) => line.trim());
    let expected;
    try { expected = realpath(checkoutDir); } catch { expected = checkoutDir; }
    if (!top || top !== expected) return null;
    return /^[0-9a-f]{40}$/.test(sha || '') ? sha : null;
  } catch {
    return null;
  }
}

/**
 * When the checkout's HEAD was committed (ISO 8601, the committer date), so
 * the admin Fleet table can sort boxes by how old their agent is without a
 * commit-to-date lookup it has no credential for. Null, never a throw, when
 * git cannot say.
 */
async function readCheckoutCommitDate(execFile, checkoutDir) {
  try {
    const { stdout } = await execFile('git', ['-C', checkoutDir, 'show', '-s', '--format=%cI', 'HEAD'], { timeout: 5000 });
    const iso = String(stdout).trim();
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/.test(iso) ? iso : null;
  } catch {
    return null;
  }
}

/**
 * Whether this user's systemd knows the update unit, i.e. termag-reconcile
 * has installed it from a checkout that has it. The capability is announced
 * only then: an orchestrator asking a box without the unit would get "not
 * found" back every time, and silence is the right answer from a box that
 * cannot update this way yet. Read once at startup like the commit; the
 * agent is restarted by the update that brings the unit, so the next process
 * sees it.
 */
async function boxUpdateUnitLoaded(execFile) {
  try {
    const { stdout } = await execFile('systemctl', ['--user', 'show', '-p', 'LoadState', '--value', BOX_UPDATE_UNIT], { timeout: 5000 });
    return String(stdout).trim() === 'loaded';
  } catch {
    return false;
  }
}

/**
 * Start the update unit and return at once. The update restarts this very
 * agent, so it must not run in this process: the unit is its own cgroup.
 * `--no-block` because it is a oneshot that pulls and reconciles, longer than
 * an RPC should wait; systemd merges a start into a run already in flight and
 * the script holds a lock as well, so a repeated RPC is a no-op. A box whose
 * checkout predates the unit fails with an error that says so, which the
 * orchestrator logs rather than retries.
 */
async function startBoxUpdate(execFile, { migrate = false, env = process.env, uid } = {}) {
  const marker = migrateMarkerPath(env, uid);
  // A run already in flight reconciles anyway, and a marker left for a start
  // systemd merges into it would stay and be taken by the next, unrelated run.
  let wrote = false;
  if (migrate && !(await boxUpdateRunning(execFile))) {
    try {
      fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
      fs.writeFileSync(marker, '', { mode: 0o600 });
      wrote = true;
    } catch (err) {
      throw new Error(`could not leave the migration marker at ${marker}: ${err.message}`);
    }
  }
  try {
    await execFile('systemctl', ['--user', 'start', '--no-block', BOX_UPDATE_UNIT], { timeout: 10_000 });
  } catch (err) {
    if (wrote) { try { fs.unlinkSync(marker); } catch { /* already gone */ } }
    const text = String((err && (err.stderr || err.message)) || '').trim();
    const detail = text.split('\n').filter(Boolean).pop() || 'systemctl failed';
    if (/not found|could not be found|no such/i.test(detail)) {
      throw new Error(`${BOX_UPDATE_UNIT} is not installed on this box; run termag-reconcile from a checkout that has it`);
    }
    throw new Error(`could not start ${BOX_UPDATE_UNIT}: ${detail}`);
  }
  return { ok: true, started: true, unit: BOX_UPDATE_UNIT };
}

/** True while the update unit is running: `is-active` prints `active` or `activating` (a running oneshot; it exits non-zero for that state). */
async function boxUpdateRunning(execFile) {
  try {
    const { stdout } = await execFile('systemctl', ['--user', 'is-active', BOX_UPDATE_UNIT], { timeout: 10_000 });
    return /^(active|activating)$/.test(String(stdout || '').trim());
  } catch (err) {
    // A oneshot that is running is `activating`, and is-active exits non-zero for it
    // (3) while still printing the state, which execFile carries on the error.
    return /^(active|activating)$/.test(String((err && err.stdout) || '').trim());
  }
}

/**
 * The marker a migration-only start leaves for the unit: in the runtime
 * directory beside the connected-URL file. deploy/termag-box-update takes it
 * (and removes it) at the start of an update run and then does not pull, so a
 * box already on the image's commit stays there. TERMAG_BOX_UPDATE_MIGRATE_FILE
 * overrides, for tests.
 */
function migrateMarkerPath(env = process.env, uid = process.getuid ? process.getuid() : 0) {
  return env.TERMAG_BOX_UPDATE_MIGRATE_FILE || path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, 'termag', 'box-update-migrate');
}

/**
 * Where this agent records the URL it dials the orchestrator on: beside its
 * local socket, in the user's runtime directory (tmpfs, so a file never
 * outlives the boot whose agent wrote it). deploy/termag-box-update reads it
 * to see an agent still running on a `termag_url` the config no longer holds,
 * which it reads only at start. TERMAG_AGENT_URL_FILE overrides, for tests.
 */
function connectedUrlPath(env = process.env, uid = process.getuid ? process.getuid() : 0) {
  return env.TERMAG_AGENT_URL_FILE || path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, 'termag', 'agent-url');
}

/** The URL without its query, so nothing but the address is written (a token may ride in it). */
function connectedUrl(termagUrl) {
  return String(termagUrl || '').split('?')[0];
}

/**
 * Writes the URL this process connects with, atomically, mode 0600. Never
 * throws: a box where the directory is not writable just cannot be compared.
 * Returns the path written, or null.
 */
function recordConnectedUrl(termagUrl, { env = process.env, uid, fsImpl = fs } = {}) {
  const file = connectedUrlPath(env, uid);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(tmp, `${connectedUrl(termagUrl)}\n`, { mode: 0o600 });
    fsImpl.renameSync(tmp, file);
    return file;
  } catch {
    try { fsImpl.unlinkSync(tmp); } catch { /* nothing to clean */ }
    return null;
  }
}

module.exports = { migrateMarkerPath, connectedUrlPath, connectedUrl, recordConnectedUrl, CAPABILITIES, BOX_UPDATE_UNIT, readCheckoutCommit, readCheckoutCommitDate, boxUpdateUnitLoaded, startBoxUpdate };
