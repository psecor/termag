// A thread to open when the page loads: `?thread=<id>` on the file
// view's URL, from an inbox item (and later a push or a Slack button), with `new=<n>`, how many of its comments are new.
// The file view provides it to the comment layer under it; a side panel's file tab provides none.
import { createContext } from 'react';

export interface PageFocus {
  thread: string;
  /** How many of the thread's newest comments are new: the "N new" line goes above them. 0: no line. */
  fresh: number;
  /** The navigation that asked (the router location's key): each click on an inbox item is a new one, even to the same URL. */
  key: string;
}

export const PageFocusContext = createContext<PageFocus | null>(null);

/** The focus a URL's query asks for, or null. */
export function parsePageFocus(search: URLSearchParams, key = ''): PageFocus | null {
  const thread = search.get('thread');
  if (!thread || thread.length > 64 || !/^[A-Za-z0-9_-]+$/.test(thread)) return null;
  const n = Number(search.get('new'));
  return { thread, fresh: Number.isInteger(n) && n > 0 && n < 1000 ? n : 0, key };
}

/** Where the "N new" line goes among a thread's comments (its first one is 0): before the newest `fresh`, or nowhere. */
export function newLineAt(total: number, fresh: number): number | null {
  if (fresh <= 0 || fresh >= total) return null;
  return total - fresh;
}
