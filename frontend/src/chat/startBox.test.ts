import { describe, expect, it, vi } from 'vitest';
import { listIsBehind, listNeedsReload, ownerOnlyText, paneChatShowsStartBox, startBoxError, startBoxOffer, startOwnBox, wakingText } from './startBox';
import type { Instance } from '../types';

const box = (status: Instance['status'], over: Partial<Instance> = {}) =>
  ({ id: 'b1', name: 'termag-18', kind: 'ec2', status, ec2InstanceId: 'i-1', ...over }) as Instance;

describe('startBoxOffer', () => {
  it('offers Start box on the caller\'s own stopped or hibernated box', () => {
    expect(startBoxOffer({ own: box('stopped') })).toEqual({ kind: 'start', boxId: 'b1', asleep: 'termag-18 is stopped.' });
    expect(startBoxOffer({ own: box('hibernated') })).toEqual({ kind: 'start', boxId: 'b1', asleep: 'termag-18 is hibernated.' });
  });

  it('says it is waking once it is on its way up', () => {
    expect(startBoxOffer({ own: box('starting') })).toEqual({ kind: 'waking', text: 'Waking termag-18…' });
    expect(startBoxOffer({ own: box('awaiting-agent') })).toEqual({ kind: 'waking', text: 'Waking termag-18…' });
  });

  it('offers nothing for a box that is up, going down, gone or not EC2', () => {
    for (const s of ['ready', 'stopping', 'hibernating', 'terminated', 'failed', 'quarantined'] as const) {
      expect(startBoxOffer({ own: box(s) }).kind).toBe('none');
    }
    expect(startBoxOffer({ own: box('stopped', { kind: 'external' }) }).kind).toBe('none');
    expect(startBoxOffer({ own: box('stopped', { ec2InstanceId: null }) }).kind).toBe('none');
  });

  it('says only the owner can start someone else\'s box', () => {
    // Not in the caller's (loaded) box list.
    expect(startBoxOffer({ own: null, status: 'stopped', ownerName: 'sam' })).toEqual({ kind: 'owner-only', text: 'Only sam can start this box.' });
    expect(startBoxOffer({ own: undefined, status: 'hibernated', collaborator: true })).toEqual({ kind: 'owner-only', text: 'Only its owner can start this box.' });
    // A collaborator never gets the button, even if a box of that id were listed.
    expect(startBoxOffer({ own: box('stopped'), status: 'stopped', collaborator: true, ownerName: 'sam' }).kind).toBe('owner-only');
  });

  it('believes the view over a box list that still says the box is up', () => {
    // The list polls only while a box settles, so a box that parked with the app open can still read `ready` there.
    expect(startBoxOffer({ own: box('ready'), status: 'stopped' })).toEqual({ kind: 'start', boxId: 'b1', asleep: 'termag-18 is stopped.' });
    expect(startBoxOffer({ own: box('ready'), status: 'hibernated' })).toEqual({ kind: 'start', boxId: 'b1', asleep: 'termag-18 is hibernated.' });
    // The list's newer word wins when it has moved on: waking, or going down.
    expect(startBoxOffer({ own: box('starting'), status: 'stopped' }).kind).toBe('waking');
    expect(startBoxOffer({ own: box('stopping'), status: 'stopped' }).kind).toBe('none');
    expect(listIsBehind(box('ready'), 'stopped')).toBe(true);
    expect(listIsBehind(box('ready'), 'stopping')).toBe(false);
    expect(listIsBehind(box('stopped'), 'stopped')).toBe(false);
    // A pane that saw it going down reads the list again too, without taking over the list's status.
    expect(listNeedsReload(box('ready'), 'stopping')).toBe(true);
    expect(listNeedsReload(box('ready'), 'hibernating')).toBe(true);
    expect(listNeedsReload(box('stopping'), 'stopping')).toBe(false);
    expect(startBoxOffer({ own: box('ready'), status: 'stopping' }).kind).toBe('none');
  });

  it('waits for the box list before guessing whose box it is', () => {
    expect(startBoxOffer({ own: undefined, status: 'stopped' }).kind).toBe('none');
  });

  it('says someone else\'s box is waking from the view\'s own status', () => {
    expect(startBoxOffer({ own: null, status: 'starting', boxName: 'termag-9' })).toEqual({ kind: 'waking', text: 'Waking termag-9…' });
  });
});

describe('copy', () => {
  it('names the box and the owner', () => {
    expect(wakingText(null)).toBe('Waking the box…');
    expect(ownerOnlyText('')).toBe('Only its owner can start this box.');
  });

  it('shows the route\'s refusal', () => {
    expect(startBoxError({ response: { data: { error: 'This box is being terminated automatically' } } })).toBe('This box is being terminated automatically');
    expect(startBoxError(new Error('network'))).toBe("Couldn't start the box. Try again.");
  });
});

describe('startOwnBox', () => {
  it('starts the box, shows it starting at once, then reloads', async () => {
    const order: string[] = [];
    const upsert = vi.fn((b: Instance) => { order.push(`upsert:${b.status}`); });
    await startOwnBox('b1', {
      start: async () => { order.push('start'); },
      upsert,
      reload: async () => { order.push('reload'); },
      current: () => box('stopped'),
    });
    expect(order).toEqual(['start', 'upsert:starting', 'reload']);
  });

  it('leaves the list alone and rejects when the start is refused', async () => {
    const upsert = vi.fn();
    const refusal = { response: { status: 409, data: { error: "Can't start a box that is ready" } } };
    await expect(startOwnBox('b1', { start: async () => { throw refusal; }, upsert, reload: async () => {}, current: () => box('stopped') })).rejects.toBe(refusal);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('takes a refusal for a box another start is already waking as waking', async () => {
    let now = box('stopped');
    const reload = vi.fn(async () => { now = box('starting'); });
    const refusal = { response: { status: 409, data: { error: "Can't start a box that is starting" } } };
    await expect(startOwnBox('b1', { start: async () => { throw refusal; }, upsert: vi.fn(), reload, current: () => now })).resolves.toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a status the list already moved past', async () => {
    const upsert = vi.fn();
    await startOwnBox('b1', { start: async () => {}, upsert, reload: async () => {}, current: () => box('ready') });
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('paneChatShowsStartBox (ChatView, Bugbot on #2379)', () => {
  it('shows on a parked box, and stays for a Claude pane while it wakes, so the notice says so', () => {
    expect(paneChatShowsStartBox('stopped', { claudePane: false, down: true })).toBe(true);
    expect(paneChatShowsStartBox('hibernated', { claudePane: true, down: true })).toBe(true);
    expect(paneChatShowsStartBox('starting', { claudePane: true, down: true })).toBe(true);
    expect(paneChatShowsStartBox('awaiting-agent', { claudePane: true, down: true })).toBe(true);
    // Another agent's status line already says it's waking; and a pane that's up needs nothing.
    expect(paneChatShowsStartBox('starting', { claudePane: false, down: true })).toBe(false);
    expect(paneChatShowsStartBox('starting', { claudePane: true, down: false })).toBe(false);
    expect(paneChatShowsStartBox('ready', { claudePane: true, down: true })).toBe(false);
    expect(paneChatShowsStartBox(null, { claudePane: true, down: true })).toBe(false);
  });
});
