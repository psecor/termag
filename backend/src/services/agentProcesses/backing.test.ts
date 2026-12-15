import { describe, expect, it } from 'vitest';
import { cloneTrusted, hiddenAutomationRow, noCheckoutMessage } from './backing';
import { liveSchedule } from '../automations/triggerStore';

describe("a process's hidden automation", () => {
  it('holds the never-schedule and UTC, never null: an older orchestrator reads both columns as required strings', () => {
    const row = hiddenAutomationRow({ createdById: 'u1' }, 'p1');
    expect(row.schedule).toEqual(expect.any(String));
    expect(row.timezone).toEqual(expect.any(String));
    // And new code reads it as no schedule.
    expect(liveSchedule(row.schedule)).toBeNull();
    expect(row).toMatchObject({ kind: 'process', keepRuns: 0, notifySlack: false, healthAlerts: false });
  });

  it('says who has no checkout of what', () => {
    expect(noCheckoutMessage('zane', 'shop')).toBe('zane has no checkout of shop on a live box');
  });
});

describe('clone trust (cloneTrusted)', () => {
  const clone = { repoUrl: 'https://github.com/x/shop', instanceId: 'box1' };
  const co = (over: Partial<{ layout: string; repoUrl: string | null; instanceId: string | null; chatTrustedAt: Date | null }> = {}) => ({ layout: 'repo', repoUrl: 'https://github.com/x/shop', instanceId: 'box1', chatTrustedAt: new Date(), ...over });
  const rows: [string, Parameters<typeof cloneTrusted>[0], Parameters<typeof cloneTrusted>[1], boolean][] = [
    ['a trusted checkout of its repository on its box', clone, [co()], true],
    ['only an untrusted one', clone, [co({ chatTrustedAt: null })], false],
    ['no checkout at all', clone, [], false],
    ['a trusted one of another repository', clone, [co({ repoUrl: 'https://github.com/x/other' })], false],
    ['a trusted one on another box', clone, [co({ instanceId: 'box2' })], false],
    ['a trusted multi-repo checkout on its box', clone, [co({ layout: 'workspace', repoUrl: null })], false],
    ['the same repository by another spelling', clone, [co({ repoUrl: 'https://GitHub.com/x/shop.git/' })], true],
    ['an untrusted newest beside a trusted older one', clone, [co({ chatTrustedAt: null }), co()], true],
    ['a clone with no repository', { repoUrl: null, instanceId: 'box1' }, [co()], false],
    ['a clone with no box', { repoUrl: clone.repoUrl, instanceId: null }, [co({ instanceId: null })], false],
  ];
  for (const [name, c, checkouts, trusted] of rows) it(`${name}: ${trusted ? 'trusted' : 'read-only'}`, () => expect(cloneTrusted(c, checkouts)).toBe(trusted));
});
