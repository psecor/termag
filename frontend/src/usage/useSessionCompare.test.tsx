// @vitest-environment jsdom
// A chat's comparison is read when its popover opens and kept a minute; a slow earlier read never replaces a newer one.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sessionCompare = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ usageSpendApi: { sessionCompare } }));

import { resetSessionCompareForTests, useSessionCompare, type CompareState } from './useSessionCompare';

let root: Root;
let seen: CompareState | null = null;
function Probe({ open, id = 'w1' }: { open: boolean; id?: string }) { seen = useSessionCompare(id, open); return null; }
const at = (open: boolean, id?: string) => act(async () => { root.render(<Probe open={open} id={id} />); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  sessionCompare.mockReset();
  resetSessionCompareForTests();
});
afterEach(() => { act(() => root.unmount()); });

describe('useSessionCompare', () => {
  it('never shows another chat\'s answer: a switch reads as loading until this chat\'s own lands (Bugbot, #2668)', async () => {
    let w2!: (v: unknown) => void;
    sessionCompare
      .mockImplementationOnce(async () => ({ w1: { usd: 60, ownUsd: 60, asksUsd: 0 } }))
      .mockImplementationOnce(() => new Promise(r => { w2 = r; }));
    await at(true, 'w1');
    expect(seen).toMatchObject({ kind: 'ready', usd: 60 });
    await at(true, 'w2');
    expect(seen).toEqual({ kind: 'loading' });
    await act(async () => { w2({ w2: { usd: 5, ownUsd: 5, asksUsd: 0 } }); });
    expect(seen).toMatchObject({ kind: 'ready', usd: 5 });
  });

  it('keeps only the newest read\'s answer when an earlier one lands after it', async () => {
    let first!: (v: unknown) => void;
    let second!: (v: unknown) => void;
    sessionCompare
      .mockImplementationOnce(() => new Promise(r => { first = r; }))
      .mockImplementationOnce(() => new Promise(r => { second = r; }));
    await at(true);
    await at(false);
    await at(true);
    expect(sessionCompare).toHaveBeenCalledTimes(2);
    await act(async () => { second({ w1: { usd: 60, ownUsd: 60, asksUsd: 0 } }); });
    await act(async () => { first({ w1: { usd: 50, ownUsd: 50, asksUsd: 0 } }); });
    expect(seen).toMatchObject({ kind: 'ready', usd: 60 });
    // Shut and open again within the minute: the kept answer is the newer one, with no new read.
    await at(false);
    await at(true);
    expect(sessionCompare).toHaveBeenCalledTimes(2);
    expect(seen).toMatchObject({ kind: 'ready', usd: 60 });
  });
});
