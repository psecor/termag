// New session's start, run where the page it was asked from can't hold it up (the RFC "Don't make people wait on a
// box": open the session at once and show what it's waiting on inside it). Send in New session hands its create here
// and moves at once to /starting/<id> (pages/chat/SessionStart.tsx), which shows the message and the steps, and
// replaces itself with the session once the create answers.
//
// A start is keyed by a client id, made at Send. It runs once, here, whatever the page does: Back, Forward or a
// remount of the starting page read it and never run it again. Its record is mirrored to sessionStorage, so a reload
// still finds it: one done opens its session, and one still running when the page went (its request may or may not
// have reached termag) is `lost`, never run again, so a reload never makes a second session.
import { useSyncExternalStore } from 'react';

export type StartStep = 'space' | 'box' | 'chat';

/** Where a start that went through goes: the session, and the router state it opens with. */
export interface StartTarget { projectId: string; workstream: string; state?: Record<string, unknown> }

export type StartRecord = {
  id: string;
  /** Whose start it is (the user's id): the starting page shows another account's to nobody, a sign-in switch included. */
  owner: string;
  /** Where the way back goes (New session, with the environment picked), and its router state besides the message. */
  backTo?: string;
  restore?: Record<string, unknown>;
  /** The session's name, for the header. */
  title: string;
  /** The first message as it was typed: shown while the session starts, and given back on a way out. */
  message: string;
  /** Made a new box (the steps say so). */
  newBox: boolean;
} & (
  | { state: 'running'; step: StartStep }
  | { state: 'done'; to: StartTarget }
  /** `retry`: the create can be asked again as it was. `back`: New session has to change something first. */
  | { state: 'failed'; error: string; retry: boolean; back: boolean; step: StartStep; effect?: StartFailure['effect']; launched?: StartFailure['launched']; project?: string }
  /** The page was reloaded while it ran: whether the session was made is unknown. */
  | { state: 'lost' }
);

/** What a start runs: the steps in order, reporting each, and the session it made. */
export type StartRun = (step: (s: StartStep) => void) => Promise<StartTarget>;

/**
 * How a start failed. `retry`: the same start can be asked again as it was. `back`: New session has to change something
 * first, and `effect` says what for it to do there (pages/chat/NewChat.tsx applyStartFailure).
 */
export interface StartFailure {
  retry?: boolean;
  back?: boolean;
  effect?: 'github' | 'box-failed' | 'environment' | 'project-changed' | 'project-gone';
  /** The project New session keeps picked (its repositories changed meanwhile: read again, the same project). */
  project?: string;
  /** A box this start launched, which New session's next Send reuses rather than launching another. */
  launched?: { id: string } & Record<string, unknown>;
}

/** A failure the start page shows, with the way out (StartFailure). */
export class StartError extends Error {
  constructor(message: string, readonly opts: StartFailure = {}) { super(message); }
}

const STORE_KEY = 'termag:session-starts';
/**
 * A start's record goes when its session opens or the person takes the way back (forgetSessionStart), so a tab holds
 * only the few still running, failed or lost, each a message still to give back. Past this, the oldest goes.
 */
const KEEP = 50;
const records = new Map<string, StartRecord>();
const runs = new Map<string, StartRun>();
const listeners = new Set<() => void>();
let loaded = false;

function storage(): Storage | null {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
}

/** The records this tab kept before a reload: any still running then is lost, since its request is gone with the page. */
function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const kept = JSON.parse(storage()?.getItem(STORE_KEY) ?? '[]') as StartRecord[];
    for (const r of Array.isArray(kept) ? kept : []) {
      if (!r || typeof r.id !== 'string') continue;
      // A failed one can't be retried either: its run went with the page. Its way out is back to New session.
      records.set(r.id, r.state === 'running'
        ? { id: r.id, owner: r.owner, title: r.title, message: r.message, newBox: r.newBox, ...(r.backTo ? { backTo: r.backTo } : {}), ...(r.restore ? { restore: r.restore } : {}), state: 'lost' }
        : r.state === 'failed' ? { ...r, retry: false, back: true } : r);
    }
  } catch { /* a store that won't read keeps nothing */ }
}

