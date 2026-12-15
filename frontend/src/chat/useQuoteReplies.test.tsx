// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { readQuotes, useQuoteReplies, type QuoteReplies } from './quoteComposer';
import type { ComposerQuote } from './quoteReply';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Q: ComposerQuote = { id: 'q1', key: 'a1', text: '2. Backfill.', reply: 'skip it' };
const got: Record<string, QuoteReplies> = {};
function Probe({ name, chat }: { name: string; chat: string }) { got[name] = useQuoteReplies(chat); return null; }
const mount = (name: string, chat = 'c1') => {
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe name={name} chat={chat} />));
  return root;
};

afterEach(() => localStorage.clear());

describe('useQuoteReplies restore (#2803)', () => {
  it('puts quotes back through the draft once their composer has gone, and the one open on that chat shows them', () => {
    localStorage.setItem('termag.chat.quotes.c1', JSON.stringify([Q]));
    const a = mount('old');
    let taken: ComposerQuote[] = [];
    act(() => { taken = got.old.take(); });
    expect(localStorage.getItem('termag.chat.quotes.c1')).toBeNull();
    act(() => a.unmount());
    // The chat opened again, and a new quote taken there, before the send failed.
    const b = mount('new');
    act(() => { got.new.add({ key: 'a2', text: 'Ship it.' }); });
    act(() => got.old.restore(taken));
    expect(got.new.quotes.map(q => q.text)).toEqual(['2. Backfill.', 'Ship it.']);
    expect(readQuotes(localStorage, 'c1').map(q => q.text)).toEqual(['2. Backfill.', 'Ship it.']);
    // An edit there keeps them both.
    act(() => got.new.setReply(got.new.quotes[1].id, 'yes'));
    expect(readQuotes(localStorage, 'c1').map(q => q.reply)).toEqual(['skip it', 'yes']);
    act(() => b.unmount());
  });

  it('puts them back in place in a composer still showing their chat', () => {
    localStorage.setItem('termag.chat.quotes.c1', JSON.stringify([Q]));
    const a = mount('here');
    let taken: ComposerQuote[] = [];
    act(() => { taken = got.here.take(); });
    act(() => got.here.restore(taken));
    expect(got.here.quotes).toEqual([Q]);
    expect(readQuotes(localStorage, 'c1')).toEqual([Q]);
    act(() => a.unmount());
  });
});
