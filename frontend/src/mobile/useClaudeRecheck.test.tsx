// @vitest-environment jsdom
// The phone conversation's check for a live Claude from the pane-log fallback (useClaudeRecheck.ts).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useClaudeRecheck, type Recheck } from './useClaudeRecheck';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A check held open until the test answers it. */
function deferred() {
  let answer!: (found: boolean) => void;
  let fail!: (err: unknown) => void;
  const promise = new Promise<boolean>((res, rej) => { answer = res; fail = rej; });
  return { promise, answer, fail };
}

describe('useClaudeRecheck', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hook!: ReturnType<typeof useClaudeRecheck>;
  const check = vi.fn<() => Promise<boolean>>();

  function Probe({ pane }: { pane: string }) {
    hook = useClaudeRecheck(pane, check);
    return null;
  }
  const show = (pane: string) => act(() => { root.render(<Probe pane={pane} />); });
  /** Starts a tap's check; its result lands in `out.value` once settled. */
  const tap = () => {
    const out: { value?: Recheck } = {};
    let done!: Promise<void>;
    act(() => { done = hook.run().then(v => { out.value = v; }); });
    return { out, done };
  };

  beforeEach(() => {
    check.mockReset();
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); });

  it('says what the box found, and holds the button while it asks', async () => {
    const d = deferred();
    check.mockReturnValueOnce(d.promise);
    show('p|main|agent');
    const t = tap();
    expect(hook.checking).toBe(true);
    await act(async () => { d.answer(true); await t.done; });
    expect(t.out.value).toBe('found');
    expect(hook.checking).toBe(false);
    check.mockResolvedValueOnce(false);
    const u = tap();
    await act(async () => { await u.done; });
    expect(u.out.value).toBe('none');
  });

  it('a failed check reads as none, so the log is read', async () => {
    check.mockRejectedValueOnce(new Error('box away'));
    show('p|main|agent');
    const t = tap();
    await act(async () => { await t.done; });
    expect(t.out.value).toBe('none');
    expect(hook.checking).toBe(false);
  });

  it('runs one check at a time: a second tap while one is out is dropped', async () => {
    const d = deferred();
    check.mockReturnValueOnce(d.promise);
    show('p|main|agent');
    const first = tap();
    const second = tap();
    await act(async () => { await second.done; });
    expect(second.out.value).toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => { d.answer(false); await first.done; });
    expect(first.out.value).toBe('none');
  });

  it("another pane isn't held by a check still out on the last one", async () => {
    const d = deferred();
    check.mockReturnValueOnce(d.promise);
    show('p|main|agent');
    const first = tap();
    show('p|other|agent');
    expect(hook.checking).toBe(false);
    check.mockResolvedValueOnce(true);
    const there = tap();
    await act(async () => { await there.done; });
    expect(there.out.value).toBe('found');
    await act(async () => { d.answer(false); await first.done; });
    expect(first.out.value).toBeNull();
  });

  // Devin and Bugbot, #2372: left and come back while a check was out. The conversation reset the fallback and its
  // log on the switch, so the old answer is dropped, the button is free, and the return's own tap is what counts.
  it('a return to the pane drops the check from before it and runs a new one', async () => {
    const old = deferred();
    const fresh = deferred();
    check.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    show('p|main|agent');
    const first = tap();
    show('p|other|agent');
    show('p|main|agent');
    expect(hook.checking).toBe(false);
    const second = tap();
    expect(check).toHaveBeenCalledTimes(2);
    expect(hook.checking).toBe(true);
    await act(async () => { old.answer(false); await first.done; });
    expect(first.out.value).toBeNull();
    expect(hook.checking).toBe(true);
    await act(async () => { fresh.answer(true); await second.done; });
    expect(second.out.value).toBe('found');
    expect(hook.checking).toBe(false);
  });

  it('drops an answer that lands after a round trip with no tap since', async () => {
    const d = deferred();
    check.mockReturnValueOnce(d.promise);
    show('p|main|agent');
    const first = tap();
    show('p|other|agent');
    show('p|main|agent');
    await act(async () => { d.answer(false); await first.done; });
    expect(first.out.value).toBeNull();
    expect(hook.checking).toBe(false);
  });

  // Bugbot, #2372: an answer that lands once the pane has moved on belongs to the old pane, read against the pane as
  // last rendered (no effect to wait on), and it frees the old pane for its next tap.
  it('drops an answer that lands after the pane moved on, and frees the old pane', async () => {
    const d = deferred();
    check.mockReturnValueOnce(d.promise);
    show('p|main|agent');
    const first = tap();
    show('p|other|agent');
    await act(async () => { d.answer(true); await first.done; });
    expect(first.out.value).toBeNull();
    show('p|main|agent');
    expect(hook.checking).toBe(false);
    check.mockResolvedValueOnce(false);
    const again = tap();
    await act(async () => { await again.done; });
    expect(again.out.value).toBe('none');
  });
});
