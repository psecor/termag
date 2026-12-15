'use strict';
/**
 * Grow the root partition and file system into a root EBS volume the
 * orchestrator just made larger (the admin "grow disk" action).
 * Answers the `disk-grow` RPC once the volume
 * modification is `optimizing`. The request carries no command: the steps are
 * fixed here, run with the box's passwordless sudo (packer/scripts/setup.sh).
 *
 *   findmnt /           → the root partition and its file system
 *   growpart <disk> <n> → the partition fills the disk (NOCHANGE when it already does)
 *   resize2fs / xfs_growfs → the file system fills the partition
 *
 * A box whose root is 100% full is the one most likely to be grown, so both
 * steps run with TMPDIR on a tmpfs (/run, else /dev/shm): growpart makes its
 * temp dir under TMPDIR, and with /tmp on the full root it failed with
 * "mkdir: cannot create directory '/tmp/growpart.NNNN': No space left on
 * device" before touching the disk. An online resize2fs needs no
 * free space. A step that still runs out of space is tried once more after the
 * box's own disk-cache trim (termag-reconcile --trim-disk-cache) frees what it
 * can: least recently used entries above ~/.bazelrc's bound, the trim every
 * start and box update already runs, waited for here for a bounded time.
 *
 * Linux only. The parsers are pure and tested.
 */
const fs = require('fs');
const path = require('path');

const CAPABILITIES = ['disk-grow-v1'];
const STEP_TIMEOUT_MS = 120_000;
/** Mounts tried in order for growpart's temp dir; the first one that is a tmpfs wins. */
const SCRATCH_CANDIDATES = ['/run', '/dev/shm'];
/** How long the disk-cache trim is waited for before a step is tried again. */
const FREE_WAIT_S = 45;
const RECONCILE = path.join(__dirname, '..', 'deploy', 'termag-reconcile');

/** `findmnt -no SOURCE,FSTYPE /` → { source, fstype }, or null. */
function parseFindmnt(text) {
  const cols = (text || '').trim().split(/\s+/);
  if (cols.length < 2 || !cols[0].startsWith('/dev/')) return null;
  return { source: cols[0], fstype: cols[1] };
}

/** growpart exits 1 and prints NOCHANGE when the partition already fills the disk; that is not a failure. */
function growpartOutcome(code, stdout) {
  if (code === 0) return 'grown';
  if (code === 1 && /NOCHANGE/.test(stdout || '')) return 'unchanged';
  return 'failed';
}

/** The sudo argv that grows a file system of this type, or null for one we don't grow. */
function fsGrowArgv(fstype, source) {
  if (fstype === 'ext4' || fstype === 'ext3' || fstype === 'ext2') return ['-n', 'resize2fs', source];
  if (fstype === 'xfs') return ['-n', 'xfs_growfs', '/'];
  return null;
}

/** Size in GB of the file system `df -Pk /` describes (its 1024-blocks column), or null. */
function parseDfSizeGb(text) {
  const lines = (text || '').trim().split('\n');
  if (lines.length < 2) return null;
  const cols = lines[lines.length - 1].trim().split(/\s+/);
  const kb = Number(cols[1]);
  return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024 / 1024) : null;
}

/** The first candidate mount point that /proc/mounts lists as a tmpfs, or null. */
function tmpfsScratch(mountsText, candidates = SCRATCH_CANDIDATES) {
  const tmpfs = new Set();
  for (const line of (mountsText || '').split('\n')) {
    const [, mountPoint, type] = line.split(' ');
    if (type === 'tmpfs' && mountPoint) tmpfs.add(mountPoint);
  }
  return candidates.find(c => tmpfs.has(c)) ?? null;
}

/** A step's sudo argv (`-n`, then the command) with TMPDIR set for it, through env(1), since sudo resets the environment. */
function withScratch(argv, scratch) {
  return scratch ? ['-n', 'env', `TMPDIR=${scratch}`, ...argv.slice(1)] : argv;
}

/** Whether a failed step's output says the disk (or its inodes) ran out. */
function isNoSpace(text) {
  return /No space left on device|ENOSPC/.test(text || '');
}

