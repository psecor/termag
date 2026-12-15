import { describe, expect, it } from 'vitest';
import { START_GRACE_MS, boxLine, boxNote, boxState, shownStatus } from './boxRows';

describe('boxState', () => {
  it('offers Start for a stopped or sleeping box, Keep running only when termag will park it', () => {
    expect(boxState({ status: 'stopped' })).toEqual({ label: 'Stopped', tone: 'dim', action: 'start' });
    expect(boxState({ status: 'hibernated' }).action).toBe('start');
    expect(boxState({ status: 'ready' })).toEqual({ label: 'Running', tone: 'ok', action: null });
    // A park time alone isn't a warning; Keep running comes with the warning, as in Lab.
    expect(boxState({ status: 'ready', lifecycle: { parkAt: '2026-11-24T02:00:00Z' } as never }).action).toBeNull();
  });
  it('offers nothing while it is changing, failed or held', () => {
    for (const s of ['starting', 'provisioning', 'stopping', 'hibernating', 'failed', 'quarantined'] as const) {
      expect(boxState({ status: s }).action, s).toBeNull();
    }
    expect(boxState({ status: 'quarantined' }).tone).toBe('bad');
  });
});

describe('boxLine', () => {
  it('says the size, the disk and the projects on it', () => {
    expect(boxLine({ instanceType: 'm7i.2xlarge', diskGiB: 200, projects: [{ id: '1', name: 'termag' }, { id: '2', name: 'webapp' }] }))
      .toBe('m7i.2xlarge · 200 GB disk · termag, webapp');
    expect(boxLine({ size: 'large', projects: [1, 2, 3, 4, 5].map(i => ({ id: String(i), name: `p${i}` })) }))
      .toBe('large · p1, p2, p3 and 2 more');
    expect(boxLine({ _count: { projects: 0 } })).toBe('No projects');
    // The list's own fields: managedProjects' names, and a count when it names fewer.
    expect(boxLine({ managedProjects: [{ id: '1', name: 'termag', label: 'termag' }], _count: { projects: 3 } })).toBe('termag and 2 more');
    expect(boxLine({ _count: { projects: 2 } })).toBe('2 projects');
  });
});

describe('shownStatus', () => {
  it('keeps a box started from here as starting while the list still says stopped, for a while', () => {
    const now = 1_000_000;
    expect(shownStatus({ status: 'stopped' }, now - 10_000, now)).toBe('starting');
    expect(shownStatus({ status: 'hibernated' }, now - 10_000, now)).toBe('starting');
    expect(shownStatus({ status: 'ready' }, now - 10_000, now)).toBe('ready');
    expect(shownStatus({ status: 'stopped' }, now - START_GRACE_MS - 1, now)).toBe('stopped');
    expect(shownStatus({ status: 'stopped' }, undefined, now)).toBe('stopped');
  });
});

describe('boxNote', () => {
  it('leads with "Due to stop now" once the promised time has passed', () => {
    const lifecycle = { parkAt: '2026-11-23T20:00:00Z', warnedAt: '2026-11-23T19:00:00Z', parkAction: 'stop', idleLimitHours: 4, idleLimitSource: 'own', note: null, warning: null } as never;
    expect(boxNote({ status: 'ready', lifecycle }, Date.parse('2026-11-23T21:00:00Z'))).toMatch(/^Due to stop now\. /);
    expect(boxNote({ status: 'ready', lifecycle }, Date.parse('2026-11-23T19:30:00Z'))).not.toMatch(/^Due to/);
  });
});
