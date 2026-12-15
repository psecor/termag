// The browser's last explicitly selected UI, retained for preferences and telemetry.
// Routing is independent of this preference: / is chat and /labs is Lab.
import { recordProductEvent } from '../observability';

export const UI_MODE_KEY = 'termag-ui-mode';

export type UiMode = 'simple' | 'full';

type ReadStorage = Pick<Storage, 'getItem'> | null | undefined;
type WriteStorage = Pick<Storage, 'setItem'> | null | undefined;

export function readUiMode(storage: ReadStorage): UiMode {
  try { return storage?.getItem(UI_MODE_KEY) === 'simple' ? 'simple' : 'full'; } catch { return 'full'; }
}

export function writeUiMode(storage: WriteStorage, mode: UiMode): void {
  try { storage?.setItem(UI_MODE_KEY, mode); } catch { /* private mode */ }
}

function local(): Storage | null {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

export function currentUiMode(): UiMode { return readUiMode(local()); }

/** What this browser has recorded, or null when it has recorded nothing yet. */
function storedUiMode(): UiMode | null {
  try {
    const v = local()?.getItem(UI_MODE_KEY);
    return v === 'simple' || v === 'full' ? v : null;
  } catch { return null; }
}
// Told each time a visit records where it is, so the choice can be kept on
// the user as well (contexts/AuthContext.tsx).
const recorded = new Set<(mode: UiMode) => void>();
export function onUiModeRecorded(listener: (mode: UiMode) => void): () => void {
  recorded.add(listener);
  return () => { recorded.delete(listener); };
}

export function recordUiMode(mode: UiMode): void {
  const before = storedUiMode();
  writeUiMode(local(), mode);
  // A move between the simple UI and the workspace. Not a browser's
  // first visit, which has nothing to move from (first run has welcome.mode.chosen), nor adoptUiMode.
  if (before && before !== mode) recordProductEvent('ui.mode.switched', { 'termag.from': before, 'termag.to': mode });
  recorded.forEach(listener => listener(mode));
}

/** The user's kept choice, applied to this browser before any route reads it; not reported back. */
export function adoptUiMode(mode: UiMode): void { writeUiMode(local(), mode); }

/**
 * What an identity provider adds to the URL it opens termag at when a person
 * starts from its app tile (OpenID Connect's third-party-initiated login): the
 * Okta tile opens `/termag/?iss=https%3A%2F%2F<org>.okta.com`. The ALB has
 * signed the person in by the time the page loads, so termag never reads them,
 * and a landing that carries them is still the bare workspace URL.
 */
export const LOGIN_INITIATION_PARAMS = ['iss', 'login_hint', 'target_link_uri'] as const;

/** A query string without the login-initiation parameters; '' when nothing else is left. */
export function withoutLoginParams(search: string): string {
  if (!search || search === '?') return '';
  const sp = new URLSearchParams(search);
  if (!LOGIN_INITIATION_PARAMS.some(k => sp.has(k))) return search;
  for (const k of LOGIN_INITIATION_PARAMS) sp.delete(k);
  const rest = sp.toString();
  return rest ? `?${rest}` : '';
}

/**
 * Takes the login-initiation parameters out of the address bar, before the
 * router reads it (main.tsx), so the workspace doesn't carry `?iss=` into every
 * URL it writes (`?iss=…&project=…`), where a reload or a bookmark would make
 * it a deep link. The history entry's state is kept, so the router still sees
 * the page's first location.
 */
export function dropLoginParamsFromAddressBar(win: Pick<Window, 'location' | 'history'>): void {
  try {
    const search = withoutLoginParams(win.location.search);
    if (search === win.location.search) return;
    win.history.replaceState(win.history.state, '', `${win.location.pathname}${search}${win.location.hash}`);
  } catch { /* a sandboxed frame or a test stub: the URL just keeps them */ }
}

/** The router path (BrowserRouter's basename is /termag) plus query of a page URL, login-initiation parameters left out. */
export function routerEntry(loc: { pathname: string; search: string }): string {
  const path = loc.pathname.replace(/^\/termag(?=\/|$)/, '') || '/';
  return `${path}${withoutLoginParams(loc.search)}`;
}

export const LAB_PARAM = 'lab';

let entry: string | null = typeof window !== 'undefined' ? routerEntry(window.location) : null;

export function pageEntry(): string | null { return entry; }
export function leavePageEntry(): void { entry = null; }

export const INITIAL_LOCATION_KEY = 'default';

/** A router navigation ends the initial page entry, including one before Lab mounts. */
export function notePageLocation(key: string): void {
  if (key !== INITIAL_LOCATION_KEY) leavePageEntry();
}
