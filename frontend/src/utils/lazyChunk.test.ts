import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isChunkLoadError,
  loadChunk,
  NO_MODULE_MESSAGE,
  RELOAD_GUARD_KEY,
  reloadForStaleChunk,
  resetStaleChunkReloadForTest,
} from './staleChunk';

// Production, Nov 2026: `vite:preloadError` called preventDefault(), Vite's
// preload helper resolved the import with undefined, and React.lazy crashed on
// `.default` ("Cannot read properties of undefined (reading 'default')").

const Comp = () => null;
const staleError = () => new TypeError('Failed to fetch dynamically imported module: https://x/termag/assets/Settings-abc.js');

/** Settles within a few ticks, or reports 'pending'. */
async function settle<T>(p: Promise<T>): Promise<{ ok: T } | { err: unknown } | 'pending'> {
  let out: { ok: T } | { err: unknown } | 'pending' = 'pending';
  p.then(ok => { out = { ok }; }, err => { out = { err }; });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return out;
}

afterEach(() => resetStaleChunkReloadForTest());

describe('loadChunk', () => {
  it('passes a loaded module through', async () => {
    const mod = { default: Comp };
    expect(await loadChunk(() => Promise.resolve(mod), () => false)()).toBe(mod);
  });

  it('never resolves without a module (what a prevented vite:preloadError gives)', async () => {
    const recover = vi.fn(() => false);
    const r = await settle(loadChunk(() => Promise.resolve(undefined as unknown as { default: typeof Comp }), recover)());
    expect(r).not.toBe('pending');
    expect('err' in (r as object)).toBe(true);
    const err = (r as { err: Error }).err;
    expect(err.message).toBe(NO_MODULE_MESSAGE);
    expect(isChunkLoadError(err)).toBe(true);   // so the boundary says "termag was updated", not a crash
    expect(recover).toHaveBeenCalledOnce();
  });

  it('treats a module with no default export like no module', async () => {
    const r = await settle(loadChunk(() => Promise.resolve({ default: undefined }), () => false)());
    expect((r as { err: Error }).err.message).toBe(NO_MODULE_MESSAGE);
  });

  it('waits for the reload on a stale chunk instead of resolving or throwing', async () => {
    const recover = vi.fn(() => true);
    expect(await settle(loadChunk(() => Promise.reject(staleError()), recover)())).toBe('pending');
    expect(recover).toHaveBeenCalledOnce();
  });

  it('rejects with the stale-chunk error once the reload guard says no', async () => {
    const e = staleError();
    expect(await settle(loadChunk(() => Promise.reject(e), () => false)())).toEqual({ err: e });
  });

  it('rejects other errors without trying to reload', async () => {
    const recover = vi.fn(() => true);
    const e = new Error('boom');
    expect(await settle(loadChunk(() => Promise.reject(e), recover)())).toEqual({ err: e });
    expect(recover).not.toHaveBeenCalled();
  });

  it('catches a factory that throws synchronously', async () => {
    const r = await settle(loadChunk(() => { throw staleError(); }, () => false)());
    expect(isChunkLoadError((r as { err: unknown }).err)).toBe(true);
  });
});

describe('reloadForStaleChunk', () => {
  function storage(initial: Record<string, string> = {}) {
    const m = new Map(Object.entries(initial));
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
  }
  const T = 1_760_000_000_000;

  it('reloads once per page, and later callers wait on that reload', () => {
    const reload = vi.fn();
    const s = storage();
    expect(reloadForStaleChunk({ storage: s, now: T, reload })).toBe(true);
    // The preloadError handler started it; the lazy wrapper and the boundary
    // then see the same failure and must not show an error or reload again.
    expect(reloadForStaleChunk({ storage: s, now: T + 1, reload })).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not reload inside the guard window (a reload already failed to help)', () => {
    const reload = vi.fn();
    expect(reloadForStaleChunk({ storage: storage({ [RELOAD_GUARD_KEY]: String(T) }), now: T + 1000, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('lazy imports in src', () => {
  const src = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(p);
    }
  };
  walk(src);

  it('go through lazyChunk, not React.lazy directly', () => {
    const direct = files
      .filter(f => !f.endsWith(join('utils', 'staleChunk.ts')))
      .filter(f => /(?<![\w.])lazy\(|React\.lazy\(/.test(readFileSync(f, 'utf8')))
      .map(f => relative(src, f));
    expect(direct).toEqual([]);
  });

  it('never preventDefault a vite:preloadError (Vite would resolve the import with undefined)', () => {
    const offenders = files.filter(f => {
      const text = readFileSync(f, 'utf8');
      const i = text.indexOf("'vite:preloadError'");
      return i >= 0 && /preventDefault\(/.test(text.slice(i, i + 800));
    }).map(f => relative(src, f));
    expect(offenders).toEqual([]);
  });
});
