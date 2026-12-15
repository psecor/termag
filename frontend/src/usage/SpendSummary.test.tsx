// @vitest-environment jsdom
// The shared spend summary: the termag total with its
// dates, today, the providers that drove it, the folded unpriced line, the
// coverage note said once, and the seat line only with a readable seat.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsagePace } from './pace';
import type { SpendSummaryData } from './spend';

const mocks = vi.hoisted(() => ({ flags: {} as Record<string, unknown>, getSpend: vi.fn(), getPace: vi.fn() }));
vi.mock('../flags', async () => {
  const actual = await vi.importActual<typeof import('../flags')>('../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../services/api', async () => {
  const actual = await vi.importActual<typeof import('../services/api')>('../services/api');
  return { ...actual, usageSpendApi: { get: mocks.getSpend }, usagePaceApi: { get: mocks.getPace } };
});

import { resetUsagePaceForTests } from './useUsagePace';
import { resetUsageSpendForTests } from './useUsageSpend';
import { SpendChip, SpendLabSummary, SpendSummary, seatLineWords } from './SpendSummary';

const DATA: SpendSummaryData = {
  month: { usd: 159, from: '2026-12-01', to: '2026-12-04' },
  today: { usd: 4, date: '2026-12-04' },
  byProvider: [
    { provider: 'claude', monthUsd: 135, todayUsd: 3, unpricedTokens: 0 },
    { provider: 'fireworks', monthUsd: 24, todayUsd: 1, unpricedTokens: 0 },
  ],
  coverage: { estimatedTokens: 0, unpricedTokens: 0, unpriced: [], unattributedUsd: 0, attributableUsd: 159, unattributedShare: 0, excluded: { cloudUsd: 0, homeOrTmpUsd: 0 } },
};

const PACE: UsagePace = {
  now: '2026-12-04T20:40:00.000Z',
  month: { start: '2026-12-01T00:00:00.000Z', resetAt: '2027-01-01T00:00:00.000Z' },
  seatWaiting: false,
  seat: { usedUsd: 4970, limitUsd: 7000, limitReached: false, severity: null, currency: 'USD', at: '2026-12-04T20:30:00.000Z' },
  pace: { pace: 0.93, usedPct: 0.71, evenPct: 0.762, projectedUsd: 6040, hitsLimitOn: null, overByUsd: null, state: 'calm' },
  providers: null, daily: [], insights: 'ok',
};

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };

beforeEach(() => {
  resetUsageSpendForTests();
  resetUsagePaceForTests();
  mocks.flags = {};
  mocks.getSpend.mockReset().mockResolvedValue(DATA);
  mocks.getPace.mockReset().mockResolvedValue(PACE);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('SpendSummary', () => {
  it('leads with the termag total and its dates, today dated under it', async () => {
    await render(<SpendSummary data={DATA} />);
    expect(el.textContent).toContain('$159');
    expect(el.textContent).toContain('in termag');
    expect(el.textContent).toContain('Dec 1–4');
    expect(el.textContent).toContain('Today · Dec 4$4.00');
  });

  it('today\'s section is today\'s only: its providers by today\'s dollars, never the month again (review on #2536)', async () => {
    await render(<SpendSummary data={DATA} />);
    const rows = [...el.querySelectorAll('.usage-facts dt')].map(d => d.textContent);
    expect(rows).toEqual(['Today · Dec 4', 'Claude · today', 'Fireworks · today']);
    expect([...el.querySelectorAll('.usage-facts dd')].map(d => d.textContent)).toEqual(['$4.00', '$3.00', '$1.00']);
    // The month total is the headline's, said once.
    expect(el.textContent?.match(/\$159/g)).toHaveLength(1);
    expect(el.textContent).not.toContain('$135');
  });

  it('with one provider, its line is today\'s ("Claude · today $126"), never the month again (review on #2536)', async () => {
    const d: SpendSummaryData = { ...DATA, month: { ...DATA.month, usd: 373 }, today: { ...DATA.today, usd: 126 }, byProvider: [{ provider: 'claude', monthUsd: 373, todayUsd: 126, unpricedTokens: 0 }] };
    await render(<SpendSummary data={d} />);
    expect(el.textContent?.match(/\$373/g)).toHaveLength(1);
    const facts = [...el.querySelectorAll('.usage-facts dt')].map(x => `${x.textContent} ${x.nextElementSibling?.textContent}`);
    expect(facts).toEqual(['Today · Dec 4 $126.00', 'Claude · today $126.00']);
  });

  it('splits Claude into its inference backends, Bedrock and Fireworks, when today ran on both (review on #2552)', async () => {
    const d: SpendSummaryData = { ...DATA, month: { ...DATA.month, usd: 373 }, today: { ...DATA.today, usd: 126 }, byProvider: [{
      provider: 'claude', monthUsd: 373, todayUsd: 126, unpricedTokens: 0, byBackend: [
        { backend: 'bedrock', monthUsd: 300, todayUsd: 100, unpricedTokens: 0 },
        { backend: 'fireworks', monthUsd: 73, todayUsd: 26, unpricedTokens: 0 },
      ] }] };
    await render(<SpendSummary data={d} />);
    const facts = [...el.querySelectorAll('.usage-facts dt')].map(x => `${x.textContent} ${x.nextElementSibling?.textContent}`);
    expect(facts).toEqual(['Today · Dec 4 $126.00', 'Claude via Bedrock gateway · today $100.00', 'Claude via Fireworks · today $26.00']);
  });

  it('is in cents always, so a figure never reads as falling when a second backend splits it', async () => {
    const one: SpendSummaryData = { ...DATA, today: { ...DATA.today, usd: 11.6 }, byProvider: [{ provider: 'claude', monthUsd: 50, todayUsd: 11.6, unpricedTokens: 0 }] };
    await render(<SpendSummary data={one} />);
    expect([...el.querySelectorAll('.usage-facts dd')].map(x => x.textContent)).toEqual(['$11.60', '$11.60']);
    const split: SpendSummaryData = { ...one, today: { ...one.today, usd: 11.7 }, byProvider: [{ provider: 'claude', monthUsd: 50, todayUsd: 11.7, unpricedTokens: 0, byBackend: [
      { backend: 'bedrock', monthUsd: 40, todayUsd: 11.6, unpricedTokens: 0 },
      { backend: 'fireworks', monthUsd: 10, todayUsd: 0.1, unpricedTokens: 0 },
    ] }] };
    await render(<SpendSummary data={split} />);
    expect([...el.querySelectorAll('.usage-facts dd')].map(x => x.textContent)).toEqual(['$11.70', '$11.60', '$0.10']);
    // The month headline stays whole dollars.
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
  });

  it('says a positive figure under a cent as "<$0.01", never $0.00', async () => {
    await render(<SpendSummary data={{ ...DATA, today: { ...DATA.today, usd: 0.003 }, byProvider: [{ provider: 'claude', monthUsd: 50, todayUsd: 0.003, unpricedTokens: 0 }] }} />);
    expect([...el.querySelectorAll('.usage-facts dd')].map(x => x.textContent)).toEqual(['<$0.01', '<$0.01']);
  });

  it('split, the rows add up to the today they sit under, to the cent (Bugbot, Devin on #2552)', async () => {
    const d: SpendSummaryData = { ...DATA, today: { ...DATA.today, usd: 11.8 + 2.333 }, byProvider: [
      { provider: 'claude', monthUsd: 50, todayUsd: 11.8, unpricedTokens: 0, byBackend: [
        { backend: 'bedrock', monthUsd: 40, todayUsd: 10.4, unpricedTokens: 0 },
        { backend: 'fireworks', monthUsd: 10, todayUsd: 1.4, unpricedTokens: 0 },
      ] },
      { provider: 'codex', monthUsd: 9, todayUsd: 2.333, unpricedTokens: 0 },
    ] };
    await render(<SpendSummary data={d} />);
    const dd = [...el.querySelectorAll('.usage-facts dd')].map(x => Math.round(Number(x.textContent!.replace(/[$,]/g, '')) * 100));
    expect(dd[0]).toBe(1413);
    expect(dd.slice(1).reduce((a, c) => a + c, 0)).toBe(dd[0]);
    expect([...el.querySelectorAll('.usage-facts dd')].map(x => x.textContent)).toEqual(['$14.13', '$10.40', '$2.33', '$1.40']);
  });

  it('with its headline, the coverage keeps the headline\'s dates and does not say them twice', async () => {
    await render(<SpendSummary data={{ ...DATA, coverage: { ...DATA.coverage, unattributedUsd: 3 } }} />);
    expect(el.querySelector('.usage-spend-note')?.textContent).toBe('termag only · list-price estimates · $3 not yet tied to a project');
  });

  it('lets a long provider label wrap so the amounts stay in view, but never inside the date (Devin on #2549)', async () => {
    const css = readFileSync(join(__dirname, 'usage.css'), 'utf8');
    expect(css).not.toMatch(/\.usage-spend \.usage-facts dt \{[^}]*white-space: nowrap/);
    expect(css).toMatch(/\.usage-spend \.usage-facts \{[^}]*minmax\(0, 1fr\) auto/);
    await render(<SpendSummary data={DATA} />);
    expect(el.querySelector('.usage-facts dt .usage-nowrap')?.textContent).toBe('Dec 4');
  });

  it('states the scope once, near the top, as list-price estimates — not per figure', async () => {
    await render(<SpendSummary data={DATA} />);
    expect(el.querySelectorAll('.usage-spend-note')).toHaveLength(1);
    expect(el.querySelector('.usage-spend-note')?.textContent).toBe('termag only · list-price estimates');
  });

  it('shows the Cursor estimate on its own line, outside the providers and the total, labelled an estimate', async () => {
    const d: SpendSummaryData = {
      ...DATA,
      coverage: { ...DATA.coverage, estimatedTokens: 2_000_000 },
      cursorEstimate: { usd: 2.5, utcTodayUsd: 0, tokens: 2_000_000, rate: { name: 'Cursor Auto, input', usdPerMTok: 1.25, asOf: '2025-09-15', source: 'x' }, basis: 'estimate' },
    };
    await render(<SpendSummary data={d} />);
    expect(el.querySelector('.usage-spend-estimate')?.textContent).toBe("Cursor, estimate at Cursor's rates: ~$3 this month · 2M tokens at $1.25/M (Sep 2025 rate)");
    expect([...el.querySelectorAll('.usage-facts dt')].map(x => x.textContent)).toEqual(['Today · Dec 4', 'Claude · today', 'Fireworks · today']);
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
    expect(el.querySelector('.usage-spend-note')?.textContent).toBe('termag only · list-price estimates · the Cursor estimate is not in the total');
  });

  it('has no Cursor line without the estimate (flag off)', async () => {
    await render(<SpendSummary data={DATA} />);
    expect(el.querySelector('.usage-spend-estimate')).toBeNull();
  });

  it('folds the providers at $0 into one unpriced line, never a guessed rate', async () => {
    const d: SpendSummaryData = {
      ...DATA,
      byProvider: [...DATA.byProvider, { provider: 'fireworks', monthUsd: 0, todayUsd: 0, unpricedTokens: 665_000 }],
      coverage: { ...DATA.coverage, unpricedTokens: 665_000, unpriced: [{ provider: 'fireworks', model: 'auto', backend: 'fireworks', tokens: 665_000 }] },
    };
    await render(<SpendSummary data={d} />);
    expect(el.textContent).toContain('No price yet, $0: Fireworks Auto · 665k tokens');
  });

  it('adds the coverage note when part of the number is unattributed', async () => {
    const d = { ...DATA, coverage: { ...DATA.coverage, unattributedUsd: 3 } };
    await render(<SpendSummary data={d} />);
    expect(el.querySelector('.usage-spend-note')?.textContent).toContain('$3 not yet tied to a project');
  });

  it('with a readable seat, its line keeps its own label and is not in the termag total', async () => {
    await render(<SpendSummary data={DATA} pace={PACE} />);
    expect(el.textContent).toContain('Seat: $5.0k of $7.0k, on pace');
    expect(el.querySelector('.usage-pace')?.textContent).not.toContain('$5.0k');
  });

  it('with no seat reading, the second line is absent, not zero', async () => {
    await render(<SpendSummary data={DATA} pace={{ ...PACE, seat: null, pace: null }} />);
    expect(el.querySelector('.usage-spend-seat')).toBeNull();
  });
});

describe('seatLineWords', () => {
  it('says ahead when the pace passes even', () => {
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: 1.4 } })).toContain(', ahead');
    expect(seatLineWords(PACE)).toContain(', on pace');
  });

  it('at the limit says so, never on pace, whatever the ratio (Devin on #2536)', () => {
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: 0.8, state: 'over' } })).toBe('Seat: $5.0k of $7.0k, limit reached');
    expect(seatLineWords({ ...PACE, seat: { ...PACE.seat!, limitReached: true }, pace: { ...PACE.pace!, pace: null } })).toBe('Seat: $5.0k of $7.0k, limit reached');
  });

  it('a warning seat says its own cause, never ahead when the ratio is not (Devin and Bugbot on #2536)', () => {
    // 90% used, under even pace.
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: 0.95, usedPct: 0.92, state: 'warning' } })).toBe('Seat: $5.0k of $7.0k, 92% used');
    // Projected to hit the limit before the reset, while on pace.
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: 0.98, hitsLimitOn: '2026-12-28', state: 'warning' } })).toBe('Seat: $5.0k of $7.0k, hits the limit Dec 28');
    // Too early for a ratio, 90% used: still not "ahead".
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: null, usedPct: 0.9, state: 'warning' } })).toBe('Seat: $5.0k of $7.0k, 90% used');
    // Truly ahead.
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: 1.2, state: 'warning' } })).toBe('Seat: $5.0k of $7.0k, ahead');
  });

  it('says nothing about the pace while the month is too young for one', () => {
    // Regression (Bugbot on #2536): an unknown ratio read as "on pace".
    expect(seatLineWords({ ...PACE, pace: { ...PACE.pace!, pace: null } })).toBe('Seat: $5.0k of $7.0k');
  });
});

