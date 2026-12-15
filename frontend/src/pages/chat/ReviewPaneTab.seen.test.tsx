// @vitest-environment jsdom
// in the simple UI a finished review counts as looked at once the person opens it in the side panel's Review
// tab, not only from the lab's review terminal. Marked seen, the sweep drops the session's ring, and its card leaves
// Needs you whether its chat is open or not (chat/rowState.ts).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentReview } from '../../chat/reviews';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({ seen: vi.fn(async () => ({})), reviews: [] as AgentReview[] }));
vi.mock('../../services/api', () => ({ reviewApi: { seen: mocks.seen, start: vi.fn(), stop: vi.fn() }, sessionsApi: { sendKeys: vi.fn(), sendText: vi.fn() } }));
vi.mock('./reviewsData', () => ({ useReviewsData: () => ({ on: true, agentReviews: mocks.reviews, prs: { data: null } }) }));
vi.mock('../../chat/useCapture', () => ({ useCapture: () => ({ content: null, styled: false, error: null, at: null, pane: null, refresh: () => {} }) }));
vi.mock('./ReviewMenu', () => ({
  ReviewMenu: () => null, useStartingReview: () => null, clearStarting: () => {}, noteStartingBefore: () => {},
}));
vi.mock('./SidebarChrome', () => ({ AppRouter: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import { ReviewPaneTab } from './ReviewPaneTab';

const project = { id: 'p1', name: 'termag-22', workstreams: [], workflows: [] } as unknown as Project;
const pane = (over: Partial<AgentReview> = {}): AgentReview => ({
  projectId: 'p1', workstream: 'main', session: 'javery-termag-22-review', number: 1463, url: 'https://github.com/example-org/termag/pull/1463',
  reviewer: 'Devin', state: 'done', seen: false, ...over,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  mocks.seen.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const show = () => act(() => root.render(<MemoryRouter><ReviewPaneTab project={project} workstream="main" /></MemoryRouter>));

describe('the Review tab marks a finished review seen', () => {
  it('once it shows a done review nobody has looked at', () => {
    mocks.reviews = [pane()];
    show();
    expect(mocks.seen).toHaveBeenCalledWith('p1', 'main', 'javery-termag-22-review');
  });

  // A second review pane (-review-2) shows in the tab's "2 reviews" pill: the card reads the most urgent pane, so a
  // finished one there left unmarked kept the session in Needs you until it was opened in the lab.
  it('for every review pane it lists, not only the first', () => {
    mocks.reviews = [pane({ state: 'reviewing' }), pane({ session: 'javery-termag-22-review-2', number: 1470 }), pane({ session: 'javery-termag-22-review-3', seen: true })];
    show();
    expect(mocks.seen.mock.calls).toEqual([['p1', 'main', 'javery-termag-22-review-2']]);
  });

  it('not while the review is reading or asking, nor once it is seen', () => {
    for (const p of [pane({ state: 'reviewing' }), pane({ state: 'waiting' }), pane({ seen: true })]) {
      mocks.reviews = [p];
      show();
    }
    expect(mocks.seen).not.toHaveBeenCalled();
  });
});
