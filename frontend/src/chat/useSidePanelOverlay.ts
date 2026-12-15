// The narrow window's side panel overlay (ChatApp.tsx), open or shut in each
// session (chat/sidePanel.ts sidePanelPlace) as it was last left in this
// browser tab: a list in sessionStorage (SIDE_PANEL_OVERLAY_KEY), so switching
// to another session and back reopens the first one's tools on its tab, while
// a fresh open of the app (a push's tap, a new tab) lands on the chat. Every
// other place (a space's file views and new tab, an automation's page, the
// agents in no space) starts each page with it shut, as before (open on that
// one page only, never stored): you went there to see what you picked, and the
// overlay would cover it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { readOpenSidePanels, SIDE_PANEL_OVERLAY_KEY, withSidePanelOpen, writeOpenSidePanels } from './sidePanel';

function sessionStore(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

export type SetOverlayOpen = (next: boolean | ((open: boolean) => boolean)) => void;

export function useSidePanelOverlay(place: string | null, pathname: string): [boolean, SetOverlayOpen] {
  const session = place?.startsWith('session:') === true;
  // A session's: the list in sessionStorage.
  const [places, setPlaces] = useState<string[]>(() => readOpenSidePanels(sessionStore(), SIDE_PANEL_OVERLAY_KEY));
  // The list as last set, so two changes before a render both land.
  const placesNow = useRef(places);
  // Any other place's: open on this one page only (its place and path), never stored, so another page, or a
  // reload, renders it shut from the first paint.
  const page = place ? `${place}\n${pathname}` : null;
  const [openPage, setOpenPage] = useState<string | null>(null);
  const openPageNow = useRef(openPage);
  // Leaving that page forgets it, during the render that leaves (React's adjust-state-on-prop-change), so coming
  // back to it later starts shut too.
  const [lastPage, setLastPage] = useState(page);
  if (lastPage !== page) {
    setLastPage(page);
    if (openPage !== null) setOpenPage(null);
  }
  useEffect(() => { openPageNow.current = openPage; }, [openPage]);
  const setOpen = useCallback<SetOverlayOpen>(next => {
    if (!place || !page) return;
    if (!session) {
      const was = openPageNow.current === page;
      const open = typeof next === 'function' ? next(was) : next;
      if (open === was) return;
      openPageNow.current = open ? page : null;
      setOpenPage(openPageNow.current);
      return;
    }
    const was = placesNow.current.includes(place);
    const open = typeof next === 'function' ? next(was) : next;
    if (open === was) return;
    const list = withSidePanelOpen(placesNow.current, place, open);
    placesNow.current = list;
    setPlaces(list);
    writeOpenSidePanels(sessionStore(), list, SIDE_PANEL_OVERLAY_KEY);
  }, [place, page, session]);
  // A visit to a session it's open in keeps it the most recent, so one in use doesn't age out of the last 50.
  useEffect(() => {
    if (!session || !place || placesNow.current[0] === place || !placesNow.current.includes(place)) return;
    const list = withSidePanelOpen(placesNow.current, place, true);
    placesNow.current = list;
    setPlaces(list);
    writeOpenSidePanels(sessionStore(), list, SIDE_PANEL_OVERLAY_KEY);
  }, [place, session]);
  const open = place == null ? false : session ? places.includes(place) : openPage === page;
  return [open, setOpen];
}
