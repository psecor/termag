import { describe, expect, it } from 'vitest';
import { agentSelfHeals, diskFullHint, diskFullSteps, diskFullText, LOW_DISK_FIXES_AT, updateFailedAtFetch } from './boxDiskFull';
import { reportDiskNote } from './boxUpdateReport';
import { fullDiskWarning } from './boxUpdate';

const OLD = new Date('2026-11-12T10:00:00Z');
const NEW = new Date(LOW_DISK_FIXES_AT);
const FAILED_FETCH = 'pull=fetch-failed reconcile=clean deps=unchanged agent=unchanged';

describe('agentSelfHeals', () => {
  it('is true from the last agent-side disk-full fix on, false before it, null when the agent did not say', () => {
    expect(agentSelfHeals(NEW)).toBe(true);
    expect(agentSelfHeals(new Date(LOW_DISK_FIXES_AT - 1000))).toBe(false);
    expect(agentSelfHeals(OLD)).toBe(false);
    expect(agentSelfHeals(null)).toBeNull();
    expect(agentSelfHeals(undefined)).toBeNull();
  });
});

describe('updateFailedAtFetch', () => {
  it("reads the old script's tokens: a failed run whose pull is fetch-failed", () => {
    expect(updateFailedAtFetch('failed', FAILED_FETCH)).toBe(true);
    expect(updateFailedAtFetch('failed', 'pull=current reconcile=failed deps=unchanged agent=unchanged')).toBe(false);
    expect(updateFailedAtFetch('updated', 'pull=pulled:3 reconcile=clean deps=installed agent=restarted')).toBe(false);
    expect(updateFailedAtFetch(null, null)).toBe(false);
  });
});

