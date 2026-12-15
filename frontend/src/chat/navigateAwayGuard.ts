// The prompt before leaving the page while messages wait in this browser: a
// chat's pre-ready queue (chat/newChat.ts, localStorage — a send that failed
// because the box's agent was offline is queued here too) or a held list
// (chat/heldMessages.ts, the tab's sessionStorage). Those go only from this
// browser, so closing the tab would drop them. A message the orchestrator
// holds is not this browser's to send, and does not
// hold the page. The browser shows its own dialog and chooses its wording;
// nothing here can.
//
// One exception: an expired sign-in must not block its own fix. Signing back
// in is a reload (ConnectionContext's reauthenticate → edgeLogin), and every
// click or key on the signed-out takeover starts one, so prompting then would
// put the browser's dialog over the sign-in prompt and strand the person
// between the two. A reload keeps both stores anyway — the queue lives in
// localStorage, a held list in this tab's sessionStorage — so while the edge
// session is expired (utils/edgeSession.ts) the page lets navigation through.
import { useEffect } from 'react';
import { QUEUED_PREFIX } from './newChat';
import { HELD_PREFIX } from './heldMessages';
import { isEdgeSignedOut, onEdgeSessionChange } from '../utils/edgeSession';

type Store = Pick<Storage, 'getItem' | 'key' | 'length'> | null | undefined;

/** Whether any message waits in these stores: a queued send, or a held list with rows. */
export function pendingLocalSends(queued: Store, held: Store): boolean {
  for (const store of [queued, held]) {
    if (!store) continue;
    try {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k == null) continue;
        if (k.startsWith(QUEUED_PREFIX)) {
          if ((store.getItem(k) ?? '').trim() !== '') return true;
        } else if (k.startsWith(HELD_PREFIX)) {
          // An unreadable list holds nothing, as readStored answers nothing for
          // one this version can't read (chat/heldMessages.ts).
          try {
            const rows: unknown = JSON.parse(store.getItem(k) ?? '[]');
            if (Array.isArray(rows) && rows.length > 0) return true;
          } catch { /* an unreadable list holds nothing */ }
        }
      }
    } catch { /* an unreachable store holds nothing this page can act on */ }
  }
  return false;
}

/** What still waits in this browser, or false when storage is unreachable: the access itself can throw (a SecurityError with site data blocked), and neither a sign-out nor a leave may turn into an error over it. */
export function pendingSendsInThisBrowser(): boolean {
  try {
    if (typeof localStorage === 'undefined' || typeof sessionStorage === 'undefined') return false;
    return pendingLocalSends(localStorage, sessionStorage);
  } catch { return false; }
}

/**
 * Whether leaving the page asks first: a message waits in this browser and the
 * edge session is not expired. While it is, the sign-in itself is a reload and
 * must go through (see the note at the top of this file).
 */
export function promptsOnLeave(signedOut: boolean, pendingSends: boolean): boolean {
  return !signedOut && pendingSends;
}

/** The beforeunload prompt while a message waits in this browser. Mounted once, for the whole chat app. */
export function useNavigateAwayGuard(): void {
  useEffect(() => {
    // Read once per event, from this tab's view of the shared mark; a tab
    // thawing in the background learns of a sign-out through the `storage`
    // event, which lands here too.
    let signedOut = isEdgeSignedOut();
    const off = onEdgeSessionChange(() => { signedOut = isEdgeSignedOut(); });
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!promptsOnLeave(signedOut, pendingSendsInThisBrowser())) return;
      // Both, for the browsers that read one or the other; the text is theirs.
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      off();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);
}
