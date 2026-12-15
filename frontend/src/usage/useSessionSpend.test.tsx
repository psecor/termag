// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sessions = vi.hoisted(() => vi.fn<(ids: readonly string[]) => Promise<Record<string, unknown>>>());
vi.mock('../services/api', () => ({ usageSpendApi: { sessions } }));

import { resetSessionSpendForTests, SESSION_SPEND_KEEP_MS, useSessionSpend, useSessionSpendSplit } from './useSessionSpend';

let root: Root;
let host: HTMLDivElement;
const seen: Record<string, unknown> = {};

function Reader({ id, on = true }: { id: string; on?: boolean }) {
  seen[id] = useSessionSpend(id, on);
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  root = createRoot(host);
  sessions.mockReset();
  for (const k of Object.keys(seen)) delete seen[k];
});
afterEach(() => { act(() => root.unmount()); resetSessionSpendForTests(); });

describe('useSessionSpend', () => {
  it('asks once for the ids mounted together, and tells a left-out id from a loading one', async () => {
    sessions.mockResolvedValue({ a: 1.5 });
    await act(async () => { root.render(<><Reader id="a" /><Reader id="b" /><Reader id="a" /></>); });
    expect(sessions).toHaveBeenCalledTimes(1);
    expect([...sessions.mock.calls[0][0]].sort()).toEqual(['a', 'b']);
    expect(seen.a).toBe(1.5);
    expect(seen.b).toBeNull();
  });

  it('reads the split answer: the figure, and its asks\' share for the tip; a bare figure has no share (review on #2549)', async () => {
    const got: Record<string, unknown> = {};
    function Split({ id }: { id: string }) { got[id] = useSessionSpendSplit(id, true); seen[id] = useSessionSpend(id, true); return null; }
    sessions.mockResolvedValue({
      a: { usd: 12.3, ownUsd: 9.3, asksUsd: 3, since: '2026-11-28', unpricedTokens: 5000 }, b: 4, c: { usd: 1, ownUsd: 1, asksUsd: 0 },
      d: { usd: 0, ownUsd: 0, asksUsd: 0, since: '2026-12-08', unpricedTokens: 0, scannedAt: '2026-12-08T15:00:00.000Z', counted: false },
    });
    await act(async () => { root.render(<><Split id="a" /><Split id="b" /><Split id="c" /><Split id="d" /></>); });
    // c is an answer from before the lifetime window, with no first day or unpriced tokens; none but d's backend says
    // when it scanned or whether the chat is counted.
    expect(got).toEqual({
      a: { usd: 12.3, asksUsd: 3, since: '2026-11-28', unpricedTokens: 5000, scannedAt: null, counted: null },
      b: { usd: 4, asksUsd: null, since: null, unpricedTokens: null, scannedAt: null, counted: null },
      c: { usd: 1, asksUsd: 0, since: null, unpricedTokens: null, scannedAt: null, counted: null },
      d: { usd: 0, asksUsd: 0, since: '2026-12-08', unpricedTokens: 0, scannedAt: '2026-12-08T15:00:00.000Z', counted: false },
    });
    expect(seen).toEqual({ a: 12.3, b: 4, c: 1, d: 0 });
  });

  it('a sidebar of many rows and the header cost one read, not one each (T11b)', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `ws-${i}`);
    sessions.mockResolvedValue(Object.fromEntries(ids.map((id, i) => [id, i])));
    await act(async () => { root.render(<>{ids.map(id => <Reader key={id} id={id} />)}<Reader id="ws-3" /></>); });
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(sessions.mock.calls[0][0]).toHaveLength(40);
    expect(seen['ws-39']).toBe(39);
  });

  it('keeps an answer a minute, so a remount or a chat switch inside it asks nothing; at a minute it asks again (termag-desktop#304)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      sessions.mockResolvedValue({ a: 1, b: 2 });
      await act(async () => { root.render(<Reader id="a" />); });
      await act(async () => { root.render(<></>); });
      await act(async () => { root.render(<Reader id="a" />); });
      expect(sessions).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(Date.parse('2026-12-04T12:00:00Z') + SESSION_SPEND_KEEP_MS));
      await act(async () => { root.render(<></>); });
      await act(async () => { root.render(<Reader id="a" />); });
      expect(sessions).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks once for an id while a read of it is in flight', async () => {
    let answer: (v: Record<string, unknown>) => void = () => {};
    sessions.mockImplementation(() => new Promise(r => { answer = r; }));
    await act(async () => { root.render(<Reader id="a" />); });
    await act(async () => { root.render(<></>); });
    await act(async () => { root.render(<Reader id="a" />); });
    expect(sessions).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ a: 5 }); });
    expect(seen.a).toBe(5);
  });

  it('while the sidebar keeps a reader mounted, a header switching to an answered id asks nothing; the five-minute refresh reads every id again (Devin on #2552)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      sessions.mockResolvedValue({ a: 1, b: 2 });
      await act(async () => { root.render(<><Reader id="a" /><Reader id="b" /></>); });
      expect(sessions).toHaveBeenCalledTimes(1);
      // The header moves from a to b, the rows stay: b is answered.
      await act(async () => { root.render(<><Reader id="a" /><Reader id="b" /><Reader id="b" /></>); });
      expect(sessions).toHaveBeenCalledTimes(1);
      await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
      expect(sessions).toHaveBeenCalledTimes(2);
      expect([...sessions.mock.calls[1][0]].sort()).toEqual(['a', 'b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks nothing while the flag is off', async () => {
    await act(async () => { root.render(<Reader id="a" on={false} />); });
    expect(sessions).not.toHaveBeenCalled();
    expect(seen.a).toBeUndefined();
  });

  it('keeps reading as loading when the route says no (the flag went off)', async () => {
    sessions.mockRejectedValue(new Error('404'));
    await act(async () => { root.render(<Reader id="a" />); });
    expect(seen.a).toBeUndefined();
  });

  it('keeps an answer across the turn of the UTC month: the figure is the chat\'s lifetime, not a month\'s (2026-12-07)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T23:58:00Z'));
      sessions.mockResolvedValue({ a: 40 });
      await act(async () => { root.render(<Reader id="a" />); });
      expect(seen.a).toBe(40);
      vi.setSystemTime(new Date('2027-01-01T00:01:00Z'));
      await act(async () => { root.render(<Reader id="a" />); });
      // Still the chat's $40 since its first day, not a blank until the next read.
      expect(seen.a).toBe(40);
    } finally {
      vi.useRealTimers();
    }
  });
});