/** The whole disk and partition number for a partition device, from sysfs. */
function diskAndPartition(source, sysBlock = '/sys/class/block') {
  const name = path.basename(fs.realpathSync(source));
  const partition = fs.readFileSync(path.join(sysBlock, name, 'partition'), 'utf8').trim();
  // /sys/class/block/<part> links into .../<disk>/<part>, so the parent directory is the disk.
  const disk = path.basename(path.dirname(fs.realpathSync(path.join(sysBlock, name))));
  return { disk: `/dev/${disk}`, partition };
}

function readMounts() {
  try { return fs.readFileSync('/proc/mounts', 'utf8'); } catch { return ''; }
}

async function run(execFileAsync, cmd, args, timeout = STEP_TIMEOUT_MS) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    return { code: typeof err.code === 'number' ? err.code : -1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message) };
  }
}

/**
 * Free what the box's own disk-cache trim can, and wait for it a while: the
 * checkout's termag-reconcile, which keeps every rule of the trim (least
 * recently used first, down to ~/.bazelrc's bound and never past it, yielding
 * to the owner's bazel commands, under Bazel's gc lock, never on a bake
 * builder). It deletes nothing itself. A checkout from before --wait starts
 * the trim and returns at once. What it said, one line; never throws.
 */
async function freeDiskCache(execFileAsync) {
  if (!fs.existsSync(RECONCILE)) return 'no termag-reconcile in the checkout';
  const r = await run(execFileAsync, RECONCILE, ['--trim-disk-cache', '--wait', String(FREE_WAIT_S)], (FREE_WAIT_S + 15) * 1000);
  const said = `${r.stdout}\n${r.stderr}`.trim().split('\n').filter(Boolean).pop() || 'disk-cache trim started';
  return (r.code === 0 ? said : `disk-cache trim exited ${r.code}: ${said}`).slice(0, 300);
}

/** Grow `/` into its disk. Resolves to { ok, ... } and never throws. */
async function growRootDisk(execFileAsync, overrides = {}) {
  const deps = { diskAndPartition, readMounts, freeSpace: freeDiskCache, ...overrides };
  const df = async () => parseDfSizeGb((await run(execFileAsync, 'df', ['-Pk', '/'])).stdout);
  const mount = parseFindmnt((await run(execFileAsync, 'findmnt', ['-no', 'SOURCE,FSTYPE', '/'])).stdout);
  if (!mount) return { ok: false, error: 'could not read the root mount' };
  const growArgv = fsGrowArgv(mount.fstype, mount.source);
  if (!growArgv) return { ok: false, error: `unsupported root file system ${mount.fstype}` };
  let target;
  try { target = deps.diskAndPartition(mount.source); } catch (err) { return { ok: false, error: `no partition for ${mount.source}: ${err.message}` }; }
  const scratch = tmpfsScratch(deps.readMounts());
  const beforeGb = await df();

  // One step through sudo, and once more after the trim when it ran out of space. The trim runs once per ask.
  let freed = null;
  const step = async (argv, failed) => {
    let r = await run(execFileAsync, 'sudo', withScratch(argv, scratch));
    if (failed(r) && freed === null && isNoSpace(`${r.stderr}\n${r.stdout}`)) {
      freed = await deps.freeSpace(execFileAsync);
      r = await run(execFileAsync, 'sudo', withScratch(argv, scratch));
    }
    return r;
  };
  const extra = () => (freed === null ? {} : { freed });
  const failure = (what, r) => {
    const out = (r.stderr || r.stdout).trim();
    return { ok: false, error: `${what}: ${out.slice(0, 500)}`, beforeGb, ...(isNoSpace(out) ? { noSpace: true } : {}), ...extra() };
  };

  const gp = await step(['-n', 'growpart', target.disk, target.partition], r => growpartOutcome(r.code, r.stdout) === 'failed');
  const partition = growpartOutcome(gp.code, gp.stdout);
  if (partition === 'failed') return failure('growpart', gp);
  const fsr = await step(growArgv, r => r.code !== 0);
  if (fsr.code !== 0) return failure(growArgv[1], fsr);
  return { ok: true, device: mount.source, fstype: mount.fstype, partition, beforeGb, afterGb: await df(), ...extra() };
}

module.exports = {
  CAPABILITIES, parseFindmnt, growpartOutcome, fsGrowArgv, parseDfSizeGb, tmpfsScratch, withScratch, isNoSpace,
  diskAndPartition, freeDiskCache, growRootDisk,
};