describe('diskFullHint', () => {
  it('is null below the threshold or without a sample, whatever the update said', () => {
    expect(diskFullHint({ name: 'b', diskUsedPct: 97, diskGiB: 150, lastUpdateOutcome: 'failed', lastUpdateDetail: FAILED_FETCH, agentCommitAt: OLD })).toBeNull();
    expect(diskFullHint({ name: 'b', diskUsedPct: null, diskGiB: 150, lastUpdateOutcome: 'failed', lastUpdateDetail: FAILED_FETCH })).toBeNull();
  });

  it('a pre-11-20 box at 100%: free space by hand, grow, then update, in that order', () => {
    const h = diskFullHint({ name: 'webapp', diskUsedPct: 100, diskGiB: 150, lastUpdateOutcome: 'failed', lastUpdateDetail: FAILED_FETCH, agentCommitAt: OLD })!;
    expect(h).toMatchObject({ usedPct: 100, updateFailed: true, growUnfinished: false, selfHeals: false });
    expect(h.summary).toMatch(/predates the low-disk fixes/);
    expect(h.steps).toHaveLength(3);
    expect(h.steps[0]).toContain('`sudo journalctl --vacuum-size=100M`');
    expect(h.steps[0]).toContain('`rm -rf ~/.cache/bazel-disk`');
    expect(h.steps[1]).toContain('`termag box resize webapp --disk <GB>`');
    expect(h.steps[2]).toContain('`termag box update webapp`');
  });

  it('an unfinished grow is finished at its own size, which EBS does not count', () => {
    const h = diskFullHint({ name: 'webapp', diskUsedPct: 100, diskGiB: 300, agentCommitAt: OLD, diskGrow: { state: 'unfinished', toGb: 300, error: 'x' } })!;
    expect(h.growUnfinished).toBe(true);
    expect(h.summary).toMatch(/file system couldn't follow/);
    expect(h.steps[1]).toContain('`termag box resize webapp --disk 300`');
  });

  it('an agent that did not say its commit date reads as old', () => {
    expect(diskFullHint({ name: 'b', diskUsedPct: 99, diskGiB: 120 })!.steps).toHaveLength(3);
  });

  it('a current box needs only the grow: its agent trims on the way', () => {
    const h = diskFullHint({ name: 'b', diskUsedPct: 100, diskGiB: 120, agentCommitAt: NEW })!;
    expect(h.selfHeals).toBe(true);
    expect(h.steps).toEqual([expect.stringContaining('`termag box resize b --disk <GB>`')]);
  });
});

describe('diskFullHint where a grow cannot help', () => {
  it('a host termag does not run: only free space, no resize and no update it would refuse', () => {
    const h = diskFullHint({ name: 'h', kind: 'host', ec2InstanceId: null, diskUsedPct: 99, diskGiB: null, agentCommitAt: OLD })!;
    expect(h.summary).toMatch(/termag doesn't run this host/);
    expect(h.steps).toEqual([expect.stringContaining('`sudo journalctl --vacuum-size=100M`')]);
    expect(h.steps.join('\n')).not.toMatch(/box resize|box update/);
    // termag ssh reaches only EC2 boxes (over SSM), so a host isn't offered it.
    expect(h.steps[0]).not.toContain('termag ssh');
  });

  it('an EC2 box already at the 300 GB cap is not told to grow larger', () => {
    const current = diskFullHint({ name: 'b', kind: 'ec2', ec2InstanceId: 'i-1', diskUsedPct: 100, diskGiB: 300, agentCommitAt: NEW })!;
    expect(current.summary).toMatch(/already 300 GB, the largest/);
    expect(current.steps).toEqual([expect.stringContaining('`sudo journalctl --vacuum-size=100M`')]);
    const old = diskFullHint({ name: 'b', kind: 'ec2', ec2InstanceId: 'i-1', diskUsedPct: 100, diskGiB: 300, agentCommitAt: OLD })!;
    expect(old.steps).toHaveLength(2);
    expect(old.steps[1]).toContain('`termag box update b`');
    expect(old.steps.join('\n')).not.toMatch(/box resize/);
    // Nor does its summary talk of a grow it can't have.
    expect(old.summary).toMatch(/already 300 GB, the largest a box can ask for, and its agent predates the low-disk fixes/);
    expect(old.summary).not.toMatch(/disk grows/);
  });
});

describe('diskFullText', () => {
  it('numbers the steps under the summary', () => {
    const text = diskFullText(diskFullHint({ name: 'b', diskUsedPct: 100, diskGiB: 120, agentCommitAt: OLD })!);
    expect(text.split('\n')).toHaveLength(4);
    expect(text).toMatch(/\n {2}1\. on the box/);
    expect(text).toMatch(/\n {2}3\. on your laptop: `termag box update b`/);
  });

  it('diskFullSteps without a known size says how to find it', () => {
    expect(diskFullSteps('b', null, false)[1]).toContain('larger than now, or the same size when');
  });
});

describe('reportDiskNote (the report journal line)', () => {
  const report = { outcome: 'failed' as const, pull: 'fetch-failed', reconcile: 'clean', deps: 'unchanged', agent: 'unchanged' };

  it('says disk-full for a failed fetch on a full box', () => {
    expect(reportDiskNote(report, 100)).toMatch(/^ diskUsed=100% disk-full: /);
  });

  it('only the reading otherwise, and nothing without one', () => {
    expect(reportDiskNote(report, 60)).toBe(' diskUsed=60%');
    expect(reportDiskNote({ ...report, outcome: 'updated', pull: 'pulled:3' }, 100)).toBe(' diskUsed=100%');
    expect(reportDiskNote(report, null)).toBe('');
  });
});

describe("fullDiskWarning (termag box update's answer)", () => {
  it('warns, with the commands, when the box is full and its agent is old', () => {
    const w = fullDiskWarning({ name: 'b', diskUsedPct: 100, diskGiB: 120 }, OLD);
    expect(w).toMatch(/^This run will likely fail: b's disk is 100% full/);
    expect(w).toContain('`sudo journalctl --vacuum-size=100M`');
  });

  it('says nothing for a current agent or a box with room', () => {
    expect(fullDiskWarning({ name: 'b', diskUsedPct: 100, diskGiB: 120 }, NEW)).toBe('');
    expect(fullDiskWarning({ name: 'b', diskUsedPct: 40, diskGiB: 120 }, OLD)).toBe('');
    expect(fullDiskWarning({ name: 'b' }, OLD)).toBe('');
  });
});
