// @vitest-environment jsdom
// Settings › Usage's Fireworks nudge: behind usage-spend-enabled, read from the ledger's by=backend breakdown over 30
// days, shown only when most priced spend ran on the Bedrock gateway, with the real setup docs link and "likely".
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendBreakdown } from '../../../usage/spendBreakdown';

const mocks = vi.hoisted(() => ({ breakdown: vi.fn(), models: vi.fn() }));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, usageSpendBreakdownApi: { get: mocks.breakdown }, providersApi: { ...actual.providersApi, models: mocks.models } };
});

import { setFlagOverrides } from '../../../flags';
import { CHAT_PROVIDER_ID } from '../../../providers/registry';
import { resetBackendChoicesForTests } from '../../../providers/useBackendChoices';
import { FIREWORKS_NUDGE_WAIT_MS, FireworksNudge, useFireworksNudge } from './FireworksNudge';

const FIREWORKS = { [CHAT_PROVIDER_ID]: [{ id: null, label: 'Default', models: [] }, { id: 'fireworks', label: 'Fireworks', models: [{ id: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3' }] }] };

const breakdown = (...rows: Array<[string, number, number?]>): BackendBreakdown => ({
  by: 'backend', from: '2026-11-05', to: '2026-12-04', estimatedTokens: 0, unattributed: null,
  total: { usd: rows.reduce((s, [, u]) => s + u, 0), unpricedTokens: 0, days: {} },
  rows: rows.map(([backend, usd, unpricedTokens = 0]) => ({ backend, usd, unpricedTokens, days: {} })),
});

let el: HTMLDivElement;
let root: Root;
/** The page's use of it (UsagePanel): the hook's probe, a marker once it knows, and the callout. */
function Harness() {
  const n = useFireworksNudge();
  return <>{n.probe}{n.known && <i data-testid="known" />}<FireworksNudge b={n.b} /></>;
}
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const render = async () => {
  await act(async () => root.render(<Harness />));
  await flush();
};
const known = () => !!el.querySelector('[data-testid="known"]');

beforeEach(() => {
  mocks.breakdown.mockReset().mockResolvedValue(breakdown(['bedrock', 72], ['fireworks', 28]));
  mocks.models.mockReset().mockResolvedValue({ providers: FIREWORKS });
  resetBackendChoicesForTests();
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); setFlagOverrides(undefined); });

describe('FireworksNudge', () => {
  it('shows nothing and reads nothing (no ledger, no model catalog) with usage-spend-enabled off', async () => {
    await render();
    expect(el.querySelector('.sr-callout')).toBeNull();
    // Known at once: the page doesn't wait for a nudge that can't show.
    expect(known()).toBe(true);
    expect(mocks.breakdown).not.toHaveBeenCalled();
    expect(mocks.models).not.toHaveBeenCalled();
  });

  it('nudges a Bedrock-heavy user to Fireworks from the last 30 days by backend, linking the setup docs', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render();
    expect(mocks.breakdown).toHaveBeenCalledWith('backend', 30, true);
    const box = el.querySelector('.sr-callout');
    expect(box?.textContent).toContain('72% of your priced termag spend in the last 30 days ran on the Bedrock gateway.');
    // No figure of the person's own (no `compare` in the answer): no saving is named at all, never a ceiling.
    expect(box?.textContent).toContain('Set up Fireworks and run your sessions on its models.');
    expect(box?.textContent).not.toContain('80%');
    // A guide, not a promise: no fixed "likely" saving.
    expect(box?.textContent).not.toContain('likely');
    expect(box?.textContent).toContain('an estimate at list prices');
    const link = box?.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://docs.example.test/#/docs?doc=settings&h=fireworks-api-key');
    expect(link?.textContent).toBe('How to set up Fireworks');
  });

  it('quotes the person\'s own figure: the Bedrock tokens on their first Fireworks model that costs less', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const b = breakdown(['bedrock', 612.4], ['fireworks', 10]);
    b.compare = [
      { model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null },
      { model: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', backend: 'fireworks' },
      { model: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3', backend: 'fireworks' },
    ];
    // Kimi costs more for these tokens (kept at the row's own price), so GLM 5.3 is the first that saves; Sonnet isn't Fireworks.
    b.rows[0].alt = { 'us.anthropic.claude-sonnet-5-5': 410.24, 'accounts/fireworks/models/kimi-k3': 612.4, 'accounts/fireworks/models/glm-5p3': 332.76 };
    mocks.breakdown.mockReset().mockResolvedValue(b);
    await render();
    const text = el.querySelector('.sr-callout')?.textContent ?? '';
    expect(text).toContain('Moved to GLM 5.3 on Fireworks wherever it costs less, those tokens would have come to about $333 instead of $612.');
    expect(text).toContain('Both are estimates at list prices');
    expect(text).not.toContain('80%');
  });

  it('says nothing when the viewer\'s model picker offers no Fireworks model (nothing to switch to)', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.models.mockReset().mockResolvedValue({ providers: { [CHAT_PROVIDER_ID]: [{ id: null, label: 'Default', models: [] }] } });
    await render();
    expect(el.querySelector('.sr-callout')).toBeNull();
  });

  it('stays out of the way when Bedrock is half or less, under a dollar, or the read fails', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    for (const answer of [
      () => Promise.resolve(breakdown(['bedrock', 5], ['fireworks', 5])),
      () => Promise.resolve(breakdown(['bedrock', 0.5])),
      () => Promise.reject(new Error('429')),
    ]) {
      mocks.breakdown.mockReset().mockImplementation(answer);
      act(() => root.unmount());
      root = createRoot(el);
      await render();
      expect(el.querySelector('.sr-callout')).toBeNull();
    }
  });
});

describe('useFireworksNudge: the page holds its first paint until the nudge knows (#2558)', () => {
  it('isn\'t known while the breakdown is out, then is, with the nudge, so it never drops in above a drawn page', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    let answer: (v: BackendBreakdown) => void = () => {};
    mocks.breakdown.mockReset().mockReturnValue(new Promise<BackendBreakdown>(r => { answer = r; }));
    await render();
    expect(known()).toBe(false);
    await act(async () => { answer(breakdown(['bedrock', 72], ['fireworks', 28])); });
    await flush();
    expect(known()).toBe(true);
    expect(el.querySelector('.sr-callout')).not.toBeNull();
  });

  it('a Bedrock majority waits for the model catalog too: the nudge needs a Fireworks model to point at', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    let catalog: (v: unknown) => void = () => {};
    mocks.models.mockReset().mockReturnValue(new Promise(r => { catalog = r; }));
    await render();
    expect(known()).toBe(false);
    await act(async () => { catalog({ providers: FIREWORKS }); });
    await flush();
    expect(known()).toBe(true);
    expect(el.querySelector('.sr-callout')).not.toBeNull();
  });

  it('no Bedrock majority is known as soon as the breakdown answers, without the catalog', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.breakdown.mockReset().mockResolvedValue(breakdown(['bedrock', 20], ['fireworks', 80]));
    mocks.models.mockReset().mockReturnValue(new Promise(() => {}));
    await render();
    expect(known()).toBe(true);
    expect(el.querySelector('.sr-callout')).toBeNull();
  });

  it('a failed breakdown is known, with no nudge', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.breakdown.mockReset().mockRejectedValue(new Error('503'));
    await render();
    expect(known()).toBe(true);
    expect(el.querySelector('.sr-callout')).toBeNull();
  });

  it('a flag that turns on after the page painted doesn\'t blank it again, and the nudge stays away (Bugbot, #2697)', async () => {
    let answer: (v: BackendBreakdown) => void = () => {};
    mocks.breakdown.mockReset().mockReturnValue(new Promise<BackendBreakdown>(r => { answer = r; }));
    await render();
    expect(known()).toBe(true);
    await act(async () => { setFlagOverrides({ 'usage-spend-enabled': true }); });
    expect(known()).toBe(true);
    await act(async () => { answer(breakdown(['bedrock', 72], ['fireworks', 28])); });
    await flush();
    expect(known()).toBe(true);
    expect(el.querySelector('.sr-callout')).toBeNull();
  });

  it('waits at most FIREWORKS_NUDGE_WAIT_MS; a nudge that answers after the page painted without it stays away', async () => {
    vi.useFakeTimers();
    try {
      setFlagOverrides({ 'usage-spend-enabled': true });
      let answer: (v: BackendBreakdown) => void = () => {};
      mocks.breakdown.mockReset().mockReturnValue(new Promise<BackendBreakdown>(r => { answer = r; }));
      await act(async () => root.render(<Harness />));
      await act(async () => { await vi.advanceTimersByTimeAsync(FIREWORKS_NUDGE_WAIT_MS - 1); });
      expect(known()).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(known()).toBe(true);
      await act(async () => { answer(breakdown(['bedrock', 72], ['fireworks', 28])); await vi.advanceTimersByTimeAsync(0); });
      expect(el.querySelector('.sr-callout')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
