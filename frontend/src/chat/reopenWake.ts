/**
 * Reopening an archived chat whose box is asleep (box-wake-on-action-enabled; RFC "Don't make people wait
 * on a box", row 4). The chat opens at once, read only, with its box's status, and goes live once the box is up and
 * the reopen takes. This is the tab's record of those reopens: which chats are waiting on their box, which box, and
 * why one failed. `useReopenWakes` (mounted once, in ChatApp) asks the reopen of each until it takes, and
 * ChatRoute draws `ReopeningChatView` for a chat here that isn't in the live list yet.
 *
 * Kept in sessionStorage, so a reload of the tab carries on with the wake rather than showing a missing chat.
 */

export interface ReopenWake {
  /** The chat's name, for the view's header. */
  name: string;
  boxId: string | null;
  boxName: string;
  /** The reopen's refusal, in the route's words: the view says it and offers Back. */
  error?: string;
  /**
   * The reopen took and the live list was read again. Kept until that list holds the chat (useReopenWakes clears
   * it then), so ChatRoute never falls between this view and the live chat onto a missing conversation.
   */
  opened?: true;
}

const KEY = 'termag.reopenWakes';

/** Box statuses a reopen opens the chat at once on, read only: asleep, or already on its way up. */
const OPENS_AT_ONCE = new Set(['stopped', 'hibernated', 'starting']);

/** Whether a reopen of a chat whose box reads `status` opens the chat now and wakes the box there. */
export function wakeOpensAtOnce(flagOn: boolean, status: string | null | undefined): boolean {
  return flagOn && status != null && OPENS_AT_ONCE.has(status);
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function load(): Record<string, ReopenWake> {
  try {
    const raw = storage()?.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, ReopenWake> : {};
  } catch {
    return {};
  }
}

let wakes: Record<string, ReopenWake> = load();
const listeners = new Set<() => void>();

function publish(next: Record<string, ReopenWake>): void {
  wakes = next;
  try {
    const s = storage();
    if (s) {
      if (Object.keys(next).length) s.setItem(KEY, JSON.stringify(next));
      else s.removeItem(KEY);
    }
  } catch { /* a full or blocked store: this tab still has it */ }
  listeners.forEach(l => l());
}

export function subscribeReopenWakes(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function reopenWakesSnapshot(): Record<string, ReopenWake> {
  return wakes;
}

export function readReopenWake(chatId: string): ReopenWake | null {
  return wakes[chatId] ?? null;
}

export function saveReopenWake(chatId: string, wake: ReopenWake): void {
  publish({ ...wakes, [chatId]: wake });
}

/** The reopen took (the chat is live), or the person left a failed one. */
export function clearReopenWake(chatId: string): void {
  if (!(chatId in wakes)) return;
  const next = { ...wakes };
  delete next[chatId];
  publish(next);
}

/** The reopen took: no longer asked, and cleared once the live list has the chat. */
export function openReopenWake(chatId: string): void {
  const wake = wakes[chatId];
  if (!wake || wake.opened) return;
  publish({ ...wakes, [chatId]: { ...wake, opened: true } });
}

/** The reopen was refused: kept, with why, so the open view says so; it is no longer asked. */
export function failReopenWake(chatId: string, error: string): void {
  const wake = wakes[chatId];
  if (!wake) return;
  publish({ ...wakes, [chatId]: { ...wake, error } });
}

/** The ids still being asked (not failed, not yet taken), in a stable order: the hook's dependency. */
export function pendingReopenIds(all: Record<string, ReopenWake>): string[] {
  return Object.keys(all).filter(id => !all[id].error && !all[id].opened).sort();
}

/** The view's status line: the wake by the box's name, then the agent connecting, or why it failed. */
export function reopenWakeLine(wake: ReopenWake, status: string | null | undefined): string {
  if (wake.error) return `Couldn't reopen this session: ${wake.error}`;
  if (wake.opened || status === 'awaiting-agent' || status === 'ready') return `Connecting to ${wake.boxName}…`;
  return `Waking ${wake.boxName}…`;
}

/** For tests: drop everything, here and in storage. */
export function resetReopenWakesForTests(): void {
  publish({});
}
