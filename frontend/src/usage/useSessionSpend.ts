// Per-chat spend (Per chat; T11a): one store for
// every figure on the page, in the useUsagePace pattern. Readers name the
// workstream ids they show; the ids mounted in the same tick go in one
// GET /api/usage/spend/sessions?ids= (the bulk map T6 answers), and all of them
// again every five minutes and when the tab comes back. The headers read one or
// two ids; the sidebar's session rows (T11b) read many through the same batch.
//
// The route allows a person 30 spend reads a minute (20 at once), shared with the
// month's chip and the desktop. So, as termag-desktop#304 does, an answer is kept
// a minute and one read is in flight per id: switching chats, remounting the
// sidebar or the tab coming back inside a minute asks again for nothing.
import { useEffect, useSyncExternalStore } from 'react';
import { usageSpendApi, type SessionSpendSplit } from '../services/api';
import { USAGE_REFRESH_MS } from './useUsagePace';

/** The route's most ids per request (backend services/usageSpendSessions.ts MAX_SESSION_IDS). */
const MAX_IDS = 200;

/**
 * id → its answer; an id the route left out (not the person's own project's) is absent. The figure is the chat's
 * lifetime (from its creation day), not a month's, so an answer from before a month ended is still the same
 * window, a little older: it stands until the next read replaces it, like any other (the month check went with
 * the month window, 2026-12-07).
 */
export interface SessionSpendHit {
  usd: number; asksUsd: number | null; since: string | null; unpricedTokens: number | null;
  /** When the chat's box last scanned, and whether a scan has seen the chat yet; null from an older backend. */
  scannedAt: string | null; counted: boolean | null;
}
let latest = new Map<string, SessionSpendHit>();
/** Ids answered at least once, so an absent one reads as "no figure", not "loading". */
const answered = new Set<string>();
const readers = new Map<string, number>();
let pending: Set<string> | null = null;
let timer: number | null = null;
const listeners = new Set<() => void>();

function emit() { for (const l of listeners) l(); }

/** How long an answer is kept before an id is asked for again (termag-desktop#304's pattern). */
export const SESSION_SPEND_KEEP_MS = 60_000;
/** When each id was last answered. */
const answeredAt = new Map<string, number>();
/** Ids in a read now: a second reader in the meantime waits for that answer. */
const inFlight = new Set<string>();

function load(all: readonly string[]) {
  const now = Date.now();
  // Kept a minute.
  const kept = (id: string) => now - (answeredAt.get(id) ?? -Infinity) < SESSION_SPEND_KEEP_MS;
  const ids = all.filter(id => !inFlight.has(id) && !kept(id));
  for (let i = 0; i < ids.length; i += MAX_IDS) {
    const chunk = ids.slice(i, i + MAX_IDS);
    for (const id of chunk) inFlight.add(id);
    const done = () => { for (const id of chunk) inFlight.delete(id); };
    usageSpendApi.sessions(chunk).then(map => {
      done();
      const at = Date.now();
      const next = new Map(latest);
      for (const id of chunk) {
        const hit = readSplit(map[id]);
        if (hit) next.set(id, hit); else next.delete(id);
        answered.add(id);
        answeredAt.set(id, at);
      }
      latest = next;
      emit();
    }).catch(() => { done(); /* keep the last answer; a 404 means the flag went off, a 429 the budget */ });
  }
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * One id's answer: the split (`?split=1`), or a bare figure from an older backend, whose asks share is unknown. A
 * backend from before the lifetime window sends no `since` or `unpricedTokens`: null, and the tip falls back to the
 * workstream's creation day.
 */
function readSplit(v: SessionSpendSplit | number | undefined): SessionSpendHit | null {
  if (finite(v)) return { usd: v, asksUsd: null, since: null, unpricedTokens: null, scannedAt: null, counted: null };
  if (v && typeof v === 'object' && finite(v.usd)) {
    return {
      usd: v.usd, asksUsd: finite(v.asksUsd) ? v.asksUsd : null,
      since: typeof v.since === 'string' ? v.since : null, unpricedTokens: finite(v.unpricedTokens) ? v.unpricedTokens : null,
      scannedAt: typeof v.scannedAt === 'string' ? v.scannedAt : null, counted: typeof v.counted === 'boolean' ? v.counted : null,
    };
  }
  return null;
}

function flush() {
  const ids = pending ? [...pending].filter(id => readers.has(id)) : [];
  pending = null;
  if (ids.length > 0) load(ids);
}

const loadAll = () => { if (readers.size > 0) load([...readers.keys()]); };
function onVisible() { if (document.visibilityState === 'visible') loadAll(); }

function acquire(id: string) {
  const first = readers.size === 0;
  readers.set(id, (readers.get(id) ?? 0) + 1);
  if (!answered.has(id) || first) {
    if (!pending) { pending = new Set(); queueMicrotask(flush); }
    pending.add(id);
  }
  if (!first) return;
  timer = window.setInterval(() => { if (document.visibilityState === 'visible') loadAll(); }, USAGE_REFRESH_MS);
  document.addEventListener('visibilitychange', onVisible);
}

function release(id: string) {
  const n = (readers.get(id) ?? 0) - 1;
  if (n > 0) { readers.set(id, n); return; }
  readers.delete(id);
  if (readers.size > 0) return;
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
}

const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const snapshot = () => latest;

/**
 * A workstream's lifetime spend in usd while `enabled` (session-spend-enabled):
 * undefined while it loads, null once the route has left it out, else the figure.
 */
export function useSessionSpend(id: string | null | undefined, enabled: boolean): number | null | undefined {
  const hit = useSessionSpendSplit(id, enabled);
  return hit ? hit.usd : hit;
}

/**
 * The same figure with the share its asks ran (`asksUsd`, null when the route didn't split it), its first day and
 * its unpriced tokens: undefined while it loads, null once the route has left it out.
 */
export function useSessionSpendSplit(id: string | null | undefined, enabled: boolean): SessionSpendHit | null | undefined {
  const on = enabled && Boolean(id);
  useEffect(() => {
    if (!on || !id) return;
    acquire(id);
    return () => release(id);
  }, [on, id]);
  const map = useSyncExternalStore(subscribe, snapshot, snapshot);
  return on && id ? readHit(map, id) : undefined;
}

type Hit = SessionSpendHit | null | undefined;

function readHit(map: typeof latest, id: string): Hit {
  const hit = map.get(id);
  if (hit) return hit;
  return answered.has(id) ? null : undefined;
}

/**
 * A reader of figures that other components ask for (a sidebar list, whose rows' RowSpend name their ids): it asks
 * the route for nothing itself, and re-renders its list when an answer comes in. For a row's own tip (T11b).
 */
export function useSessionSpendReader(enabled: boolean): (id: string | null | undefined) => Hit {
  const map = useSyncExternalStore(subscribe, snapshot, snapshot);
  return id => (enabled && id ? readHit(map, id) : undefined);
}

/** Tests only. */
export function resetSessionSpendForTests(): void {
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  latest = new Map();
  answered.clear();
  answeredAt.clear();
  inFlight.clear();
  readers.clear();
  pending = null;
}
