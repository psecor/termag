// @vitest-environment jsdom
// Settings › Usage: the seat's pace, no limit, over the limit, the providers
// with their estimates, and the sidebar switch.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsagePace } from '../../../usage/pace';
import type { UsageTermag } from '../../../usage/termag';

const mocks = vi.hoisted(() => ({ get: vi.fn(), termag: vi.fn() }));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, usagePaceApi: { get: mocks.get, termag: mocks.termag } };
});

import { USAGE_SIDEBAR_KEY } from '../../../usage/sidebarPref';
import { USAGE_SEEN_KEY } from '../../../usage/usageSeen';
import { UsagePanel } from './UsagePanel';
import { setUsageTimeZoneForTests } from '../../../usage/pace';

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

const TERMAG: UsageTermag = {
  insights: 'ok',
  month: { usd: 412, models: [{ model: 'claude-opus-5-5', usd: 300 }, { model: 'accounts/fireworks/models/kimi-k3', usd: 100 }, { model: 'Other', usd: 12 }] },
  week: { usd: 140, priorUsd: 100 },
  cacheHitRate: 0.91,
  conversations: [
    { id: 's1', title: 'Settings redesign', project: 'termag', kind: 'chat', usd: 120, usdApprox: false, delegatedUsd: 40, delegatedAsks: 3, lastAt: null, session: { projectId: 'p1', workstream: 'ws-2' } },
    { id: 's2', title: null, project: 'webapp', kind: 'interactive', usd: 60, usdApprox: true, delegatedUsd: null, delegatedAsks: 0, lastAt: null, session: null },
  ],
};

let root: Root;
let el: HTMLDivElement;
const render = async () => { await act(async () => root.render(<MemoryRouter><UsagePanel /></MemoryRouter>)); };