function save(): void {
  try { storage()?.setItem(STORE_KEY, JSON.stringify([...records.values()])); } catch { /* full or off */ }
}

function put(r: StartRecord): void {
  // In place: the map keeps the order starts began in, newest last, whatever step each is on (Bugbot on #2250).
  records.set(r.id, r);
  while (records.size > KEEP) {
    const oldest = records.keys().next().value as string;
    records.delete(oldest);
    runs.delete(oldest);
  }
  save();
  for (const l of listeners) l();
}

function newId(): string {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  return c && 'randomUUID' in c ? c.randomUUID() : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

async function go(id: string): Promise<void> {
  const run = runs.get(id);
  const at = records.get(id);
  if (!run || !at) return;
  let step: StartStep = 'space';
  const base = { id, owner: at.owner, title: at.title, message: at.message, newBox: at.newBox, ...(at.backTo ? { backTo: at.backTo } : {}), ...(at.restore ? { restore: at.restore } : {}) };
  put({ ...base, state: 'running', step });
  try {
    const to = await run(s => { step = s; put({ ...base, state: 'running', step: s }); });
    runs.delete(id);
    put({ ...base, state: 'done', to });
  } catch (err) {
    const e = err instanceof StartError ? err : null;
    const retry = e?.opts.retry ?? false;
    if (!retry) runs.delete(id);
    put({ ...base, state: 'failed', error: (err as Error)?.message || 'The session could not start', retry, back: e?.opts.back ?? !retry, step, ...(e?.opts.effect ? { effect: e.opts.effect } : {}), ...(e?.opts.launched ? { launched: e.opts.launched } : {}), ...(e?.opts.project ? { project: e.opts.project } : {}) });
  }
}

/** Starts a session's create now, once; the id is the starting page's (sessionStartHref). */
export function beginSessionStart(meta: { owner: string; title: string; message: string; newBox: boolean; backTo?: string; restore?: Record<string, unknown> }, run: StartRun): string {
  load();
  const id = newId();
  runs.set(id, run);
  records.set(id, { id, ...meta, state: 'running', step: 'space' });
  void go(id);
  return id;
}

/** Retry a failed start that can be asked again as it was. False when there is nothing to retry. */
export function retrySessionStart(id: string): boolean {
  const r = records.get(id);
  if (!r || r.state !== 'failed' || !r.retry || !runs.has(id)) return false;
  void go(id);
  return true;
}

/** Forget a start (its session opened, or the person went back to New session with its message). */
export function forgetSessionStart(id: string): void {
  load();
  runs.delete(id);
  if (records.delete(id)) { save(); for (const l of listeners) l(); }
}

export function sessionStartFor(id: string): StartRecord | null {
  load();
  return records.get(id) ?? null;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** This start, if it is `owner`'s: another account's (a sign-in switch in this tab) reads as none. */
export function useSessionStart(id: string, owner: string | null): StartRecord | null {
  const r = useSyncExternalStore(subscribe, () => sessionStartFor(id), () => null);
  return r && owner && r.owner === owner ? r : null;
}

let runningCache: { key: string; list: StartRecord[] } = { key: '', list: [] };

/** `owner`'s starts still running in this tab (a Back out of the starting page leaves one going), newest first. */
export function runningSessionStarts(owner: string | null): StartRecord[] {
  load();
  return owner ? [...records.values()].filter(r => r.owner === owner && r.state === 'running').reverse() : [];
}

export function useRunningSessionStarts(owner: string | null): StartRecord[] {
  return useSyncExternalStore(subscribe, () => {
    const list = runningSessionStarts(owner);
    const key = list.map(r => r.id).join(',');
    if (key !== runningCache.key) runningCache = { key, list };
    return runningCache.list;
  }, () => runningCache.list);
}

export function sessionStartHref(id: string): string {
  return `/starting/${encodeURIComponent(id)}`;
}

/** For tests: drop every record and run, as a fresh page load would, keeping what sessionStorage holds. */
export function resetSessionStartsForTests(): void {
  records.clear();
  runs.clear();
  listeners.clear();
  loaded = false;
}
