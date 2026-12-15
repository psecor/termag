import { describe, expect, it } from 'vitest';
import { dropLoginParamsFromAddressBar, INITIAL_LOCATION_KEY, notePageLocation, pageEntry, readUiMode, routerEntry, UI_MODE_KEY, withoutLoginParams, writeUiMode } from './uiMode';

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: k => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: k => { m.delete(k); },
    clear: () => m.clear(),
    key: i => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

it('keeps the initial page entry until the router navigates', () => {
  const initial = pageEntry();
  notePageLocation(INITIAL_LOCATION_KEY);
  expect(pageEntry()).toBe(initial);
  notePageLocation('lab-navigation');
  expect(pageEntry()).toBeNull();
  notePageLocation(INITIAL_LOCATION_KEY);
  expect(pageEntry()).toBeNull();
});

describe('readUiMode / writeUiMode', () => {
  it('is the full UI until the simple one is recorded, and remembers the last one', () => {
    const s = memory();
    expect(readUiMode(s)).toBe('full');
    writeUiMode(s, 'simple');
    expect(s.getItem(UI_MODE_KEY)).toBe('simple');
    expect(readUiMode(s)).toBe('simple');
    writeUiMode(s, 'full');
    expect(readUiMode(s)).toBe('full');
  });

  it('reads anything else, no storage, or a throwing storage as the full UI', () => {
    expect(readUiMode(null)).toBe('full');
    expect(readUiMode({ getItem: () => 'weird' })).toBe('full');
    expect(readUiMode({ getItem: () => { throw new Error('denied'); } })).toBe('full');
    expect(() => writeUiMode({ setItem: () => { throw new Error('quota'); } }, 'simple')).not.toThrow();
  });
});

describe('routerEntry', () => {
  it('strips the /termag basename and keeps the query', () => {
    expect(routerEntry({ pathname: '/termag/', search: '' })).toBe('/');
    expect(routerEntry({ pathname: '/termag', search: '' })).toBe('/');
    expect(routerEntry({ pathname: '/termag/', search: '?project=p1' })).toBe('/?project=p1');
    expect(routerEntry({ pathname: '/termag/', search: '' })).toBe('/');
    expect(routerEntry({ pathname: '/termagic/', search: '?' })).toBe('/termagic/');
  });

  it('leaves out what an Okta app tile adds, so its landing is the bare workspace URL', () => {
    const okta = '?iss=https%3A%2F%2Fexample.okta.com';
    expect(routerEntry({ pathname: '/termag/', search: okta })).toBe('/');
    expect(routerEntry({ pathname: '/termag', search: okta })).toBe('/');
    expect(routerEntry({ pathname: '/termag/', search: `${okta}&project=p1` })).toBe('/?project=p1');
  });
});

describe('withoutLoginParams', () => {
  it('drops the third-party-initiated login parameters and keeps the rest', () => {
    expect(withoutLoginParams('')).toBe('');
    expect(withoutLoginParams('?')).toBe('');
    expect(withoutLoginParams('?iss=https%3A%2F%2Fexample.okta.com')).toBe('');
    expect(withoutLoginParams('?iss=x&login_hint=a%40b.c&target_link_uri=https%3A%2F%2Fh%2Ftermag%2F')).toBe('');
    expect(withoutLoginParams('?iss=x&project=p1&ws=main')).toBe('?project=p1&ws=main');
  });

  it('returns a query with none of them unchanged, encoding and all', () => {
    expect(withoutLoginParams('?project=p1')).toBe('?project=p1');
    expect(withoutLoginParams('?browserAt=%2Fprojects%2Fx%3Fenv%3Dprod')).toBe('?browserAt=%2Fprojects%2Fx%3Fenv%3Dprod');
  });
});

describe('dropLoginParamsFromAddressBar', () => {
  function page(search: string, state: unknown = null) {
    const calls: Array<[unknown, string]> = [];
    const win = {
      location: { pathname: '/termag/', search, hash: '' },
      history: { state, replaceState: (s: unknown, _t: string, url: string) => { calls.push([s, url]); } },
    } as unknown as Pick<Window, 'location' | 'history'>;
    return { win, calls };
  }

  it('rewrites an Okta landing to the bare workspace URL, keeping the history state', () => {
    const { win, calls } = page('?iss=https%3A%2F%2Fexample.okta.com');
    dropLoginParamsFromAddressBar(win);
    expect(calls).toEqual([[null, '/termag/']]);
    const deep = page('?iss=x&project=p1', { key: 'default' });
    dropLoginParamsFromAddressBar(deep.win);
    expect(deep.calls).toEqual([[{ key: 'default' }, '/termag/?project=p1']]);
  });

  it('leaves every other URL alone', () => {
    const { win, calls } = page('?project=p1');
    dropLoginParamsFromAddressBar(win);
    expect(calls).toEqual([]);
  });
});
