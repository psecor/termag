// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrRow } from '../../services/api';

const flagsMock = vi.hoisted(() => ({ decisions: true, chrome: true }));
vi.mock('../../flags', async () => {
  const React = await import('react');
  return {
    FLAGS: { simpleUiDecisions: 'decisions', chatChromeRefresh: 'chrome' },
    // A real hook per read, as the actual useFlag has: a conditional call then violates the hook order.
    useFlag: (key: string, fallback: unknown) => {
      React.useState(0);
      return key === 'decisions' ? flagsMock.decisions : key === 'chrome' ? flagsMock.chrome : fallback;
    },
  };
});
vi.mock('../../services/api', () => ({ prsApi: { overview: async () => ({ checks: [], changedFiles: 0 }) } }));
vi.mock('./PrConversation', () => ({ PrConversation: () => <div>Conversation body</div> }));
vi.mock('./PrTab', () => ({ GateList: () => null }));
vi.mock('./PrFilesView', () => ({ PrFilesView: () => <div>Files body</div> }));
vi.mock('./DecisionsView', () => ({ DecisionsView: () => <div>Decisions body</div> }));

import { PrTabs } from './PrTabs';

const row = { kind: 'pr', repo: 'example-org/termag', number: 2631 } as PrRow & { repo: string; number: number };
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  flagsMock.decisions = true;
  flagsMock.chrome = true;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('PrTabs decision links', () => {
  it('opens Decisions for a decision hash', async () => {
    await act(async () => root.render(<MemoryRouter initialEntries={['/pr/example-org/termag/2631#decision-D-003']}><PrTabs row={row} prs={null} onChanged={() => {}} /></MemoryRouter>));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Decisions');
    expect(host.textContent).toContain('Decisions body');
  });

  it('keeps its hook order when a decision flag turns off between renders', async () => {
    const view = () => <MemoryRouter initialEntries={['/']}><PrTabs row={row} prs={null} onChanged={() => {}} /></MemoryRouter>;
    await act(async () => root.render(view()));
    expect(host.textContent).toContain('Conversation body');
    flagsMock.decisions = false;
    // Under the short-circuit form, this re-render dropped a hook and React threw.
    await act(async () => root.render(view()));
    expect(host.textContent).toContain('Conversation body');
  });
});
