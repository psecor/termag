import { describe, it, expect } from 'vitest';
import type { Instance } from '../types';
import { boxHint, boxLabel, createsOn, phoneBoxes, pickDefaultBox, usableBoxes } from './newProject';

const box = (id: string, status: Instance['status'], projects?: number): Instance =>
  ({ id, name: id, kind: 'ec2', ec2InstanceId: `i-${id}`, status, createdAt: '2026-10-01T00:00:00Z', _count: projects == null ? undefined : { projects } });

describe('newProject helpers', () => {
  const boxes = [box('stopped', 'stopped'), box('busy', 'ready', 5), box('warm', 'warm'), box('quiet', 'ready', 1), box('dead', 'terminated')];

  it('keeps only usable boxes', () => {
    expect(usableBoxes(boxes).map(b => b.id)).toEqual(['busy', 'warm', 'quiet']);
  });

  it('preselects the ready box with the fewest projects, else the first usable', () => {
    expect(pickDefaultBox(boxes)?.id).toBe('quiet');
    expect(pickDefaultBox([box('a', 'warming'), box('b', 'provisioning')])?.id).toBe('a');
    expect(pickDefaultBox([box('a', 'stopped')])).toBeNull();
  });

  it('labels a box with its status and project count', () => {
    expect(boxLabel(box('b1', 'awaiting-agent'))).toBe('b1 · awaiting agent');
    expect(boxLabel(box('b1', 'ready', 1))).toBe('b1 · ready · 1 project');
    expect(boxLabel(box('b1', 'ready', 3))).toBe('b1 · ready · 3 projects');
    expect(boxLabel(box('b1', 'stopped'))).toBe('b1 · asleep (stopped)');
    expect(boxLabel(box('b1', 'hibernated', 2))).toBe('b1 · asleep (hibernated) · 2 projects');
  });
});

describe('parked boxes on the phone (box-wake-on-action-enabled)', () => {
  const external: Instance = { ...box('mac', 'stopped'), kind: 'external', ec2InstanceId: undefined };
  const boxes = [box('asleep', 'stopped'), box('up', 'ready'), box('down', 'hibernating'), box('gone', 'terminated'), external];

  it('lists your parked EC2 boxes after the usable ones, only with the flag', () => {
    expect(phoneBoxes(boxes, false).map(b => b.id)).toEqual(['up']);
    expect(phoneBoxes(boxes, true).map(b => b.id)).toEqual(['up', 'asleep', 'down']);
  });

  it('preselects a parked box only when nothing is up', () => {
    expect(pickDefaultBox(boxes, true)?.id).toBe('up');
    expect(pickDefaultBox([box('asleep', 'stopped')], true)?.id).toBe('asleep');
    expect(pickDefaultBox([box('asleep', 'stopped')], false)).toBeNull();
    expect(pickDefaultBox([external], true)).toBeNull();
  });

  it('creates on a ready box always, and on a starting or parked one with the flag', () => {
    expect(createsOn(box('a', 'ready'), false)).toBe(true);
    for (const s of ['starting', 'stopped', 'hibernated', 'stopping', 'hibernating', 'provisioning', 'awaiting-agent'] as const) {
      expect(createsOn(box('a', s), false)).toBe(false);
      expect(createsOn(box('a', s), true)).toBe(true);
    }
    expect(createsOn(box('a', 'terminated'), true)).toBe(false);
    expect(createsOn(box('a', 'warming'), true)).toBe(false);
    expect(createsOn(external, true)).toBe(false);
    expect(createsOn(null, true)).toBe(false);
  });

  it('says what Create does on a box that is not ready', () => {
    expect(boxHint(box('a', 'ready'), true)).toBeNull();
    expect(boxHint(box('a', 'stopped'), true)).toBe('a is asleep. Create wakes it, and the session opens while it starts.');
    expect(boxHint(box('a', 'starting'), true)).toBe('a is starting. Create opens the session now, and it waits for the box.');
    expect(boxHint(box('a', 'starting'), false)).toBe('This box is starting; Create enables when it is ready.');
    expect(boxHint(box('a', 'awaiting-agent'), false)).toBe('This box is awaiting agent; Create enables when it is ready.');
    expect(boxHint(box('a', 'hibernated'), true, 'automation')).toBe("a is asleep. Create wakes it, and the automation is set up once it's up.");
    expect(boxHint(box('a', 'starting'), true, 'automation')).toBe("a is starting. Create makes the automation now, and it's set up once the box is up.");
    expect(boxHint(box('a', 'stopped'), false, 'automation')).toBe('This box is stopped; Create enables when it is ready.');
  });
});
