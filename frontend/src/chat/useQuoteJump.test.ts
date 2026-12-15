// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { cssHighlights, drawnSource, useQuoteJump } from './useQuoteJump';
import type { QuoteJump } from './BubbleQuote';

const TRANSCRIPT = `
  <div class="sdk-text" data-quote-key="a1"><p>The schema goes first.</p></div>
  <div class="sdk-user-bubble" data-quote-key="u1">ok</div>
  <div class="sdk-text" data-quote-key="a2"><p>The <strong>schema</strong> goes first, again.</p></div>
  <div class="sdk-user-bubble" data-quote-key="u2">&gt; the schema goes first</div>
  <div class="sdk-text" data-quote-key="a3"><p>The schema goes first, later.</p></div>`;

describe('drawnSource', () => {
  it('is the newest drawn message before the quote\'s own bubble that holds it', () => {
    document.body.innerHTML = `<div id="t">${TRANSCRIPT}</div>`;
    const root = document.getElementById('t')!;
    const found = drawnSource(root, 'The schema goes first', 'u2');
    expect(found?.item.getAttribute('data-quote-key')).toBe('a2');
    expect(found?.range.toString()).toBe('The schema goes first');
    expect(drawnSource(root, 'The schema goes first', 'u1')?.item.getAttribute('data-quote-key')).toBe('a1');
    // No bubble to look before (a quote in the composer): the newest of all.
    expect(drawnSource(root, 'The schema goes first', null)?.item.getAttribute('data-quote-key')).toBe('a3');
    expect(drawnSource(root, 'not here', 'u2')).toBeNull();
  });
});

describe('cssHighlights', () => {
  it('is null where the browser has no CSS highlights', () => {
    expect(cssHighlights()).toBeNull();
  });
});

describe('useQuoteJump', () => {
  function mount() {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const seen: { jump: QuoteJump | null; note: string | null; released: number } = { jump: null, note: null, released: 0 };
    function Harness({ chatKey }: { chatKey: string }) {
      const scroller = useRef<HTMLDivElement>(null);
      const j = useQuoteJump({ chatKey, scroller, items: [], groups: [], reveal: () => {}, release: () => { seen.released++; } });
      seen.jump = j.jump; seen.note = j.note;
      return React.createElement('div', { ref: scroller, dangerouslySetInnerHTML: { __html: '<div data-quote-key="a1"><p>The schema goes first.</p></div>' } });
    }
    act(() => root.render(React.createElement(Harness, { chatKey: 'one' })));
    return { seen, rerender: (k: string) => act(() => root.render(React.createElement(Harness, { chatKey: k }))), done: () => { act(() => root.unmount()); host.remove(); } };
  }

  it('stops following new output when it jumps, so the view stays on the source', () => {
    const t = mount();
    act(() => t.seen.jump!('The schema goes first', null));
    expect(t.seen.released).toBe(1);
    expect(t.seen.note).toBeNull();
    t.done();
  });

  it('drops a reveal on its way when the chat changes, so it never jumps in the next one', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let released = 0;
    let jump: QuoteJump | null = null;
    const items = [{ kind: 'text', key: 'early', text: 'The schema goes first' }] as unknown as Parameters<typeof useQuoteJump>[0]['items'];
    const groups = [{ kind: 'reply', key: 'reply:early', userKey: null, items }] as unknown as Parameters<typeof useQuoteJump>[0]['groups'];
    function Harness({ chatKey, drawn }: { chatKey: string; drawn: boolean }) {
      const scroller = useRef<HTMLDivElement>(null);
      jump = useQuoteJump({ chatKey, scroller, items, groups, reveal: () => {}, release: () => { released++; } }).jump;
      return React.createElement('div', { ref: scroller, dangerouslySetInnerHTML: { __html: drawn ? '<div data-quote-key="x"><p>The schema goes first</p></div>' : '' } });
    }
    act(() => root.render(React.createElement(Harness, { chatKey: 'one', drawn: false })));
    // Asked in chat one; the next render is already chat two, which happens to draw the same words.
    act(() => { jump!('The schema goes first', null); root.render(React.createElement(Harness, { chatKey: 'two', drawn: true })); });
    expect(released).toBe(0);
    act(() => root.unmount());
    host.remove();
  });

  it('opens the window to a known source above it rather than jumping to a drawn look-alike', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const revealed: number[] = [];
    let jump: QuoteJump | null = null;
    const items = [
      { kind: 'text', key: 'early', text: 'The schema goes first' },
      { kind: 'text', key: 'a1', text: 'The schema goes first.' },
    ] as unknown as Parameters<typeof useQuoteJump>[0]['items'];
    const groups = [
      { kind: 'reply', key: 'reply:early', userKey: null, items: [items[0]] },
      { kind: 'reply', key: 'reply:a1', userKey: null, items: [items[1]] },
    ] as unknown as Parameters<typeof useQuoteJump>[0]['groups'];
    function Harness() {
      const scroller = useRef<HTMLDivElement>(null);
      jump = useQuoteJump({ chatKey: 'c', scroller, items, groups, reveal: i => { revealed.push(i); }, release: () => {} }).jump;
      // Only the later message is drawn: the source, "early", is above the window.
      return React.createElement('div', { ref: scroller, dangerouslySetInnerHTML: { __html: '<div data-quote-key="a1"><p>The schema goes first.</p></div>' } });
    }
    act(() => root.render(React.createElement(Harness)));
    act(() => jump!('The schema goes first', null, 'early'));
    expect(revealed).toEqual([0]);
    act(() => root.unmount());
    host.remove();
  });

  it('says when a source isn\'t loaded, and drops the note on another chat', () => {
    const t = mount();
    act(() => t.seen.jump!('not in this chat', null));
    expect(t.seen.note).toMatch(/Couldn't find that message/);
    expect(t.seen.released).toBe(0);
    t.rerender('two');
    expect(t.seen.note).toBeNull();
    t.done();
  });
});
