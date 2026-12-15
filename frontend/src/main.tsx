import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { reloadForStaleChunk } from './utils/staleChunk';
import { startClientBeacon } from './buildInfo';
// Starts listening for beforeinstallprompt before the lazy /m chunk loads (mobile/install.ts).
import './mobile/install';
import { NAVIGATE_EVENT } from './mobile/push';
import { dropLoginParamsFromAddressBar } from './chat/uiMode';
// JetBrains Mono ships with the app (--font-mono in App.css), so code and terminals
// don't depend on the OS's `monospace` font, which some Linux and Windows setups map to a serif.
import '@fontsource-variable/jetbrains-mono/wght.css';
import '@fontsource-variable/jetbrains-mono/wght-italic.css';
import './App.css';

// A chunk or its CSS failed to preload: the orchestrator rolled to a new build
// while this page was open and the old chunk names are gone (utils/staleChunk.ts).
// Start the guarded reload, but never preventDefault(): that makes Vite resolve
// the import with undefined instead of rejecting, and React.lazy then crashes
// reading `.default`. The import still rejects; lazyChunk sees the reload under
// way and waits for it, and past the guard the app boundary shows its message.
window.addEventListener('vite:preloadError', () => {
  reloadForStaleChunk();
});

// Tell the backend which build this browser runs.
startClientBeacon();
// A notification click (public/sw.js) asks the open window to show a page.
// The phone client routes it in place (MobileApp listens for the event and
// cancels it); any other page, which has no such listener, just loads the URL.
navigator.serviceWorker?.addEventListener('message', (e) => {
  const data = e.data as { type?: string; url?: string } | null;
  if (data?.type !== 'termag:navigate' || typeof data.url !== 'string') return;
  let target: URL;
  try { target = new URL(data.url, window.location.origin); } catch { return; }
  if (target.origin !== window.location.origin || !target.pathname.startsWith('/termag/')) return;
  const routed = !window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: target, cancelable: true }));
  if (!routed) window.location.assign(target.href);
});
// addEventListener alone leaves the client message queue closed in WebKit
// (only onmessage or startMessages() opens it), so messages never arrive.
navigator.serviceWorker?.startMessages();

// Okta's app tile opens termag at /termag/?iss=…: take that out before the
// router reads the URL, so the landing is the bare workspace URL (chat/uiMode.ts).
dropLoginParamsFromAddressBar(window);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename="/termag">
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
