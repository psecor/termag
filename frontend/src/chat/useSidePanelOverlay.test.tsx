// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SIDE_PANEL_OVERLAY_KEY } from './sidePanel';
import { useSidePanelOverlay, type SetOverlayOpen } from './useSidePanelOverlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let open = false;
let setOpen: SetOverlayOpen = () => {};

function Probe({ place, pathname }: { place: string | null; pathname: string }) {
  [open, setOpen] = useSidePanelOverlay(place, pathname);
  return null;
}
const at = (place: string | null, pathname = '/c/p1') => act(() => root.render(<Probe place={place} pathname={pathname} />));

beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('useSidePanelOverlay', () => {
  it('starts shut in a place it was never opened in', () => {
    at('session:p1|main');
    expect(open).toBe(false);
  });

  it('reopens a session left open after a visit to another, which keeps its own', () => {
    at('session:p1|main');
    act(() => setOpen(true));
    expect(open).toBe(true);
    // ?ws= alone: same pathname, another place.
    at('session:p1|ws2');
    expect(open).toBe(false);
    at('session:p1|main');
    expect(open).toBe(true);
    act(() => setOpen(o => !o));
    expect(open).toBe(false);
  });

  it('is remembered in this tab (sessionStorage), so a reload reopens it', () => {
    at('session:p1|main');
    act(() => setOpen(true));
    expect(JSON.parse(sessionStorage.getItem(SIDE_PANEL_OVERLAY_KEY)!)).toEqual(['session:p1|main']);
    act(() => root.unmount());
    root = createRoot(host);
    at('session:p1|main');
    expect(open).toBe(true);
  });

  it('shuts on another page in the same place, so it never covers the file just picked', () => {
    at('space:docs', '/f/docs/a.md');
    act(() => setOpen(true));
    expect(open).toBe(true);
    at('space:docs', '/f/docs/b.md');
    expect(open).toBe(false);
  });

  it("starts shut on a space's page even where it was left open, so a file picked from a session isn't covered", () => {
    at('space:docs', '/f/docs/a.md');
    act(() => setOpen(true));
    at('session:p1|main');
    act(() => setOpen(true));
    // Picking a file in the session's Files goes to its page, in the space.
    at('space:docs', '/f/docs/a.md');
    expect(open).toBe(false);
    // A reload there too: never stored, so never painted open.
    act(() => setOpen(true));
    expect(JSON.parse(sessionStorage.getItem(SIDE_PANEL_OVERLAY_KEY)!)).toEqual(['session:p1|main']);
    act(() => root.unmount());
    root = createRoot(host);
    at('space:docs', '/f/docs/a.md');
    expect(open).toBe(false);
    // The session still reopens.
    at('session:p1|main');
    expect(open).toBe(true);
  });

  it('keeps a session it is open in the most recent on each visit, so it never ages out while in use', () => {
    at('session:p1|main');
    act(() => setOpen(true));
    at('session:p2|main');
    act(() => setOpen(true));
    expect(JSON.parse(sessionStorage.getItem(SIDE_PANEL_OVERLAY_KEY)!)[0]).toBe('session:p2|main');
    at('session:p1|main');
    expect(JSON.parse(sessionStorage.getItem(SIDE_PANEL_OVERLAY_KEY)!)[0]).toBe('session:p1|main');
  });

  it('does nothing where there is no place', () => {
    at(null);
    act(() => setOpen(true));
    expect(open).toBe(false);
    expect(sessionStorage.getItem(SIDE_PANEL_OVERLAY_KEY)).toBeNull();
  });
});
