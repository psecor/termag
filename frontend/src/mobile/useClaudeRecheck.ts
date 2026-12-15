// The phone conversation's check for a live Claude in its pane, from the pane-log fallback (pages/mobile/
// Conversation.tsx): after the box found none (Claude exited to its shell), each Load earlier tap asks the
// box again, so a Claude started again in the pane is read from its transcript. Reviewed on #2372 (Bugbot, Devin):
// - one check at a time, and `checking` holds the button, so two answers can't both act (one
//   switching to the transcript while the other loads the log under it, or the same log page twice);
// - it belongs to one showing of the pane: every pane change (a return to it included) starts a new generation, as
//   the conversation resets the fallback and its log then too. A check from an earlier generation never holds the
//   button and its answer is dropped, read at the moment it lands, with no effect to wait on.
import { useCallback, useRef, useState } from 'react';

/** What a tap's check found: Claude, or none (read the log); `null` when it was dropped (busy, or the pane changed since, a return to it included). */
export type Recheck = 'found' | 'none' | null;

export function useClaudeRecheck(pane: string, check: () => Promise<boolean>): { checking: boolean; run: () => Promise<Recheck> } {
  const shown = useRef(pane);
  const generation = useRef(0);
  if (shown.current !== pane) {
    shown.current = pane;
    generation.current += 1;
  }
  const inFlight = useRef<{ generation: number } | null>(null);
  const [checkingFor, setCheckingFor] = useState<{ generation: number } | null>(null);
  const run = useCallback(async (): Promise<Recheck> => {
    if (inFlight.current?.generation === generation.current) return null;
    const mine = { generation: generation.current };
    inFlight.current = mine;
    setCheckingFor(mine);
    let found = false;
    try {
      found = await check();
    } catch {
      found = false;
    }
    if (inFlight.current !== mine) return null;
    inFlight.current = null;
    setCheckingFor(c => (c === mine ? null : c));
    return generation.current === mine.generation ? (found ? 'found' : 'none') : null;
  }, [check]);
  return { checking: checkingFor?.generation === generation.current, run };
}
