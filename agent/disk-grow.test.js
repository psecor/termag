'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseFindmnt, growpartOutcome, fsGrowArgv, parseDfSizeGb, tmpfsScratch, withScratch, isNoSpace, growRootDisk, freeDiskCache } = require('./disk-grow');

test('parseFindmnt reads the source and file system, and refuses anything that is not a device', () => {
  assert.deepStrictEqual(parseFindmnt('/dev/nvme0n1p1 ext4\n'), { source: '/dev/nvme0n1p1', fstype: 'ext4' });
  assert.strictEqual(parseFindmnt('overlay overlay'), null);
  assert.strictEqual(parseFindmnt(''), null);
});

test('growpartOutcome treats NOCHANGE as unchanged, not failed', () => {
  assert.strictEqual(growpartOutcome(0, 'CHANGED: partition=1'), 'grown');
  assert.strictEqual(growpartOutcome(1, 'NOCHANGE: partition 1 is size 251656159. it cannot be grown'), 'unchanged');
  assert.strictEqual(growpartOutcome(1, ''), 'failed');
  assert.strictEqual(growpartOutcome(2, 'FAILED'), 'failed');
});

test('fsGrowArgv picks the tool per file system and refuses the rest', () => {
  assert.deepStrictEqual(fsGrowArgv('ext4', '/dev/nvme0n1p1'), ['-n', 'resize2fs', '/dev/nvme0n1p1']);
  assert.deepStrictEqual(fsGrowArgv('xfs', '/dev/nvme0n1p1'), ['-n', 'xfs_growfs', '/']);
  assert.strictEqual(fsGrowArgv('btrfs', '/dev/nvme0n1p1'), null);
});

test('parseDfSizeGb reads the 1024-blocks column', () => {
  const df = 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/root       154894020 130000000  24894020      84% /\n';
  assert.strictEqual(parseDfSizeGb(df), 148);
  assert.strictEqual(parseDfSizeGb('garbage'), null);
});

// sudo's argv is `-n`, then maybe `env TMPDIR=<dir>`, then the command: replies are keyed by the command,
// and a reply function gets the TMPDIR the step ran with.
function sudoCommand(args) {
  const rest = args.slice(1);
  let tmpdir = null;
  if (rest[0] === 'env') {
    rest.shift();
    while (/^[A-Z_]+=/.test(rest[0])) { const [k, v] = rest.shift().split('='); if (k === 'TMPDIR') tmpdir = v; }
  }
  return { name: rest[0], tmpdir };
}
function fakeExec(replies) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const { name, tmpdir } = cmd === 'sudo' ? sudoCommand(args) : { name: cmd, tmpdir: null };
    const r = replies[name];
    const reply = typeof r === 'function' ? r(tmpdir) : r;
    if (reply.code) throw Object.assign(new Error('exit'), reply);
    return reply;
  };
  return { exec, calls };
}
// No tmpfs: the steps run as they always did. Tests that want one pass mounts.
const target = { diskAndPartition: () => ({ disk: '/dev/nvme0n1', partition: '1' }), readMounts: () => '', freeSpace: async () => assert.fail('nothing to free') };
const DF_HEAD = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n';

test('growRootDisk runs growpart then resize2fs with sudo -n and reports the sizes', async () => {
  let dfCalls = 0;
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: () => ({ stdout: `${DF_HEAD}/dev/root ${++dfCalls === 1 ? 154894020 : 311000000} 1 1 50% /\n`, stderr: '' }),
    growpart: { stdout: 'CHANGED', stderr: '' },
    resize2fs: { stdout: '', stderr: '' },
  });
  const r = await growRootDisk(exec, target);
  assert.deepStrictEqual(r, { ok: true, device: '/dev/nvme0n1p1', fstype: 'ext4', partition: 'grown', beforeGb: 148, afterGb: 297 });
  assert.deepStrictEqual(calls.filter(c => c.startsWith('sudo')), ['sudo -n growpart /dev/nvme0n1 1', 'sudo -n resize2fs /dev/nvme0n1p1']);
});

test('growRootDisk still grows the file system when the partition already fills the disk', async () => {
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4', stderr: '' },
    df: { stdout: `${DF_HEAD}/dev/root 154894020 1 1 50% /\n`, stderr: '' },
    growpart: { code: 1, stdout: 'NOCHANGE: partition 1 is size 1. it cannot be grown', stderr: '' },
    resize2fs: { stdout: '', stderr: '' },
  });
  const r = await growRootDisk(exec, target);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.partition, 'unchanged');
  assert.ok(calls.includes('sudo -n resize2fs /dev/nvme0n1p1'));
});