beforeEach(() => {
  localStorage.clear();
  mocks.get.mockReset().mockResolvedValue(CALM);
  mocks.termag.mockReset().mockResolvedValue(TERMAG);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings › Usage', () => {
  it('shows the seat\'s pace, neutral when calm, with the projection and the reset', async () => {
    // As #2251's route answers: no rateFrom, the analytics source present.
    mocks.get.mockResolvedValue({ ...CALM, rateFrom: undefined });
    await render();
    expect(el.textContent).toContain('0.9×');
    expect(el.textContent).toContain('71% used');
    expect(el.textContent).toContain('$4,970 of your $7,000 Claude limit');
    expect(el.textContent).toContain('Projected ≈ $6,040 by Nov 30');
    expect(el.textContent).toContain('Resets Tue Dec 1, 12:00 AM UTC · in 7 days');
    expect(el.textContent).toContain('even 76% · Mon 8:40 PM UTC');
    expect(el.querySelector('.usage-hero')?.getAttribute('data-tone')).toBe('calm');
    expect(el.querySelector('.sr-callout')).toBeNull();
  });

  it('names each source: Claude the whole seat from Anthropic, Fireworks and Codex termag-only estimates outside the limit', async () => {
    await render();
    expect(el.textContent).toContain('Your whole seat, from Anthropic: every machine and claude.ai, not just termag · read 10 min ago');
    expect(el.textContent).toContain('Claudewhole seat');
    expect(el.textContent).toContain('Fireworkstermag only, estimate');
    expect(el.textContent).toContain('Codextermag only, estimate');
    expect(el.textContent).toContain('Not part of your Claude limit');
    expect(el.textContent).toContain('in all');
    expect(el.textContent).toContain('Claude Code in termag cost $4,210 this month by its own figures');
  });

  it('says when the seat\'s readings start, and that the line before is drawn, not read', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seatSamples: [{ usedUsd: 4800, readAt: '2026-11-22T22:00:00.000Z' }], seatSince: '2026-11-22T22:00:00.000Z', rateFrom: 'month' });
    await render();
    expect(el.textContent).toContain('Readings since Nov 22; before that, a straight line from the reset');
    expect(el.textContent).toContain('The dashed line runs the month\'s average so far');
    expect(el.querySelector('.usage-chart-lead')).not.toBeNull();
  });

  it('names the month\'s average as the rate behind a limit warning, and says when there is no projection yet', async () => {
    mocks.get.mockResolvedValue({ ...CALM, rateFrom: 'month', pace: { ...CALM.pace!, pace: 1.2, hitsLimitOn: '2026-11-27', state: 'warning' } });
    await render();
    expect(el.textContent).toContain('At this month\'s average so far you hit your limit on Nov 27');
    await act(async () => root.render(<MemoryRouter><div /></MemoryRouter>));
    mocks.get.mockResolvedValue({ ...CALM, rateFrom: null, pace: { ...CALM.pace!, projectedUsd: null } });
    await render();
    expect(el.textContent).toContain('no projection yet');
    expect(el.textContent).not.toContain('at the limit');
  });

  it('keys the chart, gives the rate a day, marks each provider, and dates the limit when termag saw it', async () => {
    await render();
    expect(el.querySelector('[aria-label="Chart key"]')?.textContent).toBe('Claude, whole seatBefore termag\'s first readingProjectedEven paceLimit');
    expect(el.textContent).toContain('the month\'s average so far ($150 a day)');
    expect([...el.querySelectorAll('.usage-letter')].map(x => x.textContent)).toEqual(['C', 'F', 'X']);
    expect(el.querySelector('.usage-chart-end-label')?.textContent).toBe('≈ $6.0k');
    // The hits label is the route's UTC day, as the warning says it; a clipped line's figure says it's the reset's.
    await act(async () => root.render(<MemoryRouter><div /></MemoryRouter>));
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, projectedUsd: 20_000, hitsLimitOn: '2026-11-27', state: 'warning' } });
    await render();
    expect([...el.querySelectorAll('.usage-chart-limit-label')].map(x => x.textContent)).toContain('hits Nov 27');
    expect(el.querySelector('.usage-chart-end-label')?.textContent).toBe('≈ $20k by Nov 30');
    expect(localStorage.getItem(USAGE_SEEN_KEY)).toBe('1');
    await act(async () => root.render(<MemoryRouter><div /></MemoryRouter>));
    mocks.get.mockResolvedValue({ ...CALM, limitHitAt: '2026-11-21T09:00:00.000Z', seat: { ...CALM.seat!, usedUsd: 7480, limitReached: true }, pace: { ...CALM.pace!, state: 'over', projectedUsd: null, overByUsd: 480 } });
    await render();
    expect(el.textContent).toContain('You reached your Claude limit on Nov 21.');
  });

  it('shows what termag saw, labelled termag only: the week, cache hit, by model, and the costliest conversations linked', async () => {
    await render();
    const card = [...el.querySelectorAll('.sr-group')].find(g => g.textContent?.startsWith('In termag'));
    expect(card?.textContent).toContain('termag only');
    expect(card?.textContent).toContain('$140');
    expect(card?.textContent).toContain('up 40% on last week ($100)');
    expect(card?.textContent).toContain('91%');
    expect(card?.textContent).toContain('Opus 5.5$30073%');
    expect(card?.textContent).toContain('kimi-k3 (Fireworks)');
    expect(card?.textContent).toContain('Other models');
    // The chat's own path (chatHref), not the legacy /chat/ redirect.
    const link = [...(card?.querySelectorAll('a') ?? [])].find(a => a.textContent === 'Settings redesign');
    expect(link?.getAttribute('href')).toMatch(/\/p\/p1\?ws=ws-2$/);
    expect(link?.getAttribute('href')).not.toContain('/chat/');
    expect(card?.textContent).toContain('+ $40 in 3 asks');
    // One termag doesn't know isn't linked, and is named by its project and kind.
    expect(card?.textContent).toContain('webapp · interactive≈ $60');
    expect(card?.querySelector('a[href$="/insights"]')?.textContent).toBe('More in the analytics source ›');
  });

  it('shows the parts the analytics source gave when another failed, and small costs in cents', async () => {
    mocks.termag.mockResolvedValue({ ...TERMAG, month: null, cacheHitRate: null,
      conversations: [{ ...TERMAG.conversations![0], usd: 0.21, delegatedUsd: 0.13, delegatedAsks: 1 }] });
    await render();
    const card = [...el.querySelectorAll('.sr-group')].find(g => g.textContent?.startsWith('In termag'));
    expect(card?.textContent).toContain('This week');
    expect(card?.textContent).not.toContain('By model');
    expect(card?.textContent).toContain('Settings redesign$0.21+ $0.13 in 1 ask');
    expect(card?.textContent).not.toContain('aren\'t available');
  });

  it('says when termag\'s own figures aren\'t available', async () => {
    mocks.termag.mockRejectedValue(new Error('down'));
    await render();
    expect(el.textContent).toContain('termag\'s own figures aren\'t available');
  });

  it('warns ahead of pace and says when it hits the limit', async () => {
    mocks.get.mockResolvedValue({ ...CALM, pace: { ...CALM.pace!, pace: 1.2, hitsLimitOn: '2026-11-27', state: 'warning' } });
    await render();
    expect(el.textContent).toContain('Ahead of pace');
    expect(el.textContent).toContain('Nov 27');
    expect(el.querySelector('.usage-hero')?.getAttribute('data-tone')).toBe('warning');
  });

  it('at the limit, says turns can be refused, with no projection', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: { ...CALM.seat!, usedUsd: 7480, limitReached: true }, pace: { ...CALM.pace!, state: 'over', projectedUsd: null, overByUsd: 480 } });
    await render();
    expect(el.textContent).toContain('can refuse turns until it resets on Dec 1');
    expect(el.textContent).toContain('Over by $480');
  });

  it('with no seat, says the whole seat isn\'t available and labels termag\'s own Claude figure termag only', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null });
    await render();
    expect(el.textContent).toContain('Your whole Claude seat isn\'t available');
    expect(el.textContent).toContain('only through a claude.ai login on one of your boxes. None of your boxes has read it yet.');
    expect(el.textContent).toContain('In termag only: $4,210 this month');
    expect(el.textContent).toContain('Claudetermag only');
    expect(el.textContent).toContain('in termag');
    expect(el.textContent).not.toContain('in all');
    expect(el.textContent).not.toContain('even pace');
    // The hero's big figure is the seat's, unknown: never termag's own figure in its place.
    expect(el.querySelector('.usage-big')?.textContent).toBe('—');
  });

  it('on the Bedrock gateway, says in one line why there is no seat figure, not that the seat is missing', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, claudeGateway: true });
    await render();
    expect(el.querySelector('[data-testid="no-seat-gateway"]')?.textContent)
      .toBe('No seat figure: Claude in termag runs through the Bedrock gateway, so there\'s no claude.ai seat to read and no limit to pace.');
    expect(el.textContent).not.toContain('seat isn\'t available');
    expect(el.textContent).not.toContain('only through a claude.ai login');
    expect(el.querySelector('.usage-used')?.textContent).toBe('Not available Claude runs through termag\'s Bedrock gateway, not a seat');
  });

  it('draws no chart and no total when there is no seat and the analytics source has nothing', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, providers: null, insights: 'unconfigured' });
    await render();
    expect(el.querySelector('.usage-chart')).toBeNull();
    expect(el.textContent).not.toContain('in all');
    expect(el.textContent).toContain('The analytics source isn\'t set up');
  });

  it('with a seat but no analytics source and no stored days, has no projection and no total', async () => {
    mocks.get.mockResolvedValue({ ...CALM, providers: null, rateFrom: null, insights: 'unconfigured' });
    await render();
    expect(el.textContent).toContain('No projection yet');
    expect(el.textContent).not.toContain('in all');
    expect(el.querySelector('.usage-chart-projection')).toBeNull();
    expect(el.textContent).not.toContain('The dashed line');
  });

  it('after the reset, says the limit reset and waits for a reading, not that there is no limit', async () => {
    mocks.get.mockResolvedValue({ ...CALM, seat: null, pace: null, seatWaiting: true, now: '2026-12-01T09:00:00.000Z', month: { start: '2026-12-01T00:00:00.000Z', resetAt: '2027-01-01T00:00:00.000Z' } });
    await render();
    expect(el.textContent).toContain('Your limit reset on Dec 1');
    expect(el.textContent).not.toContain('No limit, so no pace');
    expect(el.textContent).not.toContain('No monthly limit to pace');
    // No chart of the analytics source's series as if there were no limit, and the Claude row says the seat reads soon.
    expect(el.querySelector('.usage-chart')).toBeNull();
    expect(el.textContent).toContain('Your seat\'s spend shows after your next chat turn');
  });

  it('switches the sidebar widget off and on, in this browser', async () => {
    await render();
    const sw = el.querySelector('input[aria-label="Show usage in the sidebar"]') as HTMLInputElement;
    expect(sw.checked).toBe(true);
    await act(async () => { sw.click(); });
    expect(localStorage.getItem(USAGE_SIDEBAR_KEY)).toBe('off');
    await act(async () => { sw.click(); });
    expect(localStorage.getItem(USAGE_SIDEBAR_KEY)).toBeNull();
  });
});
