// Needs-you (plan-v2 Q14), behind agent-processes-enabled: what the person's
// agent processes wait on them for, across their projects, read from GET /api/agent-processes/needs-you (backend
// agentProcesses/userTasks.ts). This file is the page's and the sidebar badge's logic: the item shape, their order,
// the badge's count, what each action sends and what its answer means, and the one store both read.
//
// The store reads the list when something first shows it, and again on a `needs-you` push (NEEDS_YOU_PUSH_EVENT:
// the backend's needsYouFeed.ts saw the person's items move, or the status socket reconnected), on a `projects` push
// (a membership change moves what a person may answer) and after the person's own action. Nothing polls.
import { useEffect, useSyncExternalStore } from 'react';
import { needsYouApi } from '../services/api';
import { NEEDS_YOU_PUSH_EVENT, PROJECTS_PUSH_EVENT } from '../utils/workspacePush';

/**
 * What the page, its sidebar row and its rail button are called. One constant, so a rename is one line (the label
 * reads like the sidebar's own "Needs you" group of sessions; the name is still being decided).
 */
export const NEEDS_YOU_LABEL = 'Needs you';

/** What the row and the rail button say for `n` open items, to a screen reader. */
export function entryLabel(n: number): string {
  return n > 0 ? `${NEEDS_YOU_LABEL}, ${n} open ${n === 1 ? 'item' : 'items'} from agent processes` : `${NEEDS_YOU_LABEL}: nothing from agent processes`;
}

export type NeedsYouKind = 'question' | 'needs_person' | 'failure' | 'incident' | 'creator_unavailable' | 'suspended';

export interface NeedsYouPerson { id: string; name: string; email: string | null }

export interface NeedsYouItem {
  /** `task:<id>`, `incident:<id>`, `process:<id>:creator` or `process:<id>:suspended`. */
  id: string;
  kind: NeedsYouKind;
  title: string;
  question: string | null;
  /** The step's evidence, the task's documentation, a failure's message: outside text, shown as data. */
  evidence: string;
  recommendation: string | null;
  choices: Array<{ id: string; label: string }>;
  freeText: boolean;
  tier: string | null;
  defaultAnswer: string | null;
  due: string | null;
  createdAt: string;
  /** Operaton's user-task priority (0–100), or the deterministic one for an incident or a process. */
  priority: number;
  /** The prioritizer's one-line reason, when it set one (absent from an older server). */
  priorityReason?: string | null;
  assignee: NeedsYouPerson | null;
  forwards: Array<{ to: NeedsYouPerson; by: NeedsYouPerson; note: string; at: string; toYou: boolean }>;
  forwardedToYou: boolean;
  canAnswer: boolean;
  whyNot: string | null;
  /** Paths under /api/agent-processes: only the actions this item offers. */
  actions: { answer?: string; delegate?: string; forward?: string; resume?: string };
  process: { id: string; slug: string; ref: string; space: string | null; engineKey: string; suspended: boolean };
  instance: { id: string; businessKey: string | null; version: number | null } | null;
  project: { id: string; name: string; role: 'owner' | 'editor' | 'viewer' };
  step: { activityId: string; name: string | null } | null;
  variables: Record<string, unknown>;
}

export interface NeedsYouList { items: NeedsYouItem[]; count: number; answerable: number }

