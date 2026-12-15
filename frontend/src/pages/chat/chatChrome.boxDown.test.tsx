// @vitest-environment jsdom
// The phone's Sessions badge (chatChrome.tsx useNeedsYouCount) for a box that is down (chatChrome.needsYou.test.tsx has the rest): under the
// redesign, a session whose box is down is Not running there, so what its open chat says of that box doesn't count.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxRow } from '../../mobile/inbox';
import { chatLiveKey } from '../../chat/chatLiveStatus';

const state = vi.hoisted(() => ({
  redesign: true,
  boxes: [] as unknown[],
  rows: [] as unknown[],
  live: new Map<string, { tone: string; text: string; preview: string | null }>(),
}));
vi.mock('../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../flags')>();
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === 'user-projects-enabled' ? state.redesign as T : fallback) };
});
vi.mock('../../services/boxFeed', () => ({ boxFeed: { subscribe: () => () => {}, getSnapshot: () => state.boxes } }));
vi.mock('./reviewsData', () => ({ useYourCallReviews: () => new Set<string>() }));
vi.mock('./simpleData', () => ({
  useSimpleDataIfAny: () => ({ rows: state.rows, live: state.live, setupOf: new Map(), unseen: new Set() }),
}));

import { useNeedsYouCount } from './chatChrome';

const row = (over: Partial<InboxRow> = {}) => ({
  key: 'p|main', projectId: 'p', projectName: 'p', workstream: 'main', owner: 'ada', shared: false, instanceId: 'box-p',
  status: 'idle', waitingReason: null, band: 'other', ring: null, review: null, message: null, ...over,
}) as InboxRow;

let root: Root;
let host: HTMLDivElement;
let count = -1;
function Probe() { count = useNeedsYouCount(); return null; }
const show = () => act(() => root.render(<Probe />));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.redesign = true;
  state.boxes = [{ id: 'box-p', name: 'termag-7', kind: 'ec2', status: 'stopped', ec2InstanceId: 'i-7' }];
  state.rows = [row()];
  state.live = new Map([[chatLiveKey('p', 'main'), { tone: 'error', text: "Needs you · The box's agent is offline", preview: null }]]);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('useNeedsYouCount', () => {
  it("doesn't count an open chat on a box that's down saying it can't reach the box, as the sidebar doesn't list it there", () => {
    show();
    expect(count).toBe(0);
  });

  it('still counts a session that waits on you on that box, and the offline error once the box is up', () => {
    state.rows = [row({ status: 'waiting', waitingReason: 'approval', band: 'attention' })];
    show();
    expect(count).toBe(1);
    state.rows = [row()];
    state.boxes = [{ id: 'box-p', name: 'termag-7', kind: 'ec2', status: 'ready', ec2InstanceId: 'i-7' }];
    show();
    expect(count).toBe(1);
  });

  it('counts as before with the redesign off', () => {
    state.redesign = false;
    show();
    expect(count).toBe(1);
  });
});
