// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerPrs, LedgerReport } from '../../services/adminApi';
import { PAGER_MIN_ROWS } from './tablePaging';

const report: LedgerReport = {
  days: 90, settleDays: 14, minCount: 10, repos: ['example-org/termag'],
  cells: [
    { taskType: 'feature', model: 'claude-opus-5-5', effort: 'high', prs: 40, merged: 36, clean: 30, cleanRate: 30 / 36, fixRate: 0.05, blameRate: 0.3, reviewRounds: 3.5, bugbotPerPr: 2.2, costUsd: 600, costPerClean: 20, thin: false },
    { taskType: 'docs', model: 'claude-sonnet-5-5', effort: '', prs: 3, merged: 3, clean: 3, cleanRate: 1, fixRate: 0, blameRate: 0, reviewRounds: 1, bugbotPerPr: 0, costUsd: 4.5, costPerClean: 1.5, thin: true },
  ],
  human: [{ taskType: 'feature', prs: 20, merged: 18, clean: 12, cleanRate: 12 / 18, fixRate: 0.1, blameRate: 0.14, reviewRounds: 1.9, bugbotPerPr: 0.8, thin: false }],
};
const runLedger = vi.fn(async (_days: number) => report);
const PRS: LedgerPrs = {
  days: 90, settleDays: 14, people: false,
  rows: [
    { repo: 'example-org/termag', number: 2597, taskType: 'feature', state: 'MERGED', mergedAt: '2026-11-10T10:00:00Z', closedAt: '2026-11-10T10:00:00Z', settled: true, outcome: 'clean', costUsd: 11.4,
      byModel: { 'claude-opus-5-5': 10.5, 'claude-sonnet-5-5': 0.9 }, byEffort: { high: 11.4 }, byKind: { chat: 9.2, review: 2.2 }, topModel: 'claude-opus-5-5', topShare: 0.92,
      reviewRounds: 4, bugbotFindings: 3, botFindings: 1, humanChangeRequests: 0, humanCommits: 0, ciFirstPush: 'success', ciReruns: 1, verifiedFix: false, blameCandidate: false, person: 'p-7f3a0000' },
    { repo: 'example-org/termag', number: 2588, taskType: 'fix', state: 'MERGED', mergedAt: '2026-11-12T10:00:00Z', closedAt: '2026-11-12T10:00:00Z', settled: true, outcome: 'fixed', costUsd: 2.4,
      byModel: { 'accounts/fireworks/models/kimi-k3': 2.4 }, byEffort: { high: 2.4 }, byKind: { ask: 2.4 }, topModel: 'accounts/fireworks/models/kimi-k3', topShare: 1,
      reviewRounds: 3, bugbotFindings: 2, botFindings: 0, humanChangeRequests: 0, humanCommits: 0, ciFirstPush: 'failure', ciReruns: 2, verifiedFix: true, blameCandidate: false, person: 'p-21c90000' },
  ],
};
const runLedgerPrs = vi.fn(async (_days: number) => PRS);
vi.mock('../../services/adminApi', () => ({ adminApi: {
  runLedger: (d: number) => runLedger(d), runLedgerPrs: (d: number) => runLedgerPrs(d),
  runLedgerPrsExportHref: (d: number, people = false) => `/termag/api/admin/run-ledger/prs?days=${d}&format=ndjson${people ? '&people=1' : ''}`,
} }));

import { AdminRunLedger } from './AdminRunLedger';

let root: Root;
let el: HTMLDivElement;
afterEach(() => { act(() => root.unmount()); el.remove(); runLedger.mockClear(); runLedgerPrs.mockClear(); });

async function mount() {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(<AdminRunLedger />); });
}

const rowOf = (text: string) => [...el.querySelectorAll('tr')].find(tr => tr.textContent?.includes(text));

describe('AdminRunLedger', () => {
  it('shows cost per clean change with each agent rate beside the human base rate', async () => {
    await mount();
    expect(runLedger).toHaveBeenCalledWith(90);
    const row = rowOf('claude-opus-5-5')!;
    expect(row.textContent).toContain('$20.00');
    expect(row.textContent).toContain('83% / 67%');
    expect(row.textContent).toContain('3.5 / 1.9');
    expect(row.querySelector('.admin-ledger-thin')).toBeNull();
  });

  it('greys a cell under the minimum count, and has no human rate for a task type without one', async () => {
    await mount();
    const row = rowOf('claude-sonnet-5-5')!;
    expect(row.querySelectorAll('.admin-ledger-thin').length).toBeGreaterThan(5);
    expect(row.textContent).toContain('100% / —');
    expect(row.textContent).toContain('default');
  });

  it('reads another window when one is picked', async () => {
    await mount();
    const b = [...el.querySelectorAll('button')].find(x => x.textContent === '30 days')!;
    await act(async () => { b.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(runLedger).toHaveBeenLastCalledWith(30);
  });
});

describe('AdminRunLedger: Over time and PRs', () => {
  const pick = async (label: string) => {
    const b = [...el.querySelectorAll('button')].find(x => x.textContent === label)!;
    await act(async () => { b.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
  };

  it('reads the PRs only when a PRs view opens', async () => {
    await mount();
    expect(runLedgerPrs).not.toHaveBeenCalled();
    await pick('PRs');
    expect(runLedgerPrs).toHaveBeenCalledWith(90);
  });

  it('lists one row per agent PR with its kinds, top model, outcome and pseudonym, and links the exports', async () => {
    await mount();
    await pick('PRs');
    const row = rowOf('#2597')!;
    expect(row.textContent).toContain('chat + review');
    expect(row.textContent).toContain('$11.40');
    expect(row.textContent).toContain('claude-opus-5-5 · 92%');
    expect(row.textContent).toContain('p-7f3a0000');
    expect(rowOf('#2588')!.textContent).toContain('fixed or reverted');
    const links = [...el.querySelectorAll('a[download]')].map(a => a.getAttribute('href'));
    expect(links).toEqual(['/termag/api/admin/run-ledger/prs?days=90&format=ndjson', '/termag/api/admin/run-ledger/prs?days=90&format=ndjson&people=1']);
  });

  it('shows each settled week\'s cost per clean change, in all and per model family', async () => {
    await mount();
    await pick('Over time');
    const week = rowOf('Nov 9')!;
    // Both PRs closed the week of Monday Nov 9: $13.80 over the one clean one.
    expect(week.textContent).toContain('$13.80');
    const heads = [...el.querySelectorAll('th')].map(th => th.textContent);
    expect(heads).toEqual(expect.arrayContaining(['Opus', 'Fireworks']));
    expect(heads).not.toContain('Haiku');
  });

  it('shows every week on Over time after the PRs view was filtered: it has no filter box (Devin on #2678)', async () => {
    // Enough rows for the filter box to show; every one closed the week of Nov 9.
    const many = Array.from({ length: PAGER_MIN_ROWS + 1 }, (_, i) => ({ ...PRS.rows[0]!, number: 3000 + i }));
    runLedgerPrs.mockResolvedValueOnce({ ...PRS, rows: many });
    await mount();
    await pick('PRs');
    const box = el.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'zzzz');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rowOf('#3000')).toBeUndefined();
    await pick('Over time');
    expect(rowOf('Nov 9')).toBeDefined();
  });
});
