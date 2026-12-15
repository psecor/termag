// @vitest-environment jsdom
// The sidebar's spend-pace widget: off without the flag or with the person's
// switch off, the card and its one-line form, the tones, the popover, and the
// collapsed sidebar's dot.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsagePace } from '../../usage/pace';
import { setSidebarCollapsed } from '../../chat/sidebarRail';

const mocks = vi.hoisted(() => ({ flags: {} as Record<string, unknown>, get: vi.fn(), getSpend: vi.fn() }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, usagePaceApi: { get: mocks.get }, usageSpendApi: { get: mocks.getSpend } };
});

import { setUsageInSidebar } from '../../usage/sidebarPref';
import { USAGE_WIDGET_KEY } from '../../usage/widgetPref';
import { resetUsagePaceForTests } from '../../usage/useUsagePace';
import { resetUsageSpendForTests } from '../../usage/useUsageSpend';
import type { SpendSummaryData } from '../../usage/spend';
import { UsageRailDot, UsageWidget } from './UsageWidget';
import { setUsageTimeZoneForTests } from '../../usage/pace';

// Instants are shown in the browser's zone; these tests read them in UTC.
setUsageTimeZoneForTests('UTC');

const CALM: UsagePace = {
  now: '2026-11-23T20:40:00.000Z',
  month: { start: '2026-11-01T00:00:00.000Z', resetAt: '2026-12-01T00:00:00.000Z' },
  seatWaiting: false,
  seat: { usedUsd: 4970, limitUsd: 7000, limitReached: false, severity: null, currency: 'USD', at: '2026-11-23T20:30:00.000Z' },
  pace: { pace: 0.93, usedPct: 0.71, evenPct: 0.762, projectedUsd: 6040, hitsLimitOn: null, overByUsd: null, state: 'calm' },
  providers: { claude: { usd: 4210, projectedUsd: 5300, estimate: false }, fireworks: { usd: 120, projectedUsd: 160, estimate: true }, codex: { usd: 46, projectedUsd: 60, estimate: true } },
  daily: [], seatSamples: [], seatSince: '2026-11-01T00:30:00.000Z', rateFrom: 'month', insights: 'ok',
};

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };

const SPEND: SpendSummaryData = {
  month: { usd: 159, from: '2026-12-01', to: '2026-12-04' },
  today: { usd: 4, date: '2026-12-04' },
  byProvider: [{ provider: 'claude', monthUsd: 135, todayUsd: 3, unpricedTokens: 0 }, { provider: 'fireworks', monthUsd: 24, todayUsd: 1, unpricedTokens: 0 }],
  coverage: { estimatedTokens: 0, unpricedTokens: 0, unpriced: [], unattributedUsd: 0, attributableUsd: 159, unattributedShare: 0, excluded: { cloudUsd: 0, homeOrTmpUsd: 0 } },
};

