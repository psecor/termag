// The simple UI's left-nav responsiveness (docs/agents/observability.md,
// "Browser UI responsiveness"). The browser plugin already records Web Vitals
// and long tasks; this adds the dimension they lack: how many chats the sidebar
// is drawing when a frame is slow. Counts are bucketed, never sent raw, because
// every metric attribute is a series dimension.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { recordUiMetric } from '../observability';
import type { SidebarDensity, SidebarGroupBy } from './sidebarView';

/** A frame slower than this is one a person can feel. Matches the alert's first threshold. */
export const SLOW_SIDEBAR_FRAME_MS = 50;
/** Baseline frames are sampled at most this often; slow frames are always recorded. */
export const SIDEBAR_BASELINE_SAMPLE_MS = 1000;

export interface SidebarFrameContext {
  /** Every session the sidebar's data holds, not only the rows currently on screen. */
  chats: number;
  /** The browser's open chat tabs, which the Tabs view also draws. */
  openTabs: number;
  view: 'tabs' | 'projects';
  groupBy: SidebarGroupBy;
  density: SidebarDensity;
  collapsed: boolean;
  /** The phone drawer is closed; the list stays mounted off-screen. */
  hidden: boolean;
  showFiles: boolean;
  showIdle: boolean;
  /** The user-projects redesign, whose rows are cards rather than the tabs' lines. */
  redesigned: boolean;
}

/**
 * A metric-safe bucket for a count. Exact counts would make one series per
 * count per user; these keep the "many chats" question answerable without that.
 */
export function sidebarCountBucket(count: number): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (n === 0) return '0';
  if (n < 10) return '1-9';
  if (n < 25) return '10-24';
  if (n < 50) return '25-49';
  if (n < 100) return '50-99';
  if (n < 250) return '100-249';
  return '250+';
}

/** The metric attributes of a sidebar frame. Pure, and bounded in cardinality. */
export function sidebarFrameAttributes(context: SidebarFrameContext): Record<string, string | number | boolean> {
  return {
    'termag.sidebar.chats_bucket': sidebarCountBucket(context.chats),
    'termag.sidebar.open_tabs_bucket': sidebarCountBucket(context.openTabs),
    'termag.sidebar.view': context.view,
    'termag.sidebar.group_by': context.groupBy,
    'termag.sidebar.density': context.density,
    'termag.sidebar.collapsed': context.collapsed,
    'termag.sidebar.hidden': context.hidden,
    'termag.sidebar.show_files': context.showFiles,
    'termag.sidebar.show_idle': context.showIdle,
    'termag.sidebar.redesigned': context.redesigned,
  };
}

/** Whether a frame is a slow one, or enough time has passed for a baseline sample. Pure. */
export function shouldRecordSidebarFrame(durationMs: number, msSinceBaseline: number): boolean {
  return durationMs >= SLOW_SIDEBAR_FRAME_MS || msSinceBaseline >= SIDEBAR_BASELINE_SAMPLE_MS;
}

/**
 * Measure each committed sidebar render to the paint of the frame that draws
 * it. This is deliberately not React.Profiler: a normal production React
 * build disables Profiler callbacks, and the lag being measured is the whole
 * commit-to-paint path (render, layout, style and the browser's other
 * main-thread work), not only React's reconciliation.
 *
 * The clock stops at the START OF THE FRAME AFTER the one that paints the
 * commit, not inside the first frame's callback: browsers run a frame's
 * requestAnimationFrame callbacks before that frame's style, layout and paint,
 * so a callback in the first frame would miss the layout cost of a large
 * sidebar (Cursor Bugbot, #2685).
 *
 * Slow frames are always recorded; ordinary frames are sampled once a second
 * per tab. A frame that crosses a hidden tab is skipped: rAF pauses there, so
 * its duration would say more about visibility than about the sidebar. The
 * hidden period is counted by a visibilitychange epoch, because after the tab
 * is shown again `document.hidden` is already false when the frame runs
 * (Cursor Bugbot, #2685).
 */
export function useSidebarFrameTelemetry(context: SidebarFrameContext): void {
  const mounted = useRef(false);
  const alive = useRef(true);
  const lastBaselineAt = useRef<number | null>(null);
  const lastFrameAt = useRef<number | null>(null);
  const hiddenEpoch = useRef(0);
  const renderStartedAt = typeof performance === 'undefined' ? 0 : performance.now();
  const phase = mounted.current ? 'update' : 'mount';

  useEffect(() => {
    alive.current = true;
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') hiddenEpoch.current += 1;
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      alive.current = false;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const sample = { context, phase, renderStartedAt };
    const epoch = hiddenEpoch.current;
    window.requestAnimationFrame(() => {
      if (!alive.current) return;
      // The next frame starts after this one's style, layout and paint, so measuring
      // here includes the layout cost of the sidebar (Cursor Bugbot, #2685).
      window.requestAnimationFrame(frameAt => {
        // Several renders can share one frame; the frame is the measurement.
        if (!alive.current || lastFrameAt.current === frameAt) return;
        lastFrameAt.current = frameAt;
        // Still hidden, or hidden and shown again while this frame was pending: the
        // time in the background is not the sidebar's (Cursor Bugbot, #2685).
        if (typeof document !== 'undefined' && document.hidden) return;
        if (hiddenEpoch.current !== epoch) return;
        const now = typeof performance === 'undefined' ? frameAt : performance.now();
        const durationMs = Math.max(0, now - sample.renderStartedAt);
        const sinceBaseline = lastBaselineAt.current === null ? Number.POSITIVE_INFINITY : now - lastBaselineAt.current;
        if (!shouldRecordSidebarFrame(durationMs, sinceBaseline)) return;
        lastBaselineAt.current = now;
        const slow = durationMs >= SLOW_SIDEBAR_FRAME_MS;
        const attributes = {
          ...sidebarFrameAttributes(sample.context),
          'termag.sidebar.phase': sample.phase,
          'termag.sidebar.slow': slow,
        };
        recordUiMetric('histogram', 'termag.ui.sidebar.render.duration', durationMs, 'ms', attributes);
        if (slow) recordUiMetric('counter', 'termag.ui.sidebar.slow_renders', 1, '{render}', attributes);
      });
    });
  });
}
