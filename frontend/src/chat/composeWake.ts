// Wake your box while you type in New session (the Unify UX plan; the RFC "Don't make people wait on a box"),
// behind box-wake-on-action-enabled. When you click into New session's message box or start typing, the
// parked box New session would reuse (Runs on: Auto's pick, one of your own) is started, so it's on its way up by
// Send. Nothing else: never New box (the warm pool is claimed only at Send, so a draft never drains it), never
// someone else's box, never one already waking or up, and once per box per visit.
import { useEffect, useRef, type RefObject } from 'react';
import { canStartBox } from '../utils/boxPower';
import type { Instance } from '../types';

/** How long typing or a click waits before the wake, so a stray keystroke or a quick pass through asks nothing. */
export const COMPOSE_WAKE_DEBOUNCE_MS = 800;

/**
 * The box to wake now, or null. `auto`: Runs on: Auto chose it (a box picked by hand is woken by the pick itself,
 * NewChat chooseBox). `waking`: the box a pick is starting. `tried`: boxes this visit has already asked.
 */
export function composeWakeTarget(i: {
  on: boolean; auto: boolean; scheduled: boolean; box: Instance | null; waking: string | null; tried: ReadonlySet<string>;
}): Instance | null {
  // Not a schedule: its runs come later, and its create wakes the box itself (routes/projects.ts withBoxWake).
  if (!i.on || !i.auto || i.scheduled || !i.box) return null;
  if (!canStartBox(i.box) || i.waking === i.box.id || i.tried.has(i.box.id)) return null;
  return i.box;
}

/**
 * Starts `target` (composeWakeTarget's answer, read at the moment the wait ends) a debounce after a click into
 * `input` (a primary click: never a right-click's menu) or typing in it. The page's own focus on load isn't one: New
 * session is the app's empty page, and opening the app shouldn't wake a box. `start` is called at most once per box
 * for each `visit` (a new visit of New session, which reuses the mounted page, starts afresh).
 */
export function useComposeWake(
  input: RefObject<HTMLTextAreaElement | null>,
  target: (tried: ReadonlySet<string>) => Instance | null,
  start: (box: Instance) => void,
  visit: string,
): void {
  const latest = useRef({ target, start });
  latest.current = { target, start };
  const tried = useRef(new Set<string>());
  useEffect(() => { tried.current = new Set(); }, [visit]);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // On the document, for the message box whenever it's there: it can mount after this (a gate, a first project).
    const poke = (e: Event) => {
      if (!input.current || e.target !== input.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const box = latest.current.target(tried.current);
        if (!box) return;
        tried.current.add(box.id);
        latest.current.start(box);
      }, COMPOSE_WAKE_DEBOUNCE_MS);
    };
    document.addEventListener('click', poke, true);
    document.addEventListener('input', poke, true);
    return () => {
      document.removeEventListener('click', poke, true);
      document.removeEventListener('input', poke, true);
      if (timer) clearTimeout(timer);
    };
    // A new visit drops a wait still running from the last one: the next click or typing starts its own.
  }, [input, visit]);
}
