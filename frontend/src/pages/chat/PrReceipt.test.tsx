// @vitest-environment jsdom
// A PR's receipt chip, behind pr-receipts-enabled: its author sees what the PR
// cost; off, for anyone else, or with no ledgered run behind it, nothing shows and (off) nothing is read.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrReceipt } from '../../services/api';

const flag = vi.hoisted(() => ({ on: false }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === actual.FLAGS.prReceipts ? flag.on : fallback) as T };
});
const get = vi.hoisted(() => vi.fn<(repo: string, number: number) => Promise<PrReceipt>>());
vi.mock('../../services/api', () => ({ prReceiptsApi: { get } }));

import { PrReceiptChip, ReceiptBody, signalWords, topModelWords } from './PrReceipt';

const RECEIPT: PrReceipt = {
  repo: 'example-org/termag', number: 2597, state: 'MERGED', mergedAt: '2026-11-10T10:00:00Z', closedAt: '2026-11-10T10:00:00Z',
  settled: true, outcome: 'clean', agent: true,
  cost: {
    usd: 4.12,
    byModel: [{ model: 'claude-opus-5-5', usd: 2.88, share: 0.699 }, { model: 'claude-sonnet-5-5', usd: 1.24, share: 0.301 }],
    byKind: { chat: 3.1, review: 1.02 },
    chats: [
      { workstreamId: 'w1', projectId: 'p1', name: 'Receipts', kind: 'chat', usd: 3.1 },
      { workstreamId: null, projectId: null, name: null, kind: 'others', usd: 1.02 },
    ],
  },
  signals: { reviewRounds: 2, bugbotFindings: 1, botFindings: 0, humanChangeRequests: 0, humanCommits: 0, ciFirstPush: 'pass', ciReruns: 0 },
  links: { verifiedFix: false, blameCandidate: false },
  leavesOut: ['tmux-panes', 'other-boxes'],
};

let root: Root;
let el: HTMLDivElement;
const mount = async (repo = 'example-org/termag', number = 2597) => {
  await act(async () => { root.render(<PrReceiptChip repo={repo} number={number} />); });
  await act(async () => { await Promise.resolve(); });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  get.mockReset();
  flag.on = false;
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('PrReceiptChip', () => {
  it('off, shows nothing and reads nothing', async () => {
    await mount();
    expect(el.textContent).toBe('');
    expect(get).not.toHaveBeenCalled();
  });

  it('on, shows its author what the PR cost and its top model', async () => {
    flag.on = true;
    get.mockResolvedValue(RECEIPT);
    await mount();
    expect(get).toHaveBeenCalledWith('example-org/termag', 2597);
    expect(el.textContent).toBe('This PR: $4.12 · 70% Opus');
    // Author-only, so session replay never records it.
    expect(el.querySelector('.pr-receipt-chip')!.classList.contains('replay-block')).toBe(true);
  });

  it('shows nothing to anyone else (cost null), for a PR no ledgered run made, or when the read fails', async () => {
    flag.on = true;
    get.mockResolvedValueOnce({ ...RECEIPT, cost: null });
    await mount();
    expect(el.textContent).toBe('');
    get.mockResolvedValueOnce({ ...RECEIPT, agent: false, cost: null });
    await mount('example-org/termag', 1);
    expect(el.textContent).toBe('');
    get.mockRejectedValueOnce(new Error('404'));
    await mount('example-org/termag', 2);
    expect(el.textContent).toBe('');
  });

  it('reads again on a new refresh, and keeps the last receipt while it does or when that read fails', async () => {
    flag.on = true;
    const render = async (refresh: unknown) => {
      await act(async () => { root.render(<PrReceiptChip repo="example-org/termag" number={2597} refresh={refresh} />); });
      await act(async () => { await Promise.resolve(); });
    };
    const before = get.mock.calls.length;
    get.mockResolvedValueOnce({ ...RECEIPT, cost: null });
    await render(1);
    expect(el.textContent).toBe('');
    get.mockResolvedValueOnce(RECEIPT);
    await render(2);
    expect(el.textContent).toBe('This PR: $4.12 · 70% Opus');
    get.mockRejectedValueOnce(new Error('503'));
    await render(3);
    expect(el.textContent).toBe('This PR: $4.12 · 70% Opus');
    await render(3);
    expect(get.mock.calls.length - before).toBe(3);
  });
});

describe('ReceiptBody', () => {
  it('lists the models, what made it (others\' runs nameless) and how it went, with the caveat', async () => {
    await act(async () => { root.render(<ReceiptBody r={{ ...RECEIPT, cost: RECEIPT.cost! }} />); });
    const text = el.textContent!;
    expect(text).toContain('Opus 5.5$2.8870%');
    expect(text).not.toContain('claude-opus-5-5');
    expect(text).toContain('Receipts$3.10');
    expect(text).toContain('Other people’s runs$1.02');
    expect(text).toContain('Merged clean · 2 review rounds · 1 Bugbot finding · CI passed on the first push');
    expect(text).toContain('leaves out work in terminal panes and runs on other people’s boxes');
  });

  it('says an old merge whose signals termag never read is unread, not clean', async () => {
    await act(async () => { root.render(<ReceiptBody r={{ ...RECEIPT, outcome: 'unread', signals: null, cost: RECEIPT.cost! }} />); });
    expect(el.textContent).toContain('Merged; termag never read how its review went');
    expect(el.textContent).not.toContain('Merged clean');
  });
});

describe('words', () => {
  it('names the top model by family, and only the signals that happened', () => {
    expect(topModelWords([{ model: 'accounts/fireworks/models/glm-5p3', usd: 1, share: 1 }])).toBe('100% Fireworks');
    expect(topModelWords([{ model: 'mystery-1', usd: 1, share: 0.5 }])).toBe('50% mystery-1');
    expect(topModelWords([])).toBeNull();
    expect(signalWords({ signals: null, links: { verifiedFix: false, blameCandidate: false } })).toEqual([]);
    expect(signalWords({ signals: null, links: { verifiedFix: true, blameCandidate: false } })).toEqual(['a later PR fixed or reverted it']);
    expect(signalWords({ signals: { ...RECEIPT.signals!, reviewRounds: 0, bugbotFindings: 0, ciFirstPush: 'fail', ciReruns: 2, humanCommits: 1 }, links: { verifiedFix: true, blameCandidate: false } }))
      .toEqual(['CI failed on the first push', '2 CI reruns', '1 commit by a person', 'a later PR fixed or reverted it']);
  });
});
