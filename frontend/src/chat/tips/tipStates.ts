/**
 * The person's composer tip states, from the server: one store per page,
 * shared by every composer, read once when the first reader mounts with chat-composer-tips-enabled on. A snooze, a
 * dismiss or an undo changes the store at once, then writes; a write that fails reads the list again, which puts
 * the tip where the server has it.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { composerTipsApi, type TipSnooze, type TipState } from '../../services/api';

export type TipAnswer = { snooze: TipSnooze } | { snoozeUntil: string } | { dismiss: true };

export interface TipStatesApi {
  list(): Promise<TipState[]>;
  shown(tipId: string): Promise<TipState>;
  answer(tipId: string, answer: TipAnswer): Promise<TipState>;
  undo(tipId: string): Promise<void>;
}

const SNOOZE_MS: Record<TipSnooze, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };

/** What an answer looks like before the server says, so the card goes at once. */
export function optimistic(prev: TipState | undefined, tipId: string, answer: TipAnswer, now: number): TipState {
  const shownAt = prev?.shownAt ?? new Date(now).toISOString();
  if ('dismiss' in answer) return { tipId, shownAt, kind: 'dismiss', until: null };
  const until = 'snoozeUntil' in answer ? answer.snoozeUntil : new Date(now + SNOOZE_MS[answer.snooze]).toISOString();
  return { tipId, shownAt, kind: 'snooze', until };
}

export function createTipStates(api: TipStatesApi) {
  let states: readonly TipState[] | null = null;
  let loading: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };
  const put = (next: TipState) => { states = [...(states ?? []).filter(s => s.tipId !== next.tipId), next]; emit(); };
  const find = (tipId: string) => states?.find(s => s.tipId === tipId);
  // Each local answer or undo bumps its tip's revision; a server reply lands only if none came after its request, so
  // a slow reply never puts back what the person has since changed (Bugbot, #2661).
  const revs = new Map<string, number>();
  const bump = (tipId: string) => { const r = (revs.get(tipId) ?? 0) + 1; revs.set(tipId, r); return r; };
  const load = () => {
    loading ??= api.list().then(list => { states = list; emit(); }, () => { states ??= null; }).finally(() => { loading = null; });
    return loading;
  };
  return {
    get: () => states,
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    load,
    /** It showed: kept the first time only, here as on the server. */
    async shown(tipId: string) {
      if (find(tipId)?.shownAt) return;
      put({ ...(find(tipId) ?? { tipId, kind: null, until: null }), shownAt: new Date().toISOString() });
      // Only the time comes from the reply: an answer given while it was in flight stays.
      let shownAt: string | null;
      try { ({ shownAt } = await api.shown(tipId)); } catch { shownAt = null; }
      const now = find(tipId);
      // A failed mark is taken back, so the next showing tries again (the cap is a courtesy).
      if (now) put({ ...now, shownAt });
    },
    async answer(tipId: string, answer: TipAnswer) {
      const rev = bump(tipId);
      put(optimistic(find(tipId), tipId, answer, Date.now()));
      let saved: TipState;
      try { saved = await api.answer(tipId, answer); } catch { await load(); throw new Error('not saved'); }
      if (revs.get(tipId) === rev) put(saved);
    },
    async undo(tipId: string) {
      bump(tipId);
      const prev = find(tipId);
      if (prev) put({ ...prev, kind: null, until: null });
      try { await api.undo(tipId); } catch { await load(); throw new Error('not saved'); }
    },
    /** Tests: forget what was read. */
    reset() { states = null; loading = null; revs.clear(); emit(); },
  };
}

// Read through at call time, so a module that mocks the API without it (most tests) still imports the composer.
export const tipStates = createTipStates({
  list: () => composerTipsApi.list(),
  shown: tipId => composerTipsApi.shown(tipId),
  answer: (tipId, answer) => composerTipsApi.answer(tipId, answer),
  undo: tipId => composerTipsApi.undo(tipId),
});

/** The person's tip states, read once per page while `on`; null until read (and while off). */
export function useTipStates(on: boolean): readonly TipState[] | null {
  const states = useSyncExternalStore(tipStates.subscribe, tipStates.get);
  useEffect(() => { if (on && tipStates.get() == null) void tipStates.load(); }, [on]);
  return on ? states : null;
}
