// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserMessageText } from './UserMessageText';
import { QuoteJumpContext } from './BubbleQuote';
import { fileChatMessage, splitViewingLine } from './fileChat';

describe('splitViewingLine', () => {
  it('splits off the line a space file\'s composer adds', () => {
    expect(splitViewingLine('mark 755 ready\n\n(viewing improve-termag:pr-outbox.md)')).toEqual({ body: 'mark 755 ready', viewing: '(viewing improve-termag:pr-outbox.md)' });
    expect(splitViewingLine('(viewing improve-termag:demos/a b.mp4)')).toEqual({ body: '', viewing: '(viewing improve-termag:demos/a b.mp4)' });
  });

  it('leaves every other message whole', () => {
    for (const t of ['mark 755 ready', 'see (viewing x:y) above', 'two\n(viewing x:y)', '(viewing nothing)']) expect(splitViewingLine(t)).toEqual({ body: t, viewing: null });
  });

  it('is what fileChatMessage writes, once only and with or without text', () => {
    const m = fileChatMessage('merge it', 'sp', 'a/b.md');
    expect(fileChatMessage(m, 'sp', 'a/b.md')).toBe(m);
    expect(fileChatMessage('', 'sp', 'a/b.md')).toBe('(viewing sp:a/b.md)');
    expect(splitViewingLine(m)).toEqual({ body: 'merge it', viewing: '(viewing sp:a/b.md)' });
  });
});

// jsdom has no layout: a quote's text is "cut off" when it's longer than 20 characters, in a line 100 wide, and a
// ResizeObserver that a test can fire stands in for the line's width changing.
let lineWidth = 100;
const observers: (() => void)[] = [];
const FIT = 20;

