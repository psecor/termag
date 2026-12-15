// What an inbox item says. Pure.
import type { InboxActor, InboxItem } from '../services/api';

/** "Maya Chen", "your agent", "Hal's agent"; `withBox` adds where another person's agent runs. */
export function actorName(a: InboxActor, withBox = false): string {
  if (!a.agent) return a.name;
  if (a.agent.mine) return 'your agent';
  const whose = `${a.name}'s agent`;
  return withBox && a.agent.box ? `${whose} on ${a.agent.box}` : whose;
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? 'Someone';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export interface Headline {
  /** Who, as the names to set in bold. */
  who: string[];
  /** What they did, after the names. */
  what: string;
}

/** Who did what: "Maya Chen and your agent" "replied in your thread"; "Your agent" "started a thread on your page". */
export function headline(item: InboxItem): Headline {
  if (item.reason === 'new-thread') return { who: capitalFirst([actorName(item.startedBy, true)]), what: 'started a thread on your page' };
  const single = item.actors.length === 1;
  const who = item.actors.length ? item.actors.map(a => actorName(a, single)) : ['Someone'];
  return { who: capitalFirst(who), what: item.yourThread ? 'replied in your thread' : "replied in a thread you're in" };
}

/** The line starts a sentence: "your agent" first is "Your agent". */
function capitalFirst(who: string[]): string[] {
  const [first, ...rest] = who;
  return first ? [first.charAt(0).toUpperCase() + first.slice(1), ...rest] : who;
}

/** The headline as one line, for an accessible name. */
export function headlineText(item: InboxItem): string {
  const h = headline(item);
  return `${joinNames(h.who)} ${h.what}`;
}

/** The newest comment's writer, before its text, when the item names more than one: "Maya:". */
export function bodyPrefix(item: InboxItem): string | null {
  if (!item.bodyBy || (item.actors.length <= 1 && item.reason !== 'new-thread') || (item.reason === 'new-thread' && item.count <= 1)) return null;
  const a = item.bodyBy;
  if (a.agent) return a.agent.mine ? 'Your agent' : `${a.name.split(/\s+/)[0]}'s agent`;
  return a.name.split(/\s+/)[0] || a.name;
}

/** The page's link in the simple UI, focused on the thread, with how many comments are new there. */
export function threadHref(item: Pick<InboxItem, 'space' | 'path' | 'thread' | 'count'>): string {
  const path = item.path.split('/').map(encodeURIComponent).join('/');
  const q = new URLSearchParams({ thread: item.thread });
  if (item.count > 0) q.set('new', String(item.count));
  return `/f/${encodeURIComponent(item.space)}/${path}?${q.toString()}`;
}

/** The bell's accessible name: "Inbox, 3 unread". */
export function bellLabel(unread: number): string {
  return unread > 0 ? `Inbox, ${unread} unread` : 'Inbox';
}

/** The badge's text: the count, 99+ past 99. */
export function badgeText(unread: number): string {
  return unread > 99 ? '99+' : String(unread);
}
