import { useCallback, useEffect, useRef, useState } from 'react';
import { useConnection } from '../contexts/ConnectionContext';
import { warpApi } from '../services/api';

export function useTypingBoost() {
  const [typing, setTyping] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Bumped on every keystroke. The boost itself fades after 1.5s, but the flow
  // sampler only ticks every 5s, so the count is how it learns that a burst
  // happened at all between two of its ticks.
  const activityCount = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onActivity = useCallback(() => {
    activityCount.current += 1;
    setTyping(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTyping(false), 1500);
  }, []);
  return { typing, onActivity, activityCount };
}

type TypingActivity = Pick<ReturnType<typeof useTypingBoost>, 'typing' | 'activityCount'>;

/**
 * Report the current target, independent of display animation and tab visibility.
 * Given the typing boost, a burst that starts and stops between two ticks is
 * still counted: the sampler reports the boosted target it saw while typing.
 */
export function useFlowSample(targetWarp: number, enabled: boolean, typingBoost?: TypingActivity) {
  const { state } = useConnection();
  const latest = useRef({ targetWarp, state });
  // The target as it was while the boost was applied, tagged with the activity
  // count of the burst it was captured for. A burst that ends before the next
  // tick would otherwise go uncounted; the tag stops a warp captured for an
  // earlier burst leaking into a later sample once a tick has consumed it.
  const typingWarp = useRef({ activity: 0, warp: targetWarp });
  const wasTyping = useRef(false);
  const seenActivity = useRef(typingBoost?.activityCount.current ?? 0);
  useEffect(() => {
    const typing = typingBoost?.typing ?? false;
    if (typingBoost?.typing) {
      typingWarp.current = { activity: typingBoost.activityCount.current, warp: targetWarp };
    } else if (wasTyping.current) {
      // The boost fades 1.5s after the last keystroke, usually before the next
      // tick, and keystrokes after a tick rarely re-render the snapshot. Keep
      // the warp captured for the burst, but move its activity tag to the
      // burst's final count, so the tick that follows the pause reports the
      // boosted target instead of the idle one. The tick's last-sample guard
      // still rejects a burst it has already consumed.
      typingWarp.current = { activity: typingBoost?.activityCount.current ?? 0, warp: typingWarp.current.warp };
    }
    wasTyping.current = typing;
    latest.current = { targetWarp, state };
  }, [targetWarp, state, typingBoost?.typing]);
  useEffect(() => {
    if (!enabled) return;
    seenActivity.current = typingBoost?.activityCount.current ?? 0;
    const id = setInterval(() => {
      const { targetWarp, state } = latest.current;
      const previousActivity = seenActivity.current;
      const activity = typingBoost?.activityCount.current ?? 0;
      const typed = activity !== previousActivity;
      seenActivity.current = activity;
      // Only reuse the captured warp when it belongs to the burst that just
      // ended. A keystroke that lands while `typing` is already true may not
      // re-render, so the captured warp can be from an earlier, higher burst;
      // fall back to the current target rather than post that stale reading.
      const burstWarp = typingWarp.current.activity > previousActivity ? typingWarp.current.warp : targetWarp;
      if (state !== 'offline') void warpApi.sample(typed ? Math.max(targetWarp, burstWarp) : targetWarp);
    }, 5_000);
    return () => clearInterval(id);
  }, [enabled, typingBoost?.activityCount]);
}
