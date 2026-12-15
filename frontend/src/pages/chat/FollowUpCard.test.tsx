// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueueItem } from '../../chat/reviews';

const OLD = '509593b'.padEnd(40, 'a');
const NEW = '54c4d1d'.padEnd(40, 'b');
const send = vi.fn(async (..._a: unknown[]) => true);
const reviewCheckout = vi.fn(async (..._a: unknown[]) => ({ head: NEW, at: NEW, moved: true }));
const overview = vi.fn(async () => ({
  repo: 'example-org/webapp', number: 80246, title: 'Prune stale pull orphans', state: 'OPEN', viewer: 'peter', author: 'author-x', baseRefName: 'main',
  checks: [{ name: 'backend', state: 'passed' }, { name: 'Cursor Bugbot', state: 'passed' }, { name: 'Cursor Security Agent', state: 'passed' }],
  reviewDecision: null, reviews: [], mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', requestedReviewers: [], autoMerge: false, headSha: NEW,
}));
vi.mock('../../services/api', async orig => ({
  ...(await orig<object>()),
  chatApi: { send: (...a: unknown[]) => send(...a) },
  prsApi: {
    overview: () => overview(), threads: async () => [], files: async () => ({ files: [], truncated: false }),
    reviewCheckout: (...a: unknown[]) => reviewCheckout(...a),
  },
}));
const { FollowUpCard } = await import('./FollowUpCard');

// A real PR: round 1 posted at 509593b, the author pushed 54c4d1d and asked again.
const review = {
  key: 'example-org/webapp#80246', repo: 'example-org/webapp', number: 80246, title: 'Prune stale pull orphans', author: 'author-x', url: '',
  section: 'pushed', why: [], at: null, row: null, agent: null, deferredUntil: null,
  session: { projectId: 'p1', projectName: 'webapp', workstream: 'webapp-80246' },
  round: {
    repo: 'example-org/webapp', number: 80246, round: 1, headSha: OLD, event: 'REQUEST_CHANGES', comments: 2, postedAt: '',
    now: { state: 'open', headSha: NEW, askedAgain: true, title: 'Prune stale pull orphans', author: 'author-x', url: '' },
  },
} as QueueItem;
const fenceAt = (head: string) => ({ kind: 'followup' as const, round: 2, head: head.slice(0, 7), addressed: [{ title: 'Prune the orphans', how: 'Done.', fixed: true }], fresh: [] });

let root: Root | null = null;
let host: HTMLDivElement;
async function draw(head: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<FollowUpCard fence={fenceAt(head)} projectId="p1" workstream="webapp-80246" repo="example-org/webapp" number={80246} viewer="peter" review={review} />);
  });
}
const button = (label: RegExp) => [...host.querySelectorAll('button')].find(b => label.test(b.textContent ?? ''));
afterEach(() => { act(() => root?.unmount()); root = null; host.remove(); });

describe("a round card in a re-review", () => {
  it("whose check read round 1's head holds Approve and asks again at the PR's head, moving the checkout first", async () => {
    await draw(OLD);
    expect(host.textContent).toContain('Moved to 54c4d1d after this check');
    expect((button(/^Approve/) as HTMLButtonElement).disabled).toBe(true);
    const again = button(/Check the fixes at 54c4d1d/)!;
    expect(again).toBeTruthy();
    await act(async () => { again.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(reviewCheckout).toHaveBeenCalledWith('example-org/webapp', 80246, 'p1', 'webapp-80246');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toContain("termag moved this session's checkout to 54c4d1d");
    expect(host.textContent).toContain('Asked to check the fixes again at 54c4d1d');
    expect(button(/Check the fixes at/)).toBeUndefined();
  });

  it("that read the PR's head (the round that answer brings) offers Approve, and nothing to ask again", async () => {
    await draw(NEW);
    expect(host.textContent).toContain('54c4d1d, the one checked');
    expect(button(/Check the fixes at/)).toBeUndefined();
    expect((button(/^Approve/) as HTMLButtonElement).disabled).toBe(false);
  });
});
