// Recovering from a deploy that happened under an open page.
//
// Every built asset carries a content hash in its name, and the orchestrator
// is replaced wholesale on each roll, so the new instance only has the new
// names. A page loaded before the roll still holds the old main bundle, which
// imports the old chunk names when a lazy route (the phone client, Settings,
// the dashboard…) is first visited. The server answers an unknown path under
// the app with the SPA page itself, so the import rejects with a module /
// MIME error and, without a boundary, React unmounts everything: a blank
// screen that a reload fixes. These helpers make that reload automatic,
// once, and give the boundary a way to tell this case from a real crash.
//
// Every React.lazy goes through lazyChunk below. Never call preventDefault()
// on Vite's `vite:preloadError`: Vite's preload helper then resolves the import
// with undefined instead of rejecting, React.lazy reads `.default` of it, and
// the app boundary shows "Cannot read properties of undefined (reading
// 'default')" (Safari: "j._result.default") instead of reloading.

import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

/** sessionStorage key: when this tab last reloaded for a stale chunk. */
export const RELOAD_GUARD_KEY = 'termag-chunk-reload-at';
/** Reload at most once per this window per tab, so a truly broken build cannot loop. */
export const RELOAD_GUARD_MS = 60_000;

const CHUNK_ERROR_RE = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading (?:CSS )?chunk|'text\/html' is not a valid JavaScript MIME type|Expected a JavaScript module script/i;

/** Does this error look like a failed lazy import (a stale chunk name) rather than app logic? */
export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : typeof err === 'string' ? err : '';
  return CHUNK_ERROR_RE.test(msg);
}

/**
 * Should the page reload now for a stale chunk? Records the attempt so the
 * next call within RELOAD_GUARD_MS says no (the build really is broken, or
 * the server keeps serving a page whose chunks do not exist).
 */
export function shouldReloadForStaleChunk(storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined, now: number): boolean {
  if (!storage) return false;   // nothing to guard with: reloading blind could loop
  try {
    const last = Number(storage.getItem(RELOAD_GUARD_KEY) ?? 0);
    if (Number.isFinite(last) && last > 0 && now - last < RELOAD_GUARD_MS) return false;
    storage.setItem(RELOAD_GUARD_KEY, String(now));
    return true;
  } catch {
    // No storage (private mode) means no guard; reloading blind could loop.
    return false;
  }
}

let reloadPending = false;

export interface ReloadDeps {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;
  now: number;
  reload: () => void;
}

function pageReloadDeps(): ReloadDeps {
  let storage: Storage | null = null;
  try { storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { /* storage blocked */ }
  return { storage, now: Date.now(), reload: () => window.location.reload() };
}

/**
 * Reload the page for a stale chunk, at most once per RELOAD_GUARD_MS per tab.
 * True when a reload is under way (started now or earlier in this page), so the
 * caller can wait for it instead of showing an error; false when the guard says
 * one was already tried and the caller should let the error show.
 */
export function reloadForStaleChunk(deps: ReloadDeps = pageReloadDeps()): boolean {
  if (reloadPending) return true;
  if (!shouldReloadForStaleChunk(deps.storage, deps.now)) return false;
  reloadPending = true;
  deps.reload();
  return true;
}

/** For tests: forget that this page started a reload. */
export function resetStaleChunkReloadForTest(): void { reloadPending = false; }

/** The import settled with no module (matches CHUNK_ERROR_RE, so it is treated as a stale chunk). */
export const NO_MODULE_MESSAGE = 'Loading chunk failed: the dynamic import resolved without a module';

/**
 * Wrap a lazy import's factory so it never resolves without a module. A stale
 * chunk starts the guarded reload and the promise never settles, so Suspense
 * keeps its fallback until the page goes; past the guard, or for any other
 * failure, it rejects and the error reaches a boundary.
 */
export function loadChunk<M extends { default: unknown }>(
  factory: () => Promise<M>,
  recover: () => boolean = () => reloadForStaleChunk(),
): () => Promise<M> {
  return () =>
    Promise.resolve()
      .then(factory)
      .then((mod) => {
        if (mod == null || typeof mod !== 'object' || mod.default === undefined) throw new Error(NO_MODULE_MESSAGE);
        return mod;
      })
      .catch((err: unknown) => {
        if (isChunkLoadError(err) && recover()) return new Promise<M>(() => {});
        throw err;
      });
}

/** React.lazy through loadChunk. Use it for every lazy component (lazyChunk.test.ts checks). */
// `any` props, as React's own lazy() bound has it: a narrower bound rejects most components.
export function lazyChunk<T extends ComponentType<any>>(factory: () => Promise<{ default: T }>): LazyExoticComponent<T> {
  return lazy(loadChunk(factory));
}
