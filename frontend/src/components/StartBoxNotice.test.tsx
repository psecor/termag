// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '../types';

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
vi.mock('../services/boxFeed', () => ({ boxFeed: mocks.feed }));
vi.mock('../services/api', () => ({ instancesApi: { start: mocks.start } }));

import { StartBoxNotice } from './StartBoxNotice';

const box = (status: Instance['status']) => ({ id: 'b1', name: 'termag-18', kind: 'ec2', status, ec2InstanceId: 'i-1' }) as Instance;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.start.mockClear(); mocks.feed.upsert.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (el: React.ReactElement) => act(() => root.render(el));
const text = () => host.textContent ?? '';
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name) as HTMLButtonElement | undefined;

describe('StartBoxNotice', () => {
  it('starts the owner\'s stopped box, then says it is waking', async () => {
    mocks.set([box('stopped')]);
    render(<StartBoxNotice instanceId="b1" />);
    expect(text()).toContain('termag-18 is stopped.');
    await act(async () => { button('Start box')!.click(); });
    expect(mocks.start).toHaveBeenCalledWith('b1');
    expect(text()).toBe('Waking termag-18…');
    expect(host.querySelector('button')).toBeNull();
  });

  it('shows the route\'s refusal beside the button', async () => {
    mocks.set([box('stopped')]);
    mocks.start.mockRejectedValueOnce({ response: { status: 409, data: { error: 'This box is being terminated automatically' } } });
    render(<StartBoxNotice instanceId="b1" />);
    await act(async () => { button('Start box')!.click(); });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('This box is being terminated automatically');
    expect(button('Start box')).toBeTruthy();
  });

  it('tells a non-owner whose box it is', () => {
    mocks.set([]);
    render(<StartBoxNotice instanceId="b2" status="stopped" ownerName="sam" collaborator />);
    expect(text()).toBe('Only sam can start this box.');
    expect(host.querySelector('button')).toBeNull();
  });

  it('offers the start when the pane saw it parked but the box list still says ready, and reloads the list', () => {
    mocks.feed.reload.mockClear();
    mocks.set([box('ready')]);
    render(<StartBoxNotice instanceId="b1" status="stopped" fallback={<span>old words</span>} />);
    expect(text()).toContain('termag-18 is stopped.');
    expect(button('Start box')).toBeTruthy();
    expect(mocks.feed.reload).toHaveBeenCalled();
  });

  it('reads the box list again for a pane that saw it stopping while the list still says ready', () => {
    mocks.feed.reload.mockClear();
    mocks.set([box('ready')]);
    render(<StartBoxNotice instanceId="b1" status="stopping" fallback={<span>This box is stopping.</span>} />);
    expect(text()).toBe('This box is stopping.');
    expect(mocks.feed.reload).toHaveBeenCalled();
  });

  it('wears termag\'s LaunchPad theme', () => {
    mocks.set([box('stopped')]);
    render(<StartBoxNotice instanceId="b1" />);
    expect(host.querySelector('.start-box-notice')!.classList.contains('lp-theme')).toBe(true);
  });

  it('draws the view\'s own words when there is nothing to offer', () => {
    mocks.set([box('stopping')]);
    render(<StartBoxNotice instanceId="b1" status="stopping" fallback={<span>This box is stopping.</span>} />);
    expect(text()).toBe('This box is stopping.');
  });
});