/** The engine's times (`2026-12-09T01:53:37.257+0000`) and termag's (`…Z`) as milliseconds; NaN for neither. */
export function timeMs(at: string | null | undefined): number {
  if (!at) return Number.NaN;
  return Date.parse(at.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
}

const orInfinity = (ms: number) => (Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms);

/**
 * Needs-you's order, the server's (userTasks.ts byOrder): what someone forwarded to you first, then priority, highest
 * first (the prioritizer's, else the deterministic one), then the soonest deadline (none last), then the oldest.
 * The page sorts what it is given, so a list patched after an action keeps the same order.
 */
export function orderNeedsYou(items: readonly NeedsYouItem[]): NeedsYouItem[] {
  return [...items].sort((a, b) =>
    Number(b.forwardedToYou) - Number(a.forwardedToYou)
    || b.priority - a.priority
    || orInfinity(timeMs(a.due)) - orInfinity(timeMs(b.due))
    || orInfinity(timeMs(a.createdAt)) - orInfinity(timeMs(b.createdAt))
    || a.id.localeCompare(b.id));
}

/** The sidebar badge's number: every open item, the same rows the page lists. */
export function badgeCount(list: NeedsYouList | null): number {
  return list ? list.items.length : 0;
}

/** The badge's text: past 99 it is "99+". */
export function badgeText(n: number): string {
  return n > 99 ? '99+' : String(n);
}

export const KIND_LABEL: Record<NeedsYouKind, string> = {
  question: 'Question',
  needs_person: 'An agent asks',
  failure: 'Step failed',
  incident: 'Engine incident',
  creator_unavailable: "Can't run as its creator",
  suspended: 'Suspended',
};

// ── Actions ─────────────────────────────────────────────────────────────────

export type NeedsYouAction =
  | { kind: 'answer'; choice?: string | null; text?: string | null; note?: string | null }
  | { kind: 'delegate'; to: string | null }
  | { kind: 'forward'; to: string; note?: string | null }
  | { kind: 'resume' };

/** What an action sends: the item's own path for it (Q13's `actions`) and the body. Null when the item doesn't offer it. */
export function actionRequest(item: NeedsYouItem, action: NeedsYouAction): { path: string; body: Record<string, unknown> } | null {
  const path = item.actions[action.kind];
  if (!path) return null;
  const trim = (v: string | null | undefined) => (v && v.trim() ? v.trim() : undefined);
  switch (action.kind) {
    case 'answer': {
      const body: Record<string, unknown> = {};
      if (trim(action.choice)) body.choice = trim(action.choice);
      if (trim(action.text)) body.text = trim(action.text);
      if (trim(action.note)) body.note = trim(action.note);
      return { path, body };
    }
    case 'delegate': return { path, body: { to: action.to === null ? null : action.to.trim() } };
    case 'forward': return { path, body: { to: action.to.trim(), ...(trim(action.note) ? { note: trim(action.note) } : {}) } };
    case 'resume': return { path, body: {} };
  }
}

export interface ActionOutcome {
  ok: boolean;
  /** An answer that came after the item ended: kept as a late-answer record on its instance. */
  late: boolean;
  /** What to tell the person. */
  message: string;
  /** The server's code for a refusal (`undeclared_choice`, `delegated`, `gone`, …). */
  code?: string;
}

/** What an action's answer means, for the person: Q13's 200, its 202 late answer, or its refusal's own words. */
export function actionOutcome(action: NeedsYouAction, status: number, body: unknown): ActionOutcome {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (status === 202 && b.late === true) {
    return { ok: true, late: true, message: 'Too late for this one: it had already ended. Your answer is kept as a record on its instance, which later steps see.' };
  }
  if (status >= 200 && status < 300) {
    const name = (p: unknown) => (p && typeof p === 'object' && typeof (p as { name?: unknown }).name === 'string' ? (p as { name: string }).name : null);
    const message = action.kind === 'answer' ? 'Answered.'
      : action.kind === 'delegate' ? (action.to === null ? 'Given back.' : `Delegated to ${name(b.assignee) ?? action.to}.`)
        : action.kind === 'forward' ? `Forwarded to ${name(b.to) ?? action.to}.`
          : 'Resumed.';
    return { ok: true, late: false, message };
  }
  const code = typeof b.code === 'string' ? b.code : undefined;
  const error = typeof b.error === 'string' && b.error ? b.error : null;
  const fallback = status === 0 ? "Couldn't reach termag. Try again." : status >= 500 ? 'Something went wrong on our side. Try again shortly.' : "That didn't work.";
  return { ok: false, late: false, message: error ?? fallback, ...(code ? { code } : {}) };
}

// ── The store ───────────────────────────────────────────────────────────────

export type NeedsYouState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; list: NeedsYouList }
  /** A read failed; `list` is the last good one, still shown, if there was one. */
  | { status: 'error'; message: string; list: NeedsYouList | null }
  /** The server says agent processes are off for this person, or no engine is configured. */
  | { status: 'off' };

export interface NeedsYouReader { list: () => Promise<NeedsYouList> }

