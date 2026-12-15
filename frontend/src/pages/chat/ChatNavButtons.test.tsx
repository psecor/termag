// @vitest-environment jsdom
// Back and Forward in a chat header: disabled where the app's history has nowhere to go, and walking it when not.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BrowserRouter, MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatChromeProvider, type ChatChrome } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { resetRouteHistoryForTests, useTrackRouteHistory } from '../../chat/routeHistory';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let path = '';
let go: (to: string) => void = () => {};

// ChatApp keeps the fallback's counter for every page.
function Tracker() { useTrackRouteHistory(); return null; }

function Probe() {
  path = useLocation().pathname;
  const navigate = useNavigate();
  go = to => navigate(to);
  return null;
}

const chrome = (refresh: boolean): ChatChrome => ({ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh });
function render(refresh = true) {
  act(() => root.render(
    <MemoryRouter initialEntries={['/c/a']}>
      <ChatChromeProvider value={chrome(refresh)}><ChatNavButtons /><Probe /></ChatChromeProvider>
    </MemoryRouter>,
  ));
}
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const press = (name: string) => act(() => { button(name)!.click(); });

beforeEach(() => {
  resetRouteHistoryForTests();
  // MemoryRouter cases read no router index: none left from a BrowserRouter case.
  window.history.replaceState(null, '', '/');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('ChatNavButtons', () => {
  it('starts with nowhere to go back to, and goes back to the page before once there is one', () => {
    render();
    expect(button('Back')!.disabled).toBe(true);
    expect(button('Forward')!.disabled).toBe(true);
    act(() => go('/c/b'));
    expect(button('Back')!.disabled).toBe(false);
    press('Back');
    expect(path).toBe('/c/a');
  });

  it("counts a redirect on the first page as the first page: Back stays off, and Forward comes on after a Back", async () => {
    window.history.replaceState(null, '', '/start');
    act(() => root.render(
      <BrowserRouter>
        <ChatChromeProvider value={chrome(true)}>
          <Routes><Route path="/start" element={<Navigate to="/c/a" replace />} /><Route path="*" element={<><Tracker /><ChatNavButtons /><Probe /></>} /></Routes>
        </ChatChromeProvider>
      </BrowserRouter>,
    ));
    expect(path).toBe('/c/a');
    expect(button('Back')!.disabled).toBe(true);
    act(() => go('/c/b'));
    expect(button('Back')!.disabled).toBe(false);
    expect(button('Forward')!.disabled).toBe(true);
    await act(async () => { window.history.back(); await new Promise(r => setTimeout(r, 50)); });
    expect(path).toBe('/c/a');
    expect(button('Back')!.disabled).toBe(true);
    // jsdom has no Navigation API: the counter's.
    expect(button('Forward')!.disabled).toBe(false);
  });

  it("starts with nothing ahead on a fresh load, and again after a return from the back-forward cache", async () => {
    window.history.replaceState(null, '', '/c/a');
    act(() => root.render(
      <BrowserRouter>
        <ChatChromeProvider value={chrome(true)}><Tracker /><ChatNavButtons /><Probe /></ChatChromeProvider>
      </BrowserRouter>,
    ));
    act(() => go('/c/b'));
    await act(async () => { window.history.back(); await new Promise(r => setTimeout(r, 50)); });
    expect(button('Forward')!.disabled).toBe(false);
    // Back from another site, out of the back-forward cache: what was ahead may be that site now.
    act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    expect(button('Forward')!.disabled).toBe(true);
  });

  it('asks a page with a guard before it moves', () => {
    let asked: (() => void) | null = null;
    act(() => root.render(
      <MemoryRouter initialEntries={['/c/a']}>
        <ChatChromeProvider value={chrome(true)}><ChatNavButtons guard={go => { asked = go; }} /><Probe /></ChatChromeProvider>
      </MemoryRouter>,
    ));
    act(() => go('/c/b'));
    press('Back');
    expect(asked).not.toBeNull();
    expect(path).toBe('/c/b');
    act(() => asked!());
    expect(path).toBe('/c/a');
  });

  it('is the refresh chrome only', () => {
    render(false);
    expect(host.querySelector('.chat-nav')).toBeNull();
  });
});
