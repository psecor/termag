// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_BASELINE_SAMPLE_MS,
  SLOW_SIDEBAR_FRAME_MS,
  shouldRecordSidebarFrame,
  sidebarCountBucket,
  sidebarFrameAttributes,
  useSidebarFrameTelemetry,
  type SidebarFrameContext,
} from './sidebarPerformance';

const mocks = vi.hoisted(() => ({ recordUiMetric: vi.fn() }));
vi.mock('../observability', () => ({ recordUiMetric: mocks.recordUiMetric }));

const context = (over: Partial<SidebarFrameContext> = {}): SidebarFrameContext => ({
  chats: 0,
  openTabs: 0,
  view: 'tabs',
  groupBy: 'space',
  density: 'compact',
  collapsed: false,
  hidden: false,
  showFiles: true,
  showIdle: true,
  redesigned: false,
  ...over,
});

describe('sidebarCountBucket', () => {
  it.each([
    [0, '0'], [1, '1-9'], [9, '1-9'], [10, '10-24'], [24, '10-24'],
    [25, '25-49'], [49, '25-49'], [50, '50-99'], [99, '50-99'],
    [100, '100-249'], [249, '100-249'], [250, '250+'], [10_000, '250+'],
  ])('buckets %i chats as %s', (count, bucket) => {
    expect(sidebarCountBucket(count)).toBe(bucket);
  });

  it('never makes a metric attribute out of a bad count', () => {
    expect(sidebarCountBucket(Number.NaN)).toBe('0');
    expect(sidebarCountBucket(-4)).toBe('0');
    expect(sidebarCountBucket(12.9)).toBe('10-24');
  });
});

describe('sidebarFrameAttributes', () => {
  it('keeps the view options and buckets, not raw counts', () => {
    const attrs = sidebarFrameAttributes(context({
      chats: 120, openTabs: 8, view: 'projects', groupBy: 'project', density: 'standard',
      collapsed: true, hidden: true, showFiles: false, showIdle: false, redesigned: true,
    }));
    expect(attrs).toEqual({
      'termag.sidebar.chats_bucket': '100-249',
      'termag.sidebar.open_tabs_bucket': '1-9',
      'termag.sidebar.view': 'projects',
      'termag.sidebar.group_by': 'project',
      'termag.sidebar.density': 'standard',
      'termag.sidebar.collapsed': true,
      'termag.sidebar.hidden': true,
      'termag.sidebar.show_files': false,
      'termag.sidebar.show_idle': false,
      'termag.sidebar.redesigned': true,
    });
    expect(attrs).not.toHaveProperty('termag.sidebar.chats');
    expect(attrs).not.toHaveProperty('termag.sidebar.open_tabs');
  });
});

describe('shouldRecordSidebarFrame', () => {
  it('always records a frame a person can feel', () => {
    expect(shouldRecordSidebarFrame(SLOW_SIDEBAR_FRAME_MS, 0)).toBe(true);
    expect(shouldRecordSidebarFrame(500, 0)).toBe(true);
  });

  it('samples ordinary frames once per baseline interval', () => {
    expect(shouldRecordSidebarFrame(SLOW_SIDEBAR_FRAME_MS - 1, SIDEBAR_BASELINE_SAMPLE_MS - 1)).toBe(false);
    expect(shouldRecordSidebarFrame(0, SIDEBAR_BASELINE_SAMPLE_MS)).toBe(true);
  });
});

describe('useSidebarFrameTelemetry', () => {
  let root: Root;
  let host: HTMLDivElement;
  let now: number;
  let frames: FrameRequestCallback[];
  let realRaf: typeof window.requestAnimationFrame;
  let hidden: boolean;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.recordUiMetric.mockClear();
    now = 0;
    frames = [];
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    realRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }) as typeof window.requestAnimationFrame;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.requestAnimationFrame = realRaf;
    vi.restoreAllMocks();
    delete (document as { hidden?: boolean }).hidden;
    delete (document as { visibilityState?: string }).visibilityState;
  });

  function setHidden(value: boolean) {
    hidden = value;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }

  function Probe({ value }: { value: SidebarFrameContext }) {
    useSidebarFrameTelemetry(value);
    return null;
  }

  function render(value: SidebarFrameContext) {
    act(() => root.render(<Probe value={value} />));
  }

  function nextFrame(at: number) {
    const pending = frames;
    frames = [];
    act(() => { for (const frame of pending) frame(at); });
  }

  // The measurement runs at the start of the frame AFTER the one that paints the
  // commit, so a recorded frame takes two flush rounds.
  function paintAndMeasure(paintAt: number, measureAt: number) {
    nextFrame(paintAt);
    nextFrame(measureAt);
  }

  const calls = (name: string) => mocks.recordUiMetric.mock.calls.filter(c => c[1] === name);

  it('records a slow mount frame with the chat count bucket and view', () => {
    render(context({ chats: 120, openTabs: 8, view: 'projects', groupBy: 'project' }));
    now = 70;
    paintAndMeasure(16, 32);

    expect(calls('termag.ui.sidebar.render.duration')).toEqual([[
      'histogram', 'termag.ui.sidebar.render.duration', 70, 'ms',
      expect.objectContaining({
        'termag.sidebar.chats_bucket': '100-249',
        'termag.sidebar.open_tabs_bucket': '1-9',
        'termag.sidebar.view': 'projects',
        'termag.sidebar.group_by': 'project',
        'termag.sidebar.phase': 'mount',
        'termag.sidebar.slow': true,
      }),
    ]]);
    expect(calls('termag.ui.sidebar.slow_renders')).toEqual([[
      'counter', 'termag.ui.sidebar.slow_renders', 1, '{render}',
      expect.objectContaining({ 'termag.sidebar.chats_bucket': '100-249', 'termag.sidebar.slow': true }),
    ]]);
  });

  it('records a slow update even inside the baseline interval, and an ordinary frame after it', () => {
    render(context({ chats: 12 }));
    now = 70;
    paintAndMeasure(16, 32);
    mocks.recordUiMetric.mockClear();

    // A fast update inside the baseline window: no sample.
    now = 100;
    render(context({ chats: 12 }));
    now = 110;
    paintAndMeasure(48, 64);
    expect(calls('termag.ui.sidebar.render.duration')).toHaveLength(0);

    // A slow update always gets through, even inside the baseline window.
    now = 120;
    render(context({ chats: 12 }));
    now = 180;
    paintAndMeasure(80, 96);
    expect(calls('termag.ui.sidebar.render.duration')).toHaveLength(1);
    expect(calls('termag.ui.sidebar.slow_renders')).toHaveLength(1);
    expect(calls('termag.ui.sidebar.render.duration')[0][4]).toMatchObject({ 'termag.sidebar.phase': 'update' });

    // Once the baseline interval has passed, an ordinary frame is sampled again.
    mocks.recordUiMetric.mockClear();
    now = 1200;
    render(context({ chats: 12 }));
    now = 1210;
    paintAndMeasure(112, 128);
    expect(calls('termag.ui.sidebar.render.duration')).toHaveLength(1);
    expect(calls('termag.ui.sidebar.slow_renders')).toHaveLength(0);
  });

  it('drops a frame that spans a hidden tab, however long it was backgrounded', () => {
    render(context({ chats: 12 }));
    // The tab hides and is shown again before the frame runs: document.hidden is
    // false by the time it does, so only the visibility epoch can tell.
    setHidden(true);
    setHidden(false);
    now = 60_000;
    paintAndMeasure(16, 32);
    expect(calls('termag.ui.sidebar.render.duration')).toHaveLength(0);
  });
});
