// A chat's spend on a cheaper model: read for one chat when its spend popover opens, not with
// the page's batched figures, so the sidebar's read stays small. An answer is kept a minute, as the figures are
// (useSessionSpend.ts SESSION_SPEND_KEEP_MS), inside the route's 30 reads a minute.
import { useEffect, useState } from 'react';
import { usageSpendApi, type SessionSpendCompare, type SessionSpendSplit } from '../services/api';
import { SESSION_SPEND_KEEP_MS } from './useSessionSpend';

/** `split` is the fresh read's whole answer, so the popover's title and its split line are both from it (Devin, #2668). */
export type CompareState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; usd: number; compare: SessionSpendCompare | undefined; split: SessionSpendSplit };

const kept = new Map<string, { at: number; state: CompareState }>();
// Each chat's newest read: only its answer is kept, so a slow earlier one can't replace a newer figure (Bugbot, #2668).
const newest = new Map<string, number>();
let reads = 0;

/** Clears the kept answers (tests). */
export function resetSessionCompareForTests() { kept.clear(); newest.clear(); }

/** The chat's comparison while `open`; nothing is read while it's shut. */
export function useSessionCompare(id: string | null | undefined, open: boolean): CompareState | null {
  // Tagged with its chat, so another chat's answer is never shown while this one's effect catches up (Bugbot, #2668).
  const [tagged, setTagged] = useState<{ id: string; state: CompareState } | null>(null);
  useEffect(() => {
    if (!open || !id) return;
    const setState = (state: CompareState) => setTagged({ id, state });
    const hit = kept.get(id);
    if (hit && Date.now() - hit.at < SESSION_SPEND_KEEP_MS) { setState(hit.state); return; }
    let live = true;
    setState({ kind: 'loading' });
    const read = ++reads;
    newest.set(id, read);
    usageSpendApi.sessionCompare(id).then(map => {
      const v = map[id];
      const next: CompareState = v && typeof v.usd === 'number' ? { kind: 'ready', usd: v.usd, compare: v.compare, split: v } : { kind: 'error' };
      if (next.kind === 'ready' && newest.get(id) === read) kept.set(id, { at: Date.now(), state: next });
      if (live) setState(next);
    }, () => { if (live) setState({ kind: 'error' }); });
    return () => { live = false; };
  }, [id, open]);
  return open && id && tagged?.id === id ? tagged.state : open ? { kind: 'loading' } : null;
}
