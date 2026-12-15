// termag desktop's links (the T3 Code fork).
//
// A pull request: the desktop reads `t3code://new?pr=<PR URL>` itself. It opens
// the PR's thread if it has one, else offers to check the PR out in a new
// worktree of the project on its repository, or to clone the repository first.
// Nothing runs on the PR's code until the person agrees.
//
// A session's project: `t3code://termag/projects/<id>` (the fork's
// TermagProjectLinkDialog). The desktop finds the project's box, asks before
// starting or reconnecting it, opens a new thread in the project, and offers
// to import its termag chats. It opens the project's own checkout, and the
// import reads that checkout's chats only, so only main's sessions offer it;
// a collaborator's shared project isn't on their boxes, so theirs don't.

/** The termag desktop link that opens `repo`'s PR `number`. */
export function desktopPrHref(repo: string, number: number): string {
  return `t3code://new?${new URLSearchParams({ pr: `https://github.com/${repo}/pull/${number}` }).toString()}`;
}

/** The termag desktop link that opens a session's project, or null where the desktop can't. */
export function desktopSessionHref(session: { projectId: string; workstream: string; shared: boolean }): string | null {
  if (session.shared || session.workstream !== 'main') return null;
  return `t3code://termag/projects/${encodeURIComponent(session.projectId)}`;
}

/** Where termag desktop is downloaded: its GitHub releases (example-org/termag-desktop), where each build is published. */
export const DESKTOP_RELEASES_URL = 'https://github.com/example-org/termag-desktop/releases/latest';

/** How long the page must keep focus, visible, after a desktop link before we say the app didn't open. */
export const DESKTOP_OPEN_WAIT_MS = 1500;

/**
 * A custom scheme can't be detected, so: once `href` has been followed, the
 * page that is still focused and visible `delayMs` later means nothing took
 * it. An app that opens blurs the window or hides the page, which cancels
 * the wait. Returns a cancel for the caller's own teardown.
 */
export function watchDesktopOpen(
  onMissing: () => void,
  { win = window, doc = document, delayMs = DESKTOP_OPEN_WAIT_MS }: { win?: Window; doc?: Document; delayMs?: number } = {},
): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    win.removeEventListener('blur', cancel);
    doc.removeEventListener('visibilitychange', onVisibility);
  };
  function onVisibility() { if (doc.visibilityState === 'hidden') cancel(); }
  win.addEventListener('blur', cancel);
  doc.addEventListener('visibilitychange', onVisibility);
  timer = setTimeout(() => {
    const stayed = !done && doc.visibilityState === 'visible' && doc.hasFocus();
    cancel();
    if (stayed) onMissing();
  }, delayMs);
  return cancel;
}

// The link whose app didn't open, for the dialog that says how to get termag desktop (DesktopMissingDialog).
type Listener = () => void;
let missing: string | null = null;
// The one wait in flight: a newer link, or dismissing the dialog, ends it so it can't raise the dialog late.
let cancelPending: (() => void) | null = null;
const listeners = new Set<Listener>();
function setMissing(href: string | null) { missing = href; listeners.forEach(l => l()); }
export const desktopMissingStore = {
  subscribe(l: Listener) { listeners.add(l); return () => { listeners.delete(l); }; },
  get: () => missing,
  dismiss: () => { cancelPending?.(); cancelPending = null; setMissing(null); },
};

/** For a link the browser follows itself (a menu's href item): starts the wait that raises the dialog if the app doesn't open. */
export function expectDesktopOpen(href: string): void {
  cancelPending?.();
  cancelPending = watchDesktopOpen(() => { cancelPending = null; setMissing(href); });
}

/**
 * Follows a desktop link from a menu that runs a callback rather than
 * rendering a link: as a link click, so the browser hands the scheme to its
 * handler and the page stays. If nothing takes the link, the dialog says how
 * to install termag desktop, with Try again.
 */
export function openDesktopLink(href: string): void {
  expectDesktopOpen(href);
  const link = document.createElement('a');
  link.href = href;
  link.click();
}