beforeEach(() => {
  resetUsagePaceForTests();
  resetUsageSpendForTests();
  localStorage.clear();
  setUsageInSidebar(true);
  mocks.flags = { 'usage-pace-enabled': true, 'settings-redesign-enabled': true };
  mocks.get.mockReset().mockResolvedValue(CALM);
  mocks.getSpend.mockReset().mockRejectedValue(new Error('usage spend is off'));
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('the usage widget', () => {
  it('is nothing without usage-pace on, and asks nothing', async () => {
    mocks.flags = {};
    await render(<UsageWidget />);
    expect(el.textContent).toBe('');
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('ignores the switch without the redesign, where there is no Settings › Usage to turn it back on', async () => {
    setUsageInSidebar(false);
    mocks.flags = { 'usage-pace-enabled': true };
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-widget')).not.toBeNull();
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    // The popover is open (so the missing button means something).
    expect(document.querySelector('.usage-pop')?.textContent).toContain('Even pace now');
    expect([...document.querySelectorAll('.usage-pop button')].some(b => b.textContent === 'Hide from the sidebar')).toBe(false);
    // Nor an empty footer.
    expect(document.querySelector('.usage-pop-foot')).toBeNull();
  });

  it('is nothing once the person switches it off in Settings › Usage', async () => {
    setUsageInSidebar(false);
    await render(<UsageWidget />);
    expect(el.textContent).toBe('');
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('shows the pace, % and $, the bar and the line under it, neutral when calm', async () => {
    await render(<UsageWidget />);
    expect(el.textContent).toContain('0.9×even pace');
    expect(el.textContent).toContain('71% · $5.0k');
    expect(el.textContent).toContain('Even 76% · resets Dec 1');
    expect(el.querySelector('.usage-bar')).not.toBeNull();
    expect(el.querySelector('.usage-widget')?.getAttribute('data-tone')).toBe('calm');
  });

  it('colours a warning and over the limit', async () => {
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, state: 'over' } });
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-widget')?.getAttribute('data-tone')).toBe('over');
    expect(el.textContent).toContain('Limit reached · resets Dec 1');
  });

  it('with no seat says the seat is not read, and labels termag\'s own Claude figure termag only', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null });
    await render(<UsageWidget />);
    // Never termag's own figure as the headline, as if it were the whole seat.
    expect(el.textContent).toContain('—seatnot read');
    expect(el.textContent).not.toContain('$4,210this month');
    expect(el.textContent).toContain('Seat not read · $4.2k in termag only');
    expect(el.querySelector('.usage-bar')).toBeNull();
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    const pop = document.querySelector('.usage-pop')?.textContent ?? '';
    expect(pop).toContain('Your whole Claude seat isn\'t available');
    expect(pop).toContain('Claude, termag only$4,210');
    expect(pop).toContain('termag only, est.');
    // No projection of termag's own figure, nor a chart of it, which would read as the seat's.
    expect(pop).not.toContain('Projected');
    expect(document.querySelector('.usage-pop .usage-chart')).toBeNull();
    expect(pop).toContain('no box has read it from Anthropic yet');
  });

  it('on the Bedrock gateway, its popover says that is why the seat isn\'t read', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, claudeGateway: true });
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    expect(document.querySelector('.usage-pop')?.textContent).toContain('your boxes use termag\'s Bedrock gateway, with no claude.ai login');
  });

  it('collapses to one line with its chevron, and remembers it', async () => {
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('button[aria-label="Collapse usage to one line"]') as HTMLElement).click(); });
    expect(localStorage.getItem(USAGE_WIDGET_KEY)).toBe('line');
    expect(el.textContent).toContain('pace · 71%');
    expect(el.querySelector('.usage-bar')).toBeNull();
    await act(async () => { (el.querySelector('button[aria-label="Show the usage card"]') as HTMLElement).click(); });
    expect(localStorage.getItem(USAGE_WIDGET_KEY)).toBeNull();
  });

  it('after the reset, says the limit reset, not that there is no limit', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, seatWaiting: true });
    await render(<UsageWidget />);
    expect(el.textContent).toContain('limit reset');
    expect(el.textContent).not.toContain('no limit');
    // Nothing read since the reset: unknown, not 0%.
    expect(el.textContent).toContain('—used');
    expect(el.textContent).not.toContain('0%');
    // Its popover says why, and draws no chart of the analytics source's series as if there were no limit.
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    expect(document.querySelector('.usage-pop')?.textContent).toContain('first reading comes with your next chat turn');
    expect(document.querySelector('.usage-pop .usage-chart')).toBeNull();
  });

  it('shows unknown spend as a dash, not $0, with no seat and no analytics source', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, providers: null, insights: 'unconfigured' });
    await render(<UsageWidget />);
    // Nor a flat $0 chart in its popover.
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    expect(document.querySelector('.usage-pop')).not.toBeNull();
    expect(document.querySelector('.usage-pop .usage-chart')).toBeNull();
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    expect(el.textContent).toContain('—seat');
    expect(el.textContent).toContain('Your Claude seat isn\'t read');
    expect(el.textContent).not.toContain('$0');
  });

  it('reads once for the widget and the rail together', async () => {
    await render(<><UsageWidget /><UsageRailDot /></>);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it('with usage-spend on, the card says today to the cent, as the summary under it does (Bugbot on #2582)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue({ ...SPEND, today: { ...SPEND.today, usd: 11.6 }, byProvider: [{ provider: 'claude', monthUsd: 159, todayUsd: 11.6, unpricedTokens: 0 }] });
    await render(<UsageWidget />);
    expect(el.textContent).toContain('Today, Dec 4: $11.60 · termag only, est.');
    expect(el.textContent).not.toContain('$12 ');
  });

  it('with usage-spend on, the headline becomes the termag total and its dates, and the pace bar stays', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    expect(el.textContent).toContain('$159in termag');
    expect(el.textContent).toContain('Dec 1–4');
    expect(el.textContent).toContain('Today, Dec 4: $4.00 · termag only, est.');
    // The pace bar stays under the spend headline.
    expect(el.querySelector('.usage-bar')).not.toBeNull();
    // The termag figure takes no tone: it has no limit, so the seat's pace state must not paint it.
    expect(el.querySelector('.usage-pace')?.classList.contains('usage-tone')).toBe(false);
    // The seat is not in the termag figure (it has its own labelled line under the bar).
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
  });

  it('with usage-spend on, the popover says the ledger figures once and drops the analytics source termag rows', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    const pop = document.querySelector('.usage-pop')?.textContent ?? '';
    expect(pop).toContain('list-price estimates');
    expect(pop).toContain('Today · Dec 4');
    expect(pop).not.toContain('Claude, termag only');
    expect(pop).not.toContain('Fireworks, Codex');
    // The seat's own rows keep their label: the seat is not termag's figure.
    expect(pop).toContain('Claude, whole seat$4,970');
  });

  it('with usage-spend on, a warning or over seat paints neither the card nor the one-line termag figure', async () => {
    // Regression (Bugbot on #2536, and the one-line form it missed): the termag figure has no limit.
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, state: 'over' } });
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-widget')?.getAttribute('data-tone')).toBe('over');
    expect(el.querySelector('.usage-pace')?.classList.contains('usage-tone')).toBe(false);
    await act(async () => { (el.querySelector('button[aria-label="Collapse usage to one line"]') as HTMLElement).click(); });
    expect(el.querySelector('.usage-line .usage-tone')).toBeNull();
    expect(el.querySelector('.usage-line .usage-spend-figure')?.textContent).toBe('$159');
    // Nor an unlabelled seat dot beside it (Devin on #2536); the card keeps the seat, labelled.
    expect(el.querySelector('.usage-line .usage-dot')).toBeNull();
  });

  it('with usage-spend on and a seat, the pace bar keeps its seat label under the termag headline (Devin on #2536)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    const subs = [...el.querySelectorAll('.usage-card .usage-sub')].map(x => x.textContent);
    expect(subs).toEqual(['Seat: $5.0k of $7.0k, on pace', 'Today, Dec 4: $4.00 · termag only, est.']);
  });

  it('with usage-spend on and no seat, no bar and no seat label, only today', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null });
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-bar')).toBeNull();
    expect([...el.querySelectorAll('.usage-card .usage-sub')].map(x => x.textContent)).toEqual(['Today, Dec 4: $4.00 · termag only, est.']);
  });

  it('with usage-spend on, a month under a dollar reads in cents in the headline (Devin on #2536)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue({ ...SPEND, month: { ...SPEND.month, usd: 0.3 }, today: { ...SPEND.today, usd: 0.2 } });
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$0.30in termag');
  });

  it('without usage-spend, the one-line form keeps its seat dot', async () => {
    localStorage.setItem(USAGE_WIDGET_KEY, 'line');
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-line .usage-dot')).not.toBeNull();
  });

  it('with usage-spend on, the one-line form names its dates too', async () => {
    localStorage.setItem(USAGE_WIDGET_KEY, 'line');
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue(SPEND);
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-line')?.textContent).toBe('$159in termag · Dec 1–4');
  });

  it('with usage-spend on and the spend read failed, the pace headline stands', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    await render(<UsageWidget />);
    expect(el.textContent).toContain('0.9×even pace');
  });

  it('with usage-spend on, holds the card until the spend read answers, so its headline never changes meaning (#2536)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    let answer: (v: SpendSummaryData) => void = () => {};
    mocks.getSpend.mockReturnValue(new Promise<SpendSummaryData>(r => { answer = r; }));
    await render(<UsageWidget />);
    // The pace is in, the spend isn't: no card yet, rather than the seat's headline that the termag total replaces.
    expect(mocks.get).toHaveBeenCalled();
    expect(el.querySelector('.usage-widget')).toBeNull();
    expect(el.textContent).not.toContain('even pace');
    await act(async () => { answer(SPEND); });
    // It appears once, in its final form: the termag total, the seat's line and today.
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
    expect(el.querySelector('.usage-spend-seat-sub')).not.toBeNull();
  });

  it('with usage-spend on, a spend read that fails after a wait shows the pace card', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    let fail: (e: Error) => void = () => {};
    mocks.getSpend.mockReturnValue(new Promise<SpendSummaryData>((_, r) => { fail = r; }));
    await render(<UsageWidget />);
    expect(el.querySelector('.usage-widget')).toBeNull();
    await act(async () => { fail(new Error('503')); });
    expect(el.textContent).toContain('0.9×even pace');
  });

  it('with usage-spend on, a failure from a read before a remount doesn\'t end the new wait (Bugbot on #2676)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    const reads: Array<{ ok: (v: SpendSummaryData) => void; fail: (e: Error) => void }> = [];
    mocks.getSpend.mockImplementation(() => new Promise<SpendSummaryData>((ok, fail) => { reads.push({ ok, fail }); }));
    await render(<UsageWidget />);
    await act(async () => root.render(<MemoryRouter><span /></MemoryRouter>));
    await render(<UsageWidget />);
    expect(reads).toHaveLength(2);
    await act(async () => { reads[0].fail(new Error('aborted')); });
    expect(el.querySelector('.usage-widget')).toBeNull();
    await act(async () => { reads[1].ok(SPEND); });
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
  });

  it('with usage-spend on, an overlapping refetch that fails doesn\'t end the wait while the first read may still land (Bugbot on #2676)', async () => {
    mocks.flags = { ...mocks.flags, 'usage-spend-enabled': true };
    const reads: Array<{ ok: (v: SpendSummaryData) => void; fail: (e: Error) => void }> = [];
    mocks.getSpend.mockImplementation(() => new Promise<SpendSummaryData>((ok, fail) => { reads.push({ ok, fail }); }));
    await render(<UsageWidget />);
    // The tab comes back while the first read is out: a second read.
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(reads).toHaveLength(2);
    await act(async () => { reads[1].fail(new Error('429')); });
    expect(el.querySelector('.usage-widget')).toBeNull();
    await act(async () => { reads[0].ok(SPEND); });
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
  });

  it('without usage-spend, the headline is the pace\'s and nothing asks the spend route', async () => {
    await render(<UsageWidget />);
    expect(el.textContent).toContain('0.9×even pace');
    expect(mocks.getSpend).not.toHaveBeenCalled();
  });

  it('hides from the popover, with no trip to Settings', async () => {
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    const hide = [...document.querySelectorAll('.usage-pop button')].find(b => b.textContent === 'Hide from the sidebar') as HTMLElement;
    await act(async () => { hide.click(); });
    expect(localStorage.getItem('termag.usage.sidebar')).toBe('off');
    expect(el.querySelector('.usage-widget')).toBeNull();
  });

  it('collapsed early in the month, says the share used and invents no pace', async () => {
    localStorage.setItem(USAGE_WIDGET_KEY, 'line');
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, pace: null } });
    await render(<UsageWidget />);
    expect(el.textContent).toContain('71%used');
    expect(el.textContent).not.toContain('pace ·');
  });

  it('opens the popover on click, with the facts and Open Usage', async () => {
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    const pop = document.querySelector('.usage-pop');
    expect(pop?.textContent).toContain('$4,970 of your $7,000 Claude limit');
    // Where each comes from: the whole seat from Anthropic, with how fresh; the estimates termag only.
    expect(pop?.textContent).toContain('Your whole seat, from Anthropic, every machine · read 10 min ago');
    expect(pop?.textContent).toContain('Claude, whole seat$4,970');
    expect(pop?.textContent).toContain('Fireworks, Codex');
    expect(pop?.textContent).toContain('termag only, est.');
    expect(pop?.textContent).toContain('≈ $166');
    expect(pop?.querySelector('a[href="/settings?from=chat#usage"]')).not.toBeNull();
  });

  it('lifts the archive toast by its height, and lets it back down when it goes', async () => {
    const was = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private cb: ResizeObserverCallback) {}
      observe() { this.cb([{ borderBoxSize: [{ blockSize: 74, inlineSize: 240 }], contentRect: { height: 72 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      await render(<UsageWidget />);
      expect(document.documentElement.style.getPropertyValue('--sb-usage-h')).toBe('74px');
      act(() => root.unmount());
      expect(document.documentElement.style.getPropertyValue('--sb-usage-h')).toBe('');
      root = createRoot(el);
    } finally {
      globalThis.ResizeObserver = was;
    }
  });

  it('closes its popover when the sidebar collapses to the rail, where the card is hidden', async () => {
    await render(<UsageWidget />);
    await act(async () => { (el.querySelector('.usage-widget-open') as HTMLElement).click(); });
    expect(document.querySelector('.usage-pop')).not.toBeNull();
    await act(async () => { setSidebarCollapsed(true); });
    expect(document.querySelector('.usage-pop')).toBeNull();
    await act(async () => { setSidebarCollapsed(false); });
  });

  it('a hover still waiting doesn\'t reopen a popover a click just closed', async () => {
    vi.useFakeTimers();
    try {
      await render(<UsageWidget />);
      const card = el.querySelector('.usage-widget') as HTMLElement;
      const open = el.querySelector('.usage-widget-open') as HTMLElement;
      await act(async () => { card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
      await act(async () => { open.click(); });
      await act(async () => { open.click(); });
      expect(document.querySelector('.usage-pop')).toBeNull();
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(document.querySelector('.usage-pop')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the collapsed sidebar\'s dot', () => {
  it('names the pace and takes its tone', async () => {
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, state: 'warning' } });
    await render(<UsageRailDot />);
    expect(el.querySelector('.usage-rail')?.getAttribute('data-tone')).toBe('warning');
    expect(el.querySelector('button')?.getAttribute('aria-label')).toContain('0.9× even pace');
    // The person's avatar, with the dot on it, as the mock has it.
    expect(el.querySelector('.usage-rail .usage-rail-avatar')).not.toBeNull();
    expect(el.querySelector('.usage-rail .usage-rail-dot')).not.toBeNull();
  });
});
