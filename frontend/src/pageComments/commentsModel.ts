// What the comment layer shows, from the page's threads:
// which pins the page draws, which threads are no longer on it, what arrived
// live from someone else, and how a thread is named. Pure; PageComments.tsx
// renders it.
import type { PageThreadView } from '../services/api';
import { labelFits, type AnchorHow, type FramePin } from './frameProtocol';

export type CommentsTab = 'open' | 'resolved' | 'all';

/** Where each thread's anchor is, as the page last said; a thread it hasn't answered for yet counts as on the page. */
export type Resolution = ReadonlyMap<string, { found: boolean; how: AnchorHow | null }>;

export function shownIn(tab: CommentsTab, t: PageThreadView): boolean {
  return tab === 'all' || (tab === 'open' ? !t.resolved : !!t.resolved);
}

/** The pins for the page: the threads the tab shows that have an anchor, each with its comment count. */
export function pinsFor(threads: PageThreadView[], tab: CommentsTab, active: string | null, fresh: ReadonlySet<string>): FramePin[] {
  return threads.filter(t => t.anchor && shownIn(tab, t)).map(t => ({
    key: t.id, anchor: t.anchor!, count: 1 + t.replies.length, resolved: !!t.resolved, active: t.id === active, fresh: fresh.has(t.id),
    // A thread an agent is working on wears a ring (page-comments-send-enabled).
    working: t.sent?.state === 'working' && !t.resolved,
  }));
}

/** The tab's threads, split into those on the page and those whose anchor the page no longer has. */
export function partition(threads: PageThreadView[], tab: CommentsTab, resolution: Resolution): { onPage: PageThreadView[]; gone: PageThreadView[] } {
  const onPage: PageThreadView[] = [];
  const gone: PageThreadView[] = [];
  for (const t of threads) {
    if (!shownIn(tab, t)) continue;
    if (!t.anchor || resolution.get(t.id)?.found === false) gone.push(t); else onPage.push(t);
  }
  return { onPage, gone };
}

export function counts(threads: PageThreadView[]): { open: number; resolved: number } {
  let open = 0;
  for (const t of threads) if (!t.resolved) open++;
  return { open, resolved: threads.length - open };
}

/** A thread's name in the list: the words it was left on, else what the element said, else its id. */
export function anchorLabel(t: Pick<PageThreadView, 'anchor'>, max = 80): string {
  const a = t.anchor;
  const exact = a?.quote?.exact;
  // A label only names the quote it reads (labelFits); a stored one that doesn't is never shown.
  const label = a?.label && exact && labelFits(a.label, exact) ? a.label : null;
  const raw = label || exact || a?.fp?.text || (a?.id ? `#${a.id}` : '') || 'Part of the page';
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

export interface Arrival {
  thread: string;
  kind: 'thread' | 'reply';
  author: PageThreadView['author'];
  body: string;
  label: string;
}

/**
 * Comments in `next` that `prev` didn't have and this tab didn't write (`mine`):
 * what someone else just said, for a toast. Nothing on the first load.
 */
export function arrivals(prev: PageThreadView[] | null, next: PageThreadView[], mine: ReadonlySet<string>): Arrival[] {
  if (!prev) return [];
  const seen = new Set<string>();
  for (const t of prev) { seen.add(t.id); for (const r of t.replies) seen.add(r.id); }
  const out: Arrival[] = [];
  for (const t of next) {
    if (!seen.has(t.id) && !mine.has(t.id)) out.push({ thread: t.id, kind: 'thread', author: t.author, body: t.body, label: anchorLabel(t, 48) });
    for (const r of t.replies) {
      if (!seen.has(r.id) && !mine.has(r.id)) out.push({ thread: t.id, kind: 'reply', author: r.author, body: r.body, label: anchorLabel(t, 48) });
    }
  }
  return out;
}

/** The next open thread on the page after `active`, round the end (present mode's N). */
export function nextOpen(threads: PageThreadView[], resolution: Resolution, active: string | null): string | null {
  const open = threads.filter(t => !t.resolved && t.anchor && resolution.get(t.id)?.found !== false);
  if (!open.length) return null;
  const i = open.findIndex(t => t.id === active);
  return open[(i + 1) % open.length].id;
}

export function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