export function needsYouStore(reader: NeedsYouReader) {
  let state: NeedsYouState = { status: 'idle' };
  const listeners = new Set<() => void>();
  let reading: Promise<void> | null = null;
  let again = false;
  const set = (next: NeedsYouState) => { state = next; for (const l of listeners) l(); };
  const lastList = (): NeedsYouList | null => (state.status === 'ready' ? state.list : state.status === 'error' ? state.list : null);

  async function readOnce(): Promise<void> {
    if (state.status === 'idle') set({ status: 'loading' });
    try {
      const list = await reader.list();
      set({ status: 'ready', list: { ...list, items: orderNeedsYou(list.items) } });
    } catch (err) {
      const e = err as { response?: { status?: number; data?: { code?: unknown; error?: unknown } } };
      const code = e.response?.data?.code;
      if (e.response?.status === 404 && code === 'agent_processes_disabled') { set({ status: 'off' }); return; }
      const error = typeof e.response?.data?.error === 'string' ? e.response.data.error : null;
      set({ status: 'error', message: error ?? "Couldn't read what's waiting on you.", list: lastList() });
    }
  }

  /** Read the list; a read asked for while one runs runs once more after it, so the last push is always read. */
  function refresh(): Promise<void> {
    if (reading) { again = true; return reading; }
    reading = (async () => {
      try {
        do { again = false; await readOnce(); } while (again);
      } finally { reading = null; }
    })();
    return reading;
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    /** Take an item out at once, after an action ended it (an answer, a resume); the re-read that follows confirms it. */
    drop(id: string): void {
      const list = lastList();
      if (!list || !list.items.some(i => i.id === id)) return;
      const items = list.items.filter(i => i.id !== id);
      const next = { items, count: items.length, answerable: items.filter(i => i.canAnswer).length };
      set(state.status === 'error' ? { ...state, list: next } : { status: 'ready', list: next });
    },
    /** Forget everything (tests, a sign-out). */
    reset(): void { state = { status: 'idle' }; again = false; for (const l of listeners) l(); },
  };
}

export type NeedsYouStore = ReturnType<typeof needsYouStore>;

/** The app's one store, shared by the page and the sidebar's badge. */
export const needsYou = needsYouStore({ list: () => needsYouApi.list() });

/** Per store, how many mounted watchers follow its pushes, and the one listener they share. */
const watching = new Map<NeedsYouStore, { count: number; push: () => void }>();

/**
 * The store's state while `enabled` (agent-processes-enabled): the first watcher reads the list, and while any is
 * mounted the store follows the pushes. Off, it reads nothing and gives `off`.
 */
export function useNeedsYou(enabled: boolean, store: NeedsYouStore = needsYou): NeedsYouState {
  useEffect(() => {
    if (!enabled) return undefined;
    let w = watching.get(store);
    if (!w) {
      const push = () => { void store.refresh(); };
      w = { count: 0, push };
      watching.set(store, w);
      window.addEventListener(NEEDS_YOU_PUSH_EVENT, push);
      window.addEventListener(PROJECTS_PUSH_EVENT, push);
      // Nobody followed the pushes until now, so what it holds may be stale.
      void store.refresh();
    }
    w.count++;
    return () => {
      if (--w!.count > 0) return;
      window.removeEventListener(NEEDS_YOU_PUSH_EVENT, w!.push);
      window.removeEventListener(PROJECTS_PUSH_EVENT, w!.push);
      watching.delete(store);
    };
  }, [enabled, store]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return enabled ? state : OFF;
}

const OFF: NeedsYouState = { status: 'off' };

/**
 * What the sidebar's ways into the page (its row, its rail button) show: whether they show at all (the flag, and the
 * server's word that agent processes are on for the person, which covers no engine configured) and the badge's count.
 */
export function useNeedsYouEntry(on: boolean, store: NeedsYouStore = needsYou): { shown: boolean; count: number } {
  const state = useNeedsYou(on, store);
  if (!on || state.status === 'off') return { shown: false, count: 0 };
  return { shown: true, count: badgeCount(state.status === 'ready' ? state.list : state.status === 'error' ? state.list : null) };
}
