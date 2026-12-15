// @vitest-environment jsdom
// A new chat from a summary: the new chat's opening card, as its owner and as a member see it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SummarySeedCard, SummarySourceContext, withWhom } from './InviteFromSummary';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const senders = (viewerId: string) => ({ viewerId, ownerId: 'u1', names: new Map([['u1', 'Jo Avery'], ['u2', 'Sammy Lee']]) });
const source = { seedKey: 'k', source: { name: 'Checkout moonshot', onOpen: vi.fn() } };

describe('SummarySeedCard', () => {
  it("shows the owner their own card, with the link back to the chat it started from", async () => {
    await act(async () => {
      root.render(<SummarySourceContext.Provider value={source}><SummarySeedCard summary={'## Goal\nFix the 401'} head={null} senders={senders('u1')} /></SummarySourceContext.Provider>);
    });
    expect(host.textContent).toContain('You started this chat from a summary');
    expect(host.textContent).toContain('Fix the 401');
    expect(host.textContent).toContain('Started from “Checkout moonshot”');
    expect(host.textContent).toContain('only you see this');
  });

  it("shows a member who started it and the summary, never the chat it came from", async () => {
    await act(async () => {
      root.render(<SummarySourceContext.Provider value={{ seedKey: 'k', source: null }}><SummarySeedCard summary={'## Goal\nFix the 401'} told="Jo" head={null} senders={senders('u2')} /></SummarySourceContext.Provider>);
    });
    expect(host.textContent).toContain('Jo Avery started this chat from a summary');
    // The name the left-out instruction line gave the agent is on the card (the Security Agent, #2799).
    expect(host.textContent).toContain('The agent was told Jo read and edited this summary');
    expect(host.textContent).not.toContain('Started from');
    // Even were the link handed to it, a member's view of the owner's seed never draws it.
    await act(async () => {
      root.render(<SummarySourceContext.Provider value={source}><SummarySeedCard summary="x" head={null} senders={senders('u2')} /></SummarySourceContext.Provider>);
    });
    expect(host.textContent).not.toContain('Started from');
  });

  it('says "You" to the owner before the link back is known, and draws no link then', async () => {
    await act(async () => {
      root.render(<SummarySourceContext.Provider value={{ seedKey: 'k', source: null }}><SummarySeedCard summary="x" head={null} senders={senders('u1')} /></SummarySourceContext.Provider>);
    });
    expect(host.textContent).toContain('You started this chat from a summary');
    expect(host.textContent).not.toContain('Started from');
  });

  it('a summary that fits shows whole: no fade and no Show all', async () => {
    await act(async () => {
      root.render(<SummarySeedCard summary="short" head={null} senders={senders('u1')} />);
    });
    expect(host.querySelector('.ifs-start-body')?.hasAttribute('data-fits')).toBe(true);
    expect(host.textContent).not.toContain('Show all');
  });

  it('names whoever sent a seed by its sender line', async () => {
    await act(async () => {
      root.render(<SummarySeedCard summary="x" head={{ userId: 'u2', name: 'Sammy Lee', mine: false }} senders={senders('u1')} />);
    });
    expect(host.textContent).toContain('Sammy Lee started this chat from a summary');
  });
});

describe('withWhom', () => {
  it('names one, two, or the first and how many more', () => {
    expect(withWhom(['Sammy Lee'])).toBe('Sammy Lee');
    expect(withWhom(['Sammy Lee', 'Priya Raman'])).toBe('Sammy Lee and Priya Raman');
    expect(withWhom(['A', 'B', 'C'])).toBe('A and 2 others');
  });
});
