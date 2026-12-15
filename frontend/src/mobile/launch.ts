// A home-screen shortcut or a share into the installed app while it is already
// open. The manifest's launch_handler (focus-existing)
// brings that window to the front on Chromium without navigating it; the URL
// arrives through window.launchQueue instead, and this routes it in place, so
// the open page keeps its state. Other browsers have no launchQueue.
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';

/** The manifest's start_url, under BrowserRouter's /termag basename. */
export const APP_START_PATH = '/app';

/**
 * The router state AppStart's redirect carries: the page was loaded at the
 * app icon's start_url, so the workspace URL it hands a tab to is still the
 * page's landing (MobileRedirectGate lands a phone in the chat only then).
 */
export const APP_START_LANDING = { appStart: true } as const;

export function isAppStartLanding(state: unknown): boolean {
  return typeof state === 'object' && state != null && (state as { appStart?: unknown }).appStart === true;
}

interface LaunchParams { targetURL?: string | null }
interface LaunchQueue { setConsumer(consumer: (params: LaunchParams) => void): void }

/**
 * Paths under /termag/ the backend serves itself (backend/src/index.ts), not
 * the SPA: a Project files link is the file, and the rest are API, socket,
 * auth, preview and static routes. The router has no page for any of them.
 */
const RAW_PREFIXES = ['/api/', '/ws/', '/auth/', '/p/', '/previews/', '/internal/', '/oauth/', '/health', '/sound-garden/'];

/** True when targetURL is a same-origin path the backend serves raw (see RAW_PREFIXES). */
export function isRawLaunch(targetURL: string | null | undefined, origin: string): boolean {
  if (!targetURL) return false;
  let target: URL;
  try { target = new URL(targetURL); } catch { return false; }
  if (target.origin !== origin || !target.pathname.startsWith('/termag/')) return false;
  const rest = target.pathname.slice('/termag'.length);
  return /^\/files\/[^/]+\//.test(rest) || RAW_PREFIXES.some(p => rest.startsWith(p));
}

/**
 * The router path a launch asks for (BrowserRouter's basename is /termag), or
 * null to stay put: no URL, another origin, outside the app, the page already
 * showing it (the first launch of a window names the page it loads), or the
 * app icon itself (start_url), which only brings the open window forward, or
 * a raw backend path such as a Project files link (the consumer opens that
 * in its own window instead, so the open page keeps its state).
 */
export function launchPath(
  targetURL: string | null | undefined,
  here: { origin: string; pathname: string; search: string },
): string | null {
  if (!targetURL) return null;
  let target: URL;
  try { target = new URL(targetURL); } catch { return null; }
  if (target.origin !== here.origin || !target.pathname.startsWith('/termag/')) return null;
  if (isRawLaunch(targetURL, here.origin)) return null;
  if (target.pathname === here.pathname && target.search === here.search) return null;
  if (target.pathname === `/termag${APP_START_PATH}`) return null;
  return `${target.pathname.slice('/termag'.length)}${target.search}`;
}

/**
 * Opens a raw backend URL in its own window. A launchQueue delivery carries no
 * transient user activation, so a popup blocker may refuse window.open; then
 * a small link (a real click is a gesture) offers the file, rather than
 * navigating this window, which is the bug. Hand-rolled DOM: it lives outside
 * React and LaunchPad's theme, on a path that rarely runs.
 */
export function openRaw(url: string, doc: Document = document): void {
  // 'noopener' makes window.open return null even on success, so it cannot
  // tell a blocked popup from an opened one: open without it, then sever the opener.
  const w = window.open(url, '_blank');
  if (w) { try { w.opener = null; } catch { /* cross-origin already */ } return; }
  const bar = doc.createElement('div');
  bar.setAttribute('role', 'status');
  bar.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:10px 16px;border-radius:8px;background:#161b22;color:#e6edf3;border:1px solid #30363d;font:14px var(--font-ui, system-ui, sans-serif);box-shadow:0 4px 16px rgba(0,0,0,.4)';
  const a = doc.createElement('a');
  a.href = url; a.target = '_blank'; a.rel = 'noopener';
  a.textContent = 'Open the file in a new window';
  a.style.cssText = 'color:#58a6ff;text-decoration:underline';
  a.addEventListener('click', () => bar.remove());
  bar.append(a);
  doc.body.append(bar);
  setTimeout(() => bar.remove(), 20000);
}

// The URL this window loaded, before any in-app redirect (to /login, say).
const loadedUrl = typeof window === 'undefined' ? '' : window.location.href;

export function useLaunchQueue(): void {
  const navigate = useNavigate();
  const latest = useRef(navigate);
  latest.current = navigate;
  useEffect(() => {
    const queue = (window as Window & { launchQueue?: LaunchQueue }).launchQueue;
    let first = true;
    queue?.setConsumer(params => {
      // A window's first launch names the page it loaded; the app has taken it from there.
      const loaded = first && params.targetURL === loadedUrl;
      first = false;
      if (loaded) return;
      if (isRawLaunch(params.targetURL, window.location.origin)) {
        // A file, not an app page: leave this window where it is.
        openRaw(params.targetURL!);
        return;
      }
      const path = launchPath(params.targetURL, window.location);
      if (path) latest.current(path);
    });
  }, []);
}
