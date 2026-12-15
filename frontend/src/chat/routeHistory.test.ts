import { describe, expect, it } from 'vitest';
import { canGoForwardIn, historyTopAfter, isAppUrl, type NavigationLike } from './routeHistory';

const O = 'https://termag.example';
const nav = (urls: (string | null)[], at: number): NavigationLike => ({
  currentEntry: { url: urls[at], index: at },
  entries: () => urls.map((url, index) => ({ url, index })),
});

describe('routeHistory', () => {
  it("counts only this app's pages, under its base", () => {
    expect(isAppUrl(`${O}/termag/chat/p/1`, O, '/termag')).toBe(true);
    expect(isAppUrl(`${O}/termag`, O, '/termag')).toBe(true);
    expect(isAppUrl(`${O}/termagx/chat`, O, '/termag')).toBe(false);
    expect(isAppUrl(`${O}/other`, O, '/termag')).toBe(false);
    expect(isAppUrl('https://elsewhere.example/termag/chat', O, '/termag')).toBe(false);
    expect(isAppUrl(null, O, '/termag')).toBe(false);
    expect(isAppUrl('not a url', O, '/termag')).toBe(false);
  });

  it('goes forward only to a next entry of the app', () => {
    expect(canGoForwardIn(nav([`${O}/termag/a`, `${O}/termag/b`], 0), O, '/termag')).toBe(true);
    expect(canGoForwardIn(nav([`${O}/termag/a`, `${O}/termag/b`], 1), O, '/termag')).toBe(false);
    expect(canGoForwardIn(nav([`${O}/termag/a`, `${O}/login`], 0), O, '/termag')).toBe(false);
    expect(canGoForwardIn({ currentEntry: null, entries: () => [] }, O, '/termag')).toBe(false);
  });

  it("keeps the fallback's counter: a push is the top, a pop or replace keeps what is ahead", () => {
    expect(historyTopAfter(null, 2, 'POP')).toBe(2);
    expect(historyTopAfter(2, 3, 'PUSH')).toBe(3);
    expect(historyTopAfter(3, 1, 'POP')).toBe(3);
    expect(historyTopAfter(3, 1, 'REPLACE')).toBe(3);
    // A push after going back drops what was ahead.
    expect(historyTopAfter(3, 2, 'PUSH')).toBe(2);
  });
});