describe('the Labs surfaces', () => {
  it('are nothing without usage-spend, and ask nothing', async () => {
    await render(<SpendLabSummary />);
    expect(el.textContent).toBe('');
    expect(mocks.getSpend).not.toHaveBeenCalled();
    expect(mocks.getPace).not.toHaveBeenCalled();
  });

  it('the chip is the headline: the total and its dates, through to Settings › Usage, scope in its title', async () => {
    mocks.flags = { 'usage-spend-enabled': true, 'settings-redesign-enabled': true, 'usage-pace-enabled': true };
    await render(<SpendChip />);
    const a = el.querySelector('a.usage-spend-chip');
    // Said as the person's own total, never as the open chat's figure beside the chat's name (12-07).
    expect(a?.textContent).toBe('Your total: $159 · Dec 1–4');
    expect(a?.getAttribute('href')).toBe('/settings?from=labs#usage');
    const label = 'Your total: $159 · Dec 1–4. Your termag spend this month: list-price estimates, termag only; not this chat\'s.';
    expect(a?.getAttribute('title')).toBe(label);
    expect(a?.getAttribute('aria-label')).toBe(label);
    // Label in name (WCAG 2.5.3, Devin on #2573): the accessible name begins with the visible text, word for word.
    expect(a?.getAttribute('aria-label')?.startsWith(a!.textContent!)).toBe(true);
    // A narrow bar cuts the label, never the amount or its dates (Bugbot on #2573): two parts, and the CSS that shrinks
    // only the first. jsdom has no layout, so the rules themselves are what's checked here; the PR demo shows it narrow.
    expect(a?.querySelector('.usage-spend-chip-who')?.textContent).toBe('Your total:');
    expect(a?.querySelector('.usage-spend-chip-figure')?.textContent).toBe('$159 · Dec 1–4');
    const css = readFileSync(join(__dirname, 'usage.css'), 'utf8');
    expect(css).toMatch(/\.usage-spend-chip \{ display: inline-flex;/);
    expect(css).toMatch(/\.usage-spend-chip-who \{[^}]*flex: 0 1 auto;[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis/);
    expect(css).toMatch(/\.usage-spend-chip-figure \{ flex: none; \}/);
  });

  it('the card under New project leads with the month and its dates, then today, then Open Usage, one read shared (12-07)', async () => {
    mocks.flags = { 'usage-spend-enabled': true, 'settings-redesign-enabled': true, 'usage-pace-enabled': true };
    await render(<><SpendLabSummary /><SpendChip /></>);
    const card = el.querySelector('.usage-spend-labs')!;
    const spend = card.querySelector('.usage-spend')!;
    // The month is the card's first line, the Chat widget's headline: total and its range together.
    expect(spend.firstElementChild?.className).toBe('usage-top');
    expect(card.querySelector('.usage-top .usage-pace')?.textContent).toBe('$159in termag');
    expect(card.querySelector('.usage-top .usage-right')?.textContent).toBe('Dec 1–4');
    // Today below it, today's rows only: the month figure is never repeated there (review on #2536).
    const order = [...spend.children].map(c => c.className);
    expect(order.indexOf('usage-top')).toBeLessThan(order.indexOf('usage-facts'));
    expect(card.querySelector('.usage-facts')?.textContent).not.toContain('$159');
    expect([...card.querySelectorAll('.usage-facts dt')].map(d => d.textContent)).toEqual(['Today · Dec 4', 'Claude · today', 'Fireworks · today']);
    expect(card.textContent?.match(/\$159/g)).toHaveLength(1);
    expect(card.querySelector('a')?.getAttribute('href')).toBe('/settings?from=labs#usage');
    // The top bar chip stays as it is (whether to drop it is the call); both from one read.
    expect(el.querySelector('.usage-spend-chip')?.textContent).toBe('Your total: $159 · Dec 1–4');
    expect(mocks.getSpend).toHaveBeenCalledTimes(1);
  });

  it('the card\'s month notes sit under the month headline and never carry a date range without its dollar figure (12-07)', async () => {
    mocks.flags = { 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue({
      ...DATA, month: { ...DATA.month, usd: 417, to: '2026-12-07' }, today: { usd: 0, date: '2026-12-07' }, byProvider: [],
      coverage: { ...DATA.coverage, unattributedUsd: 23, unpricedTokens: 8_000_000, unpriced: [{ provider: 'codex', model: 'gpt-6.2-sol', backend: 'openai', tokens: 8_000_000 }] },
    });
    await render(<SpendLabSummary />);
    const spend = el.querySelector('.usage-spend-labs .usage-spend')!;
    const order = [...spend.children].map(c => c.className);
    expect(order[0]).toBe('usage-top');
    expect(spend.querySelector('.usage-top')?.textContent).toBe('$417in termagDec 1–7');
    // The month's notes come after the headline that dates them, with no range of their own.
    expect(order.indexOf('usage-spend-unpriced')).toBeGreaterThan(0);
    expect(spend.querySelector('.usage-spend-unpriced')?.textContent).toMatch(/^No price yet/);
    expect(spend.querySelector('.usage-spend-note')?.textContent).toBe('termag only · list-price estimates · $23 not yet tied to a project');
    // "Dec 1–7" appears exactly once on the card, beside $417.
    expect(spend.textContent?.match(/Dec 1–7/g)).toHaveLength(1);
    expect(spend.textContent).not.toMatch(/Dec 1–7:/);
    expect(spend.textContent).toContain('Today · Dec 7$0.00');
  });

  it.each([
    ['the classic Settings (no Usage section)', { 'usage-spend-enabled': true, 'usage-pace-enabled': true }],
    ['the redesign without usage-pace (Usage hidden)', { 'usage-spend-enabled': true, 'settings-redesign-enabled': true }],
  ])('with %s, neither Lab surface links to a Usage section that is not there (Devin on #2536)', async (_, flags) => {
    mocks.flags = flags;
    await render(<><SpendLabSummary /><SpendChip /></>);
    expect(el.querySelector('a')).toBeNull();
    // The figures still show: the chip as plain text, the card's today.
    const chip = el.querySelector('span.usage-spend-chip');
    expect(chip?.textContent).toBe('Your total: $159 · Dec 1–4');
    // Unlinked, it still says in full whose total it is.
    expect(chip?.getAttribute('aria-label')?.startsWith(chip!.textContent!)).toBe(true);
    expect(chip?.getAttribute('aria-label')).toContain('Your termag spend this month');
    expect(el.querySelector('.usage-spend-labs')?.textContent).toContain('Today · Dec 4$4');
  });

  it('a month under a dollar reads in cents, never $0 (Devin on #2536)', async () => {
    mocks.flags = { 'usage-spend-enabled': true };
    mocks.getSpend.mockResolvedValue({ ...DATA, month: { ...DATA.month, usd: 0.3 }, today: { ...DATA.today, usd: 0.2 } });
    await render(<SpendChip />);
    expect(el.querySelector('.usage-spend-chip')?.textContent).toBe('Your total: $0.30 · Dec 1–4');
  });

  it('with usage-pace on and a readable seat, the card adds the seat as its own second line', async () => {
    mocks.flags = { 'usage-spend-enabled': true, 'usage-pace-enabled': true };
    await render(<SpendLabSummary />);
    expect(el.querySelector('.usage-spend-seat')?.textContent).toBe('Seat: $5.0k of $7.0k, on pace');
    // The seat line sits under the card's own termag headline, never added into it.
    expect(el.querySelector('.usage-pace')?.textContent).toBe('$159in termag');
    const kids = [...el.querySelector('.usage-spend')!.children].map(c => c.className);
    expect(kids.slice(0, 2)).toEqual(['usage-top', 'usage-spend-seat']);
  });

  it('without usage-pace, no seat line and no pace read', async () => {
    mocks.flags = { 'usage-spend-enabled': true };
    await render(<SpendLabSummary />);
    expect(el.querySelector('.usage-spend-seat')).toBeNull();
    expect(mocks.getPace).not.toHaveBeenCalled();
  });
});
