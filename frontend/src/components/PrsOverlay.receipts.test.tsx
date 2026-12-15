// @vitest-environment jsdom
// The PR list's merged lanes with pr-receipts-enabled on: each of the viewer's
// own PRs shows its cost and the lane its total, read in one batch; other people's PRs, other lanes, and the flag off
// show (and, off, read) nothing.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrLane, PrPipelineResponse, PrReceiptSummary, PrRow } from '../services/api';

const mocks = vi.hoisted(() => ({ data: null as unknown, on: true }));
const summaries = vi.hoisted(() => vi.fn<(keys: readonly string[]) => Promise<Record<string, PrReceiptSummary>>>());

vi.mock('../pages/dashboard/useDashboardData', () => ({
  usePolled: () => ({ data: mocks.data, loading: false, error: null, refresh: () => {} }),
}));
vi.mock('../pages/dashboard/PrOverviewDialog', () => ({ PrDetail: () => null }));
vi.mock('../pages/dashboard/AttentionSection', () => ({ projectHref: () => '/' }));
vi.mock('./PrWorkstreamPicker', () => ({ PrWorkstreamPicker: () => null }));
vi.mock('../services/api', () => ({ prsApi: {}, reviewApi: {}, prReceiptsApi: { summaries } }));
vi.mock('../flags', async () => {
  const actual = await vi.importActual<typeof import('../flags')>('../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === actual.FLAGS.prReceipts ? mocks.on : fallback) as T };
});

import { PrsOverlay } from './PrsOverlay';
import { laneReceiptTotal, receiptRowKey } from '../pages/chat/PrReceipt';

function row(over: Partial<PrRow>): PrRow {
  return {
    kind: 'pr', lane: 'deployed', repo: 'example-org/termag', number: 1, title: 't', url: 'u', author: 'me',
    headRefName: 'feat', baseRefName: 'main', at: null, badges: [], failingChecks: [], pendingChecks: [], waitingOn: [],
    blockedBy: null, mergedAt: '2026-11-21T16:00:00Z', mergeCommit: null, deploy: null, workstream: null, requestedAt: null, reviewTarget: null,
    ...over,
  };
}
const lane = (id: PrLane['id'], rows: PrRow[]): PrLane => ({ id, label: id, rows });

const RES = {
  connected: true, viewer: 'me', prod: { sha: null, source: 'unknown' }, boxes: 0, fetchedAt: new Date().toISOString(), notes: [],
  lanes: [
    lane('deployed', [
      row({ number: 10, title: 'mine, with runs', repo: 'Example-Org/termag' }),
      row({ number: 11, title: 'mine, too' }),
      row({ number: 12, title: 'someone else’s', author: 'them' }),
    ]),
    lane('checks', [row({ lane: 'checks', number: 20, title: 'open one', mergedAt: null })]),
  ],
} as unknown as PrPipelineResponse;

const SUMS: Record<string, PrReceiptSummary> = {
  'example-org/termag#10': { agent: true, usd: 4.12, outcome: 'clean' },
  'example-org/termag#11': { agent: true, usd: 1.5, outcome: 'helped' },
  'example-org/termag#12': { agent: true, usd: null, outcome: 'clean' },
};

let host: HTMLDivElement;
let root: Root;
async function render(url: string) {
  await act(async () => {
    window.history.replaceState(null, '', url);
    root.render(<BrowserRouter><PrsOverlay /></BrowserRouter>);
  });
  await act(async () => { await Promise.resolve(); });
}
const costs = () => [...document.querySelectorAll('.prso-row')].map(r => r.querySelector('.pr-receipt-row-cost')?.textContent ?? null);
const total = () => document.querySelector('.pr-receipt-lane-total')?.textContent ?? null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  mocks.data = RES;
  mocks.on = true;
  summaries.mockReset();
  summaries.mockResolvedValue(SUMS);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('PR list receipts', () => {
  it('a merged lane reads its rows in one batch, shows your PRs’ costs and the lane’s total, and none on others’', async () => {
    await render('/labs?prs=deployed');
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0][0]).toEqual(['example-org/termag#10', 'example-org/termag#11', 'example-org/termag#12']);
    expect(costs()).toEqual(['$4.12', '$1.50', null]);
    expect(total()).toContain('Your 2 PRs here cost $5.62');
  });

  it('an open lane reads and shows nothing', async () => {
    await render('/labs?prs=checks');
    expect(summaries).not.toHaveBeenCalled();
    expect(costs()).toEqual([null]);
    expect(total()).toBeNull();
  });

  it('with the flag off, nothing is read or shown', async () => {
    mocks.on = false;
    await render('/labs?prs=deployed');
    expect(summaries).not.toHaveBeenCalled();
    expect(costs()).toEqual([null, null, null]);
    expect(total()).toBeNull();
  });

  it('a failed read shows no figures', async () => {
    summaries.mockRejectedValue(new Error('boom'));
    await render('/labs?prs=deployed');
    expect(costs()).toEqual([null, null, null]);
    expect(total()).toBeNull();
  });
});

describe('receipt keys and totals', () => {
  it('keys a PR row as the route does and skips a branch row', () => {
    expect(receiptRowKey({ repo: 'Example-Org/Termag', number: 7 })).toBe('example-org/termag#7');
    expect(receiptRowKey({ repo: null, number: null })).toBeNull();
  });
  it('totals only the PRs whose dollars came back, once each', () => {
    const rows = [row({ number: 10 }), row({ number: 10 }), row({ number: 12 })];
    expect(laneReceiptTotal(rows, SUMS)).toEqual({ count: 1, usd: 4.12 });
    expect(laneReceiptTotal([row({ number: 12 })], SUMS)).toBeNull();
  });
});