describe('UserMessageText', () => {
  beforeEach(() => {
    lineWidth = 100;
    observers.length = 0;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('sdk-quote-text') ? this.textContent!.length * (100 / FIT) : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('sdk-quote-text') ? lineWidth : 0; } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
  });
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('draws the viewing line apart and quieter, the typed text as it was', () => {
    act(() => root.render(<div className="sdk-user-bubble"><UserMessageText text={'mark 755 ready\n\n(viewing improve-termag:pr-outbox.md)'} /></div>));
    expect(host.querySelector('.sdk-user-context')?.textContent).toBe('(viewing improve-termag:pr-outbox.md)');
    expect(host.textContent).toBe('mark 755 ready\n(viewing improve-termag:pr-outbox.md)');
    act(() => root.render(<div className="sdk-user-bubble"><UserMessageText text="just text" /></div>));
    expect(host.querySelector('.sdk-user-context')).toBeNull();
    expect(host.textContent).toBe('just text');
  });

  it('draws quotes as text while the conversation offers no quote-replies', () => {
    act(() => root.render(<div className="sdk-user-bubble"><UserMessageText text={'> a quote\n\nmy reply'} /></div>));
    expect(host.querySelector('.sdk-quote')).toBeNull();
    expect(host.textContent).toBe('> a quote\n\nmy reply');
  });

  it('draws each quote on one line with its reply under it, opens it on a click, and jumps from it', () => {
    const jumps: [string, string | null][] = [];
    const text = '> 2. Backfill. A one-off script\n> reads each box.\n\nSkip the retry.\n\n> ```ts\n> const a = 1;\n> ```\n\nUse let.\n\nThanks';
    act(() => root.render(
      <QuoteJumpContext.Provider value={(q, from) => { jumps.push([q, from]); }}>
        <div className="sdk-user-bubble"><UserMessageText text={text} from="u9" /></div>
      </QuoteJumpContext.Provider>,
    ));
    const quotes = host.querySelectorAll<HTMLButtonElement>('.sdk-quote-text');
    expect(quotes).toHaveLength(2);
    expect(quotes[0].textContent).toBe('2. Backfill. A one-off script');
    expect(quotes[0].getAttribute('aria-expanded')).toBe('false');
    expect(quotes[1].textContent).toBe('const a = 1;');
    expect(quotes[1].querySelector('code')).toBeNull();
    expect(quotes[1].closest('.sdk-quote')?.hasAttribute('data-code')).toBe(true);
    expect([...host.querySelectorAll('.sdk-quote-reply')].map(r => r.textContent)).toEqual(['Skip the retry.', 'Use let.\n\nThanks']);
    expect(quotes[0].closest('.sdk-quote')!.hasAttribute('data-open')).toBe(false);
    expect(quotes[0].tagName).toBe('BUTTON');

    act(() => { quotes[0].click(); });
    expect(quotes[0].getAttribute('aria-expanded')).toBe('true');
    expect(quotes[0].textContent).toBe('2. Backfill. A one-off script\nreads each box.');
    const jump = quotes[0].closest('.sdk-quote')!.querySelector<HTMLButtonElement>('.sdk-quote-jump');
    expect(jump?.getAttribute('aria-label')).toBe('Show it in the conversation');
    act(() => { jump!.click(); });
    expect(jumps[0]).toEqual(['2. Backfill. A one-off script\nreads each box.', 'u9']);

    act(() => { quotes[0].click(); });
    expect(quotes[0].textContent).toBe('2. Backfill. A one-off script');
  });

  it('draws a quote\'s inline code as code, without its backticks', () => {
    act(() => root.render(
      <QuoteJumpContext.Provider value={() => {}}>
        <UserMessageText text={'> Read `titles.json` first\n\nok'} />
      </QuoteJumpContext.Provider>,
    ));
    expect(host.querySelector('.sdk-quote-text')?.textContent).toBe('Read titles.json first');
    expect(host.querySelector('.sdk-quote-text code')?.textContent).toBe('titles.json');
  });

  it('opens only a quote that is cut off; one that fits has no toggle, and offers the jump instead', () => {
    const jumps: string[] = [];
    act(() => root.render(
      <QuoteJumpContext.Provider value={q => { jumps.push(q); }}>
        <div className="sdk-user-bubble"><UserMessageText text={'> short one\n\nok\n\n> a quote that is much too long for its line\n\nso'} from="u1" /></div>
      </QuoteJumpContext.Provider>,
    ));
    const [fits, cut] = [...host.querySelectorAll<HTMLElement>('.sdk-quote-text')];
    expect(fits.tagName).toBe('SPAN');
    expect(fits.closest('.sdk-quote')?.hasAttribute('data-expandable')).toBe(false);
    expect(cut.tagName).toBe('BUTTON');
    expect(cut.getAttribute('aria-expanded')).toBe('false');
    act(() => { fits.click(); });
    expect(fits.closest('.sdk-quote')?.hasAttribute('data-open')).toBe(false);
    // The fitting quote has the jump (shown on hover); the cut-off one only once it's open.
    const jump = fits.closest('.sdk-quote')!.querySelector<HTMLButtonElement>('.sdk-quote-jump');
    expect(jump).not.toBeNull();
    expect(cut.closest('.sdk-quote')!.hasAttribute('data-expandable')).toBe(true);
    act(() => { jump!.click(); });
    expect(jumps).toEqual(['short one']);
    act(() => { cut.click(); });
    expect(cut.closest('.sdk-quote')!.hasAttribute('data-open')).toBe(true);
  });

  it('opens a quote of several lines even when its first line fits', () => {
    act(() => root.render(
      <QuoteJumpContext.Provider value={() => {}}>
        <UserMessageText text={'> short\n> second line\n\nok'} />
      </QuoteJumpContext.Provider>,
    ));
    const q = host.querySelector<HTMLElement>('.sdk-quote-text')!;
    expect(q.tagName).toBe('BUTTON');
    act(() => { q.click(); });
    expect(q.textContent).toBe('short\nsecond line');
  });

  it('measures again when the line changes width', () => {
    act(() => root.render(
      <QuoteJumpContext.Provider value={() => {}}>
        <UserMessageText text={'> a quote of twenty-five c\n\nok'} />
      </QuoteJumpContext.Provider>,
    ));
    expect(host.querySelector('.sdk-quote-text')!.tagName).toBe('BUTTON');
    lineWidth = 200; // the line grows to hold it
    act(() => { observers.forEach(cb => cb()); });
    expect(host.querySelector('.sdk-quote-text')!.tagName).toBe('SPAN');
    lineWidth = 100; // and shrinks again
    act(() => { observers.forEach(cb => cb()); });
    expect(host.querySelector('.sdk-quote-text')!.tagName).toBe('BUTTON');
  });
});
