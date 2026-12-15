import { describe, expect, it } from 'vitest';
import { diskHygieneDetail, diskHygieneLine, parseDiskHygieneReport } from './boxDiskHygiene';

// What deploy/termag-bazel-hygiene posts (its test checks the same shape).
const body = {
  event: 'disk-hygiene', tier: 'hygiene', trigger: 'timer', usedPctBefore: 70, stopped: 'none',
  outputBasesRemoved: 2, repoEntriesRemoved: 120, outputBasesMiB: 6000, bakedBaseMiB: 7100, repoContentsMiB: 900,
  usedPctAfter: 61, freeBeforeMiB: 40000, freeAfterMiB: 54000,
};
type Ok = Exclude<ReturnType<typeof parseDiskHygieneReport>, { error: string }>;

describe('parseDiskHygieneReport', () => {
  it('takes the tier, the trigger, the use and what each store freed', () => {
    const r = parseDiskHygieneReport(body) as Ok;
    expect(r).toEqual({
      tier: 'hygiene', trigger: 'timer', stopped: 'none', usedPctBefore: 70, usedPctAfter: 61, freeBeforeMiB: 40000, freeAfterMiB: 54000,
      outputBasesRemoved: 2, repoEntriesRemoved: 120, outputBasesMiB: 6000, bakedBaseMiB: 7100, repoContentsMiB: 900,
    });
    expect(diskHygieneDetail(r)).toMatchObject({ tier: 'hygiene', trigger: 'timer', freedMiB: 14000, usedPctAfter: 61 });
    expect(diskHygieneLine(r)).toBe('hygiene tier (timer): 70% → 61%, freed 14000 MiB (bases 2, contents entries 120)');
  });
  it('drops a malformed number and an unknown stop, never refusing the run for them', () => {
    const r = parseDiskHygieneReport({ ...body, usedPctAfter: 140, outputBasesMiB: -3, repoContentsMiB: '9', stopped: 'tired' }) as Ok;
    expect(r).toMatchObject({ usedPctAfter: null, outputBasesMiB: 0, repoContentsMiB: 0, stopped: 'none' });
    const d = diskHygieneDetail(r);
    expect(d).not.toHaveProperty('usedPctAfter');
    expect(diskHygieneLine({ ...r, stopped: 'budget' })).toContain('→ ?, freed 7100 MiB (bases 2, contents entries 120), stopped: budget');
  });
  it("refuses anything that is not the script's vocabulary", () => {
    expect(parseDiskHygieneReport({ ...body, event: 'box-update' })).toHaveProperty('error');
    expect(parseDiskHygieneReport({ ...body, tier: 'deep clean' })).toHaveProperty('error');
    expect(parseDiskHygieneReport({ ...body, trigger: 'cron' })).toHaveProperty('error');
    expect(parseDiskHygieneReport({ ...body, usedPctBefore: undefined })).toHaveProperty('error');
    expect(parseDiskHygieneReport(null)).toHaveProperty('error');
  });
});
