// The ⌘K palette's list: every selectable thing in
// display order, so ↑/↓ walk all of it. Pure so the ordering is testable.
import type { InboxRow } from '../mobile/inbox';
import type { PaneSearchHit, PaneSearchResult, PrRow } from '../services/api';
import { STATUS_LABEL, type AgentStatusValue } from '../types';

/** Opens the ⌘K palette from elsewhere on the page (the PR overlay's Search… and `/`). */
export const OPEN_PALETTE_EVENT = 'termag:open-palette';
export interface OpenPaletteDetail { via: 'prs-overlay' }

/** A command the palette runs, such as Branch off…, listed under Actions when the query matches it. */
export interface PaletteAction {
  id: string;
  label: string;
  /** What it acts on, beside the label: the project's name. */
  detail?: string;
  /** More words that find it. */
  keywords?: string[];
  /** Its LaunchPad icon, where the palette draws one (the simple UI's, pages/chat/ChatPalette.tsx). */
  icon?: string;
  /** Its own shortcut, shown at the row's end (⌘⇧O for New session). */
  keys?: string;
  /** Listed, but can't run now; `detail` says why. */
  disabled?: boolean;
  /** Also listed under Commands while nothing is typed, after the recents. */
  suggested?: boolean;
  run: () => void;
}

export type PaletteItem =
  | { kind: 'action'; action: PaletteAction }
  /** `note`: why a PR query found it, such as "Opened example-org/termag#123" (utils/prSessions.ts). */
  | { kind: 'row'; row: InboxRow; note?: string }
  | { kind: 'pr'; row: PrRow }
  | { kind: 'cta'; q: string }
  | { kind: 'hit'; hit: PaneSearchHit; q: string }
  | { kind: 'recent-query'; q: string };

export interface PaletteInput {
  /** The trimmed query. */
  q: string;
  /** Actions matching the query (matchActions). */
  actions: PaletteAction[];
  history: string[];
  recent: InboxRow[];
  /** The actions to list while nothing is typed (`suggested`), after the recents. */
  suggested?: PaletteAction[];
  /** Sessions matching the query: those linked to the PR it names first (utils/prSessions.ts), then searchRows'. */
  hits: InboxRow[];
  /** What to say of a hit by its row key: how it is linked to the PR the query names. */
  notes?: ReadonlyMap<string, string>;
  /** Pull requests matching the query, from every lane (searchPrRows). */
  prs?: PrRow[];
  /** The query the pane search last ran for, if any. */
  paneQuery: string | null;
  /** That search's result, once done. */
  paneResult: PaneSearchResult | null;
}

/**
 * Empty query: recent searches, then recent sessions, then any suggested
 * actions (after the recents, so ⌘K Enter still reopens the latest). Otherwise: the matching
 * actions first (so ⌘K, b, Enter branches off), then the matching sessions,
 * then the matching pull requests, then the pane-text hits for this query, or — before a pane search
 * has run for it — the "Search pane text for …" item (2+ characters, as the
 * route requires).
 */
export function paletteItems({ q, actions, history, recent, suggested = [], hits, notes, prs = [], paneQuery, paneResult }: PaletteInput): PaletteItem[] {
  if (!q) {
    return [
      ...history.map(h => ({ kind: 'recent-query' as const, q: h })),
      ...recent.map(row => ({ kind: 'row' as const, row })),
      ...suggested.map(action => ({ kind: 'action' as const, action })),
    ];
  }
  const out: PaletteItem[] = [
    ...actions.map(action => ({ kind: 'action' as const, action })),
    ...hits.map(row => {
      const note = notes?.get(row.key);
      return note ? { kind: 'row' as const, row, note } : { kind: 'row' as const, row };
    }),
    ...prs.map(row => ({ kind: 'pr' as const, row })),
  ];
  if (paneQuery === q && paneResult) out.push(...paneResult.hits.map(hit => ({ kind: 'hit' as const, hit, q })));
  else if (paneQuery !== q && q.length >= 2) out.push({ kind: 'cta', q });
  return out;
}

/**
 * The actions the query finds. A matched action takes the top slot, so Enter
 * runs it instead of opening the first session; short queries are the ones
 * most likely meant for a session name, so they only match the start of the
 * label (`b`, `br` find Branch off…). From MIN_WORD_MATCH characters on, the
 * start of a keyword or of any word matches too (`off`, `workst`). An empty
 * query finds none.
 */
export const MIN_WORD_MATCH = 3;

export function matchActions(actions: PaletteAction[], q: string): PaletteAction[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/);
  const finds = (a: PaletteAction) => {
    if (a.label.toLowerCase().startsWith(needle)) return true;
    if (needle.length < MIN_WORD_MATCH) return false;
    return [a.label, ...(a.keywords ?? [])].some(t => t.toLowerCase().startsWith(needle) || words(t).some(w => w.startsWith(needle)));
  };
  return actions.filter(finds);
}

/**
 * The custom event for opening an item: which kind, and for an
 * action its id. The query's length, never its text, which can name projects
 * and sessions.
 */
export function paletteSelectEvent(item: PaletteItem, q: string): { key: string; data: Record<string, string | number> } {
  if (item.kind === 'action') return { key: 'palette-action', data: { action: item.action.id, queryLength: q.length } };
  return { key: 'palette-select', data: { kind: item.kind, queryLength: q.length } };
}

/** Keep a highlight inside a list that shrank under it. */
export function clampIndex(i: number, length: number): number {
  return Math.max(0, Math.min(i, length - 1));
}

/**
 * The highlight's index once the list changed under it for the same query: the item it was on, where
 * that moved to (results that arrive late land above it), else clamped.
 */
export function followIndex<T>(before: readonly T[], i: number, after: readonly T[], keyOf: (it: T) => string): number {
  const was = before[i];
  const at = was ? after.findIndex(it => keyOf(it) === keyOf(was)) : -1;
  return at >= 0 ? at : clampIndex(i, after.length);
}

/** A pane hit's status for its glyph; the field is a wide string, so only own keys count. */
export function hitStatus(status: string): AgentStatusValue {
  return Object.prototype.hasOwnProperty.call(STATUS_LABEL, status) ? (status as AgentStatusValue) : 'not_running';
}
