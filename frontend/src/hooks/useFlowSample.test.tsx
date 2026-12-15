// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sample = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ warpApi: { sample } }));

import { useFlowSample, useTypingBoost } from './useFlowSample';

type Boost = ReturnType<typeof useTypingBoost>;
const latest: { current: Boost | null } = { current: null };

// Mirrors the callers (App.tsx, ChatApp.tsx): the typing flag feeds the warp
// target, so with no agents running a burst reports 0.4 and the idle target
// after the boost fades is 0.1 (computeLegacyWarp).
function Probe() {
  const boost = useTypingBoost();
  latest.current = boost;
  useFlowSample(boost.typing ? 0.4 : 0.1, true, boost);
  return null;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  sample.mockReset();
  sample.mockImplementation(() => Promise.resolve());
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  latest.current = null;
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const type = () => act(async () => { latest.current!.onActivity(); });
const sampled = () => sample.mock.calls.map(c => c[0]);

describe('useFlowSample typing bursts', () => {
  it('counts the rest of a burst that keeps typing past a sample tick', async () => {
    await act(async () => root.render(<Probe />));
    // Typing starts at 4s and never pauses for 1.5s, so the 5s tick sees the
    // boost and reports 0.4 from the warp captured for the burst's first frame.
    await advance(4_000);
    await type();
    await advance(600);
    await type();
    await advance(400); // tick at 5s
    expect(sampled()).toEqual([0.4]);
    // Keystrokes keep coming while `typing` stays true, so the snapshot effect
    // does not rerun. The boost fades at 8.4s; the 10s tick must still count
    // those keystrokes as boosted instead of posting the idle 0.1.
    await advance(400);
    await type();
    await advance(500);
    await type();
    await advance(500);
    await type();
    await advance(500);
    await type();
    await advance(1_500); // boost fades at 8.4s
    await advance(1_600); // tick at 10s
    expect(sampled()).toEqual([0.4, 0.4]);
  });

  it('does not count a burst again when only the pause follows a tick', async () => {
    await act(async () => root.render(<Probe />));
    await advance(4_000);
    await type();
    await advance(600);
    await type();
    await advance(400); // the 5s tick consumes the burst
    expect(sampled()).toEqual([0.4]);
    await advance(1_100); // boost fades at 6.1s with no keystroke after the tick
    await advance(3_900); // tick at 10s
    expect(sampled()).toEqual([0.4, 0.1]);
  });

  it('counts a whole burst that starts and ends between two ticks', async () => {
    await act(async () => root.render(<Probe />));
    await advance(1_000);
    await type();
    await advance(500);
    await type();
    await advance(1_500); // boost fades at 3s, before any tick
    await advance(2_000); // tick at 5s
    expect(sampled()).toEqual([0.4]);
    await advance(5_000); // tick at 10s must not recount it
    expect(sampled()).toEqual([0.4, 0.1]);
  });
});
