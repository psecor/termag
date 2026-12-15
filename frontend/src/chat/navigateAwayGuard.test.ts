// @vitest-environment jsdom
// What the beforeunload prompt reads (chat/navigateAwayGuard.ts): a message
// queued in this browser's stores, or a held list with rows — unless the edge
// session is expired, when the sign-in itself is a reload and must go through.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { pendingLocalSends, pendingSendsInThisBrowser, promptsOnLeave, useNavigateAwayGuard } from './navigateAwayGuard';
import { EDGE_SIGNED_OUT_KEY, edgeCheckpoint, markEdgeSignedIn, markEdgeSignedOut } from '../utils/edgeSession';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe(): null { useNavigateAwayGuard(); return null; }

/** Mounts the hook; unmount() as testing-library's renderHook would. */
function mountGuard() {
  const root = createRoot(document.createElement('div'));
  act(() => root.render(React.createElement(Probe)));
  return { unmount: () => act(() => root.unmount()) };
}
import { QUEUED_PREFIX } from './newChat';
import { HELD_PREFIX } from './heldMessages';

const store = (rows: Record<string, string | null>) => {
  const keys = Object.keys(rows);
  return {
    length: keys.length,
    key: (i: number) => keys[i] ?? null,
    getItem: (k: string) => rows[k] ?? null,
  };
};

describe('useNavigateAwayGuard', () => {
  afterEach(() => {
    localStorage.removeItem(QUEUED_PREFIX + 'p1|main');
    localStorage.removeItem(EDGE_SIGNED_OUT_KEY);
  });

  /** Dispatch a beforeunload the way a leave or reload does; did the guard cancel it? */
  const fire = (): boolean => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it('holds the page while a message waits and the tab is signed in', () => {
    localStorage.setItem(QUEUED_PREFIX + 'p1|main', 'and the tests?');
    const { unmount } = mountGuard();
    expect(fire()).toBe(true);
    unmount();
    expect(fire()).toBe(false);
  });

  it('lets navigation through while signed out, though a message waits: the sign-in is a reload', () => {
    localStorage.setItem(QUEUED_PREFIX + 'p1|main', 'and the tests?');
    markEdgeSignedOut();
    const { unmount } = mountGuard();
    expect(fire()).toBe(false);
    unmount();
    // Signed back in (another tab's, say): a fresh mount holds the page again.
    markEdgeSignedIn(edgeCheckpoint());
    const back = mountGuard();
    expect(fire()).toBe(true);
    back.unmount();
  });
});

describe('promptsOnLeave', () => {
  it('asks while a message waits and the tab is signed in', () => {
    expect(promptsOnLeave(false, true)).toBe(true);
  });

  it('never asks while signed out: the sign-in is a reload, and a reload keeps both stores', () => {
    expect(promptsOnLeave(true, true)).toBe(false);
    expect(promptsOnLeave(true, false)).toBe(false);
  });

  it('nothing waiting, nothing to ask about', () => {
    expect(promptsOnLeave(false, false)).toBe(false);
  });
});

describe('pendingLocalSends', () => {
  it('false for empty or missing stores', () => {
    expect(pendingLocalSends(null, null)).toBe(false);
    expect(pendingLocalSends(store({}), store({}))).toBe(false);
  });

  it('true while a chat holds a queued message, false once its key is gone or empty', () => {
    const queued = store({ [QUEUED_PREFIX + 'p1|main']: 'and the tests?', [QUEUED_PREFIX + 'p1|side']: '' });
    expect(pendingLocalSends(queued, null)).toBe(true);
    expect(pendingLocalSends(store({ [QUEUED_PREFIX + 'p1|main']: null }), null)).toBe(false);
  });

  it('true while a held list has rows, false for one emptied', () => {
    const held = store({ [HELD_PREFIX + 'zack|p1|main']: JSON.stringify([{ id: 'h1', text: 'hi' }]) });
    expect(pendingLocalSends(null, held)).toBe(true);
    expect(pendingLocalSends(null, store({ [HELD_PREFIX + 'zack|p1|main']: '[]' }))).toBe(false);
    // An unreadable list holds nothing, as readStored answers nothing for it.
    expect(pendingLocalSends(null, store({ [HELD_PREFIX + 'zack|p1|main']: 'not json' }))).toBe(false);
  });

  it('other keys count for nothing', () => {
    expect(pendingLocalSends(store({ 'termag.chatModel.p1|main': 'sonnet' }), store({ 'something.else': '[]' }))).toBe(false);
  });

  it('either store waiting is enough', () => {
    expect(pendingLocalSends(store({ [QUEUED_PREFIX + 'p1|main']: 'go' }), store({ [HELD_PREFIX + 'z|p|w']: '[]' }))).toBe(true);
  });

  it('false when the storage access itself is blocked, instead of throwing', () => {
    // Site data blocked: the property's getter throws before pendingLocalSends could say anything —
    // and `typeof` throws with it, which is why the whole read is guarded.
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('SecurityError: access denied'); }, configurable: true });
    try {
      expect(pendingSendsInThisBrowser()).toBe(false);
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