test('growRootDisk reports a failed step without throwing, and stops there', async () => {
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4', stderr: '' },
    df: { stdout: `${DF_HEAD}/dev/root 154894020 1 1 50% /\n`, stderr: '' },
    growpart: { code: 2, stdout: '', stderr: 'FAILED: disk not found' },
  });
  const r = await growRootDisk(exec, target);
  assert.deepStrictEqual(r, { ok: false, error: 'growpart: FAILED: disk not found', beforeGb: 148 });
  assert.ok(!calls.some(c => c.includes('resize2fs')));
});

test('growRootDisk refuses a file system it does not know how to grow', async () => {
  const { exec } = fakeExec({ findmnt: { stdout: '/dev/nvme0n1p1 btrfs', stderr: '' }, df: { stdout: '', stderr: '' } });
  assert.deepStrictEqual(await growRootDisk(exec, target), { ok: false, error: 'unsupported root file system btrfs' });
});

const MOUNTS = [
  '/dev/nvme0n1p1 / ext4 rw,relatime,discard 0 0',
  'tmpfs /run tmpfs rw,nosuid,nodev,size=3247172k,nr_inodes=819200,mode=755 0 0',
  'tmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0',
  'tmpfs /run/user/1000 tmpfs rw,nosuid,nodev,relatime,size=1623584k,mode=700,uid=1000,gid=1000 0 0',
].join('\n');

test('tmpfsScratch picks the first candidate that is a tmpfs, and nothing else', () => {
  assert.strictEqual(tmpfsScratch(MOUNTS), '/run');
  assert.strictEqual(tmpfsScratch(MOUNTS.replace('tmpfs /run tmpfs', 'none /run ext4')), '/dev/shm');
  assert.strictEqual(tmpfsScratch('/dev/nvme0n1p1 / ext4 rw 0 0\n/dev/nvme0n1p1 /tmp ext4 rw 0 0'), null);
  assert.strictEqual(tmpfsScratch(''), null);
});

test('withScratch sets TMPDIR through env(1) after sudo -n, since sudo resets the environment', () => {
  assert.deepStrictEqual(withScratch(['-n', 'growpart', '/dev/nvme0n1', '1'], '/run'), ['-n', 'env', 'TMPDIR=/run', 'growpart', '/dev/nvme0n1', '1']);
  assert.deepStrictEqual(withScratch(['-n', 'resize2fs', '/dev/nvme0n1p1'], null), ['-n', 'resize2fs', '/dev/nvme0n1p1']);
});

test('isNoSpace reads the disk running out, in either spelling', () => {
  assert.ok(isNoSpace("mkdir: cannot create directory '/tmp/growpart.68050': No space left on device"));
  assert.ok(isNoSpace('ENOSPC: write failed'));
  assert.ok(!isNoSpace('FAILED: disk not found'));
  assert.ok(!isNoSpace(''));
});

// A root at 100%: a step that makes its temp dir anywhere but a tmpfs fails as growpart did on the box.
const fullRoot = (step) => (tmpdir) => (tmpdir === '/run' || tmpdir === '/dev/shm'
  ? step
  : { code: 2, stdout: 'FAILED: failed to make temp dir', stderr: `mkdir: cannot create directory '${tmpdir || '/tmp'}/growpart.68050': No space left on device` });
const DF_FULL = { stdout: `${DF_HEAD}/dev/root 154894020 154894020 0 100% /\n`, stderr: '' };

test('on a full root, growpart and resize2fs run with TMPDIR on the tmpfs and grow without freeing anything', async () => {
  let dfCalls = 0;
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: () => (++dfCalls === 1 ? DF_FULL : { stdout: `${DF_HEAD}/dev/root 311000000 154894020 156105980 50% /\n`, stderr: '' }),
    growpart: fullRoot({ stdout: 'CHANGED: partition=1', stderr: '' }),
    resize2fs: { stdout: '', stderr: '' },
  });
  const r = await growRootDisk(exec, { ...target, readMounts: () => MOUNTS });
  assert.deepStrictEqual(r, { ok: true, device: '/dev/nvme0n1p1', fstype: 'ext4', partition: 'grown', beforeGb: 148, afterGb: 297 });
  assert.deepStrictEqual(calls.filter(c => c.startsWith('sudo')), [
    'sudo -n env TMPDIR=/run growpart /dev/nvme0n1 1',
    'sudo -n env TMPDIR=/run resize2fs /dev/nvme0n1p1',
  ]);
});

