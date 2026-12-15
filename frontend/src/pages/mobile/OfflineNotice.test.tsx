// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '../../types';

const mocks = vi.hoisted(() => {
  let boxes: Instance[] = [];
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach(l => l());
  return {
    set(next: Instance[]) { boxes = next; emit(); },
    feed: {
      subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
      getSnapshot: () => boxes,
      hasLoaded: () => true,
      upsert: vi.fn((b: Instance) => { boxes = boxes.map(x => (x.id === b.id ? b : x)); emit(); }),
      reload: vi.fn(async () => {}),
    },
    start: vi.fn(async (_id: string) => ({ ok: true, status: 'starting' })),
  };
});
vi.mock('../../services/boxFeed', () => ({ boxFeed: mocks.feed }));
vi.mock('../../services/api', () => ({ instancesApi: { start: mocks.start } }));

import { BEHIND_RELOAD_MS, OfflineNotice, OfflineStartBox } from './OfflineNotice';

const box = (status: Instance['status']) => ({ id: 'b1', name: 'termag-18', kind: 'ec2', status, ec2InstanceId: 'i-1' }) as Instance;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.start.mockClear();
  mocks.feed.reload.mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const render = (el: React.ReactElement) => act(() => root.render(el));
const text = () => host.textContent ?? '';
const startButton = () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Start box');
// The box as the list has it now, as Conversation reads it.
const Live = () => <OfflineStartBox box={mocks.feed.getSnapshot()[0] ?? null} />;

describe('OfflineStartBox', () => {
  it('offers Start box on the caller\'s own stopped box, then gives way once it is waking', async () => {
    mocks.set([box('stopped')]);
    render(<Live />);
    expect(text()).toContain('termag-18 is stopped.');
    await act(async () => { startButton()!.click(); });
    expect(mocks.start).toHaveBeenCalledWith('b1');
    render(<Live />);
    expect(startButton()).toBeUndefined();
  });

  it('reads the box list again while it still says the box is up, and offers the start once it says stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mocks.set([box('ready')]);
    render(<Live />);
    expect(mocks.feed.reload).toHaveBeenCalledTimes(1);
    expect(startButton()).toBeUndefined();
    act(() => { vi.advanceTimersByTime(BEHIND_RELOAD_MS); });
    expect(mocks.feed.reload).toHaveBeenCalledTimes(2);
    // The idle stop parked it; the list catches up.
    act(() => mocks.set([box('stopped')]));
    render(<Live />);
    expect(startButton()).toBeTruthy();
    act(() => { vi.advanceTimersByTime(BEHIND_RELOAD_MS * 3); });
    expect(mocks.feed.reload).toHaveBeenCalledTimes(2);
  });

  it('hands over to the notice\'s waking line once the start lands, as Conversation draws them', async () => {
    mocks.set([box('stopped')]);
    const Both = () => {
      const b = mocks.feed.getSnapshot()[0] ?? null;
      return <><OfflineNotice box={b} /><OfflineStartBox box={b} /></>;
    };
    render(<Both />);
    expect(text()).toContain("The box's agent is offline.");
    await act(async () => { startButton()!.click(); });
    // StartBoxNotice's start marks the box starting in the list (startOwnBox), which both read.
    render(<Both />);
    expect(text()).toContain('Waking termag-18… Showing the last capture.');
    expect(startButton()).toBeUndefined();
  });

  it('never reads the list again for a self-managed host, which termag never starts', () => {
    mocks.set([{ ...box('ready'), kind: 'external', ec2InstanceId: null } as unknown as Instance]);
    render(<Live />);
    expect(mocks.feed.reload).not.toHaveBeenCalled();
    expect(startButton()).toBeUndefined();
  });

  it('draws nothing for a box on its way up or someone else\'s', () => {
    render(<OfflineStartBox box={box('starting')} />);
    expect(text()).toBe('');
    render(<OfflineStartBox box={null} />);
    expect(text()).toBe('');
    expect(mocks.feed.reload).not.toHaveBeenCalled();
  });
});

describe('OfflineNotice', () => {
  it('says the agent is offline, or that the box is waking', () => {
    render(<OfflineNotice box={box('stopped')} />);
    expect(text()).toBe("The box's agent is offline. Showing the last capture.");
    render(<OfflineNotice box={box('awaiting-agent')} />);
    expect(text()).toBe('Waking termag-18… Showing the last capture.');
    render(<OfflineNotice box={null} />);
    expect(text()).toBe("The box's agent is offline. Showing the last capture.");
  });
});
