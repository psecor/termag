// A file tab's Open in new window (docs: .termy mocks/pane-popout plan, PR 0): the file's own route,
// `/f/<space>/<path>`, with `?window`, in a popup. A file can have any number of views, so nothing is handed
// over: the panel keeps showing it, and each press opens a fresh window. No named window is reused: a name another
// page in the browsing context group could hold would let it take the window over (Cursor's security review,
// #2846), and a reused one would have to be told apart from a page that kept its name. In the window the route is
// just the file (ChatApp drops the sidebar and the side panel; SpaceFileView its tab controls) and records no tab, so
// the main window's tab list doesn't grow one.
import { itemHref } from './openItems';

export const FILE_WINDOW_PARAM = 'window';

/** Whether this route is a file's own window. */
export function isFileWindow(search: string): boolean {
  return new URLSearchParams(search).has(FILE_WINDOW_PARAM);
}

/** The window's path inside the app (the router's), e.g. `/f/scratch/plan.html?window`. */
export function fileWindowPath(space: string, path: string): string {
  return `${itemHref({ kind: 'file', space, path })}?${FILE_WINDOW_PARAM}`;
}

const WIDTH = 1000;
const HEIGHT = 780;

/**
 * Opens the file in a window of its own, a fresh popup whose opener is this page (Bring it back focuses it).
 * `base` is the app's base URL (import.meta.env.BASE_URL, `/termag/`).
 */
export function openFileWindow(space: string, path: string, base: string = import.meta.env.BASE_URL): void {
  const url = `${base.replace(/\/$/, '')}${fileWindowPath(space, path)}`;
  window.open(url, '_blank', `popup,width=${WIDTH},height=${HEIGHT}`)?.focus();
}