test('with no tmpfs, a full root fails growpart as before, frees once, tries again, and says it ran out of space', async () => {
  const freed = [];
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: DF_FULL,
    growpart: fullRoot({ stdout: 'CHANGED', stderr: '' }),
  });
  const r = await growRootDisk(exec, { ...target, freeSpace: async () => { freed.push(1); return 'disk-cache trim: nothing to trim (no bound in ~/.bazelrc)'; } });
  assert.deepStrictEqual(r, {
    ok: false, noSpace: true, beforeGb: 148,
    error: "growpart: mkdir: cannot create directory '/tmp/growpart.68050': No space left on device",
    freed: 'disk-cache trim: nothing to trim (no bound in ~/.bazelrc)',
  });
  assert.strictEqual(freed.length, 1);
  assert.deepStrictEqual(calls.filter(c => c.startsWith('sudo')), ['sudo -n growpart /dev/nvme0n1 1', 'sudo -n growpart /dev/nvme0n1 1']);
});

test('a step that runs out of space is tried again once the trim has freed some, and the grow finishes', async () => {
  let space = false;
  const { exec, calls } = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: { stdout: `${DF_HEAD}/dev/root 154894020 1 1 100% /\n`, stderr: '' },
    growpart: { stdout: 'CHANGED', stderr: '' },
    resize2fs: () => (space ? { stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'resize2fs: No space left on device While trying to add group #1200' }),
  });
  const r = await growRootDisk(exec, { ...target, readMounts: () => MOUNTS, freeSpace: async () => { space = true; return 'disk-cache trim: done after about 12s'; } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.freed, 'disk-cache trim: done after about 12s');
  assert.deepStrictEqual(calls.filter(c => c.includes('resize2fs')), ['sudo -n env TMPDIR=/run resize2fs /dev/nvme0n1p1', 'sudo -n env TMPDIR=/run resize2fs /dev/nvme0n1p1']);
});

test('the trim runs at most once per ask, and a failure that is not about space frees nothing', async () => {
  let frees = 0;
  const noSpace = { code: 1, stdout: '', stderr: 'No space left on device' };
  const both = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: DF_FULL,
    growpart: (() => { let n = 0; return () => (++n === 1 ? noSpace : { stdout: 'CHANGED', stderr: '' }); })(),
    resize2fs: noSpace,
  });
  const r = await growRootDisk(both.exec, { ...target, readMounts: () => MOUNTS, freeSpace: async () => { frees++; return 'trimmed'; } });
  assert.strictEqual(frees, 1);
  assert.deepStrictEqual({ ok: r.ok, noSpace: r.noSpace, freed: r.freed }, { ok: false, noSpace: true, freed: 'trimmed' });
  assert.strictEqual(both.calls.filter(c => c.includes('resize2fs')).length, 1);

  const other = fakeExec({
    findmnt: { stdout: '/dev/nvme0n1p1 ext4\n', stderr: '' },
    df: DF_FULL,
    growpart: { code: 2, stdout: '', stderr: 'FAILED: disk not found' },
  });
  const r2 = await growRootDisk(other.exec, { ...target, readMounts: () => MOUNTS });
  assert.deepStrictEqual(r2, { ok: false, error: 'growpart: FAILED: disk not found', beforeGb: 148 });
});

test("freeDiskCache asks the checkout's termag-reconcile for a waited trim and says what it said", async () => {
  const seen = [];
  const exec = async (cmd, args, opts) => {
    seen.push({ cmd, args, timeout: opts.timeout });
    return { stdout: 'disk-cache trim: done after about 8s (journalctl --user -u termag-bazel-disk-trim)\n', stderr: '' };
  };
  assert.strictEqual(await freeDiskCache(exec), 'disk-cache trim: done after about 8s (journalctl --user -u termag-bazel-disk-trim)');
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].cmd.endsWith('/deploy/termag-reconcile'));
  assert.deepStrictEqual(seen[0].args, ['--trim-disk-cache', '--wait', '45']);
  assert.ok(seen[0].timeout > 45_000 && seen[0].timeout <= 120_000);
  const failed = async () => { throw Object.assign(new Error('exit'), { code: 2, stdout: '', stderr: 'unknown flag: --wait (try --help)' }); };
  assert.strictEqual(await freeDiskCache(failed), 'disk-cache trim exited 2: unknown flag: --wait (try --help)');
});
