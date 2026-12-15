// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { openTerminal } from './terminalEngine';
import { resetTouchScrollForTests, watchTouchScroll } from '../touchScrollEvents';

const recorded: string[] = [];
vi.mock('../observability', () => ({ recordProductEvent: (name: string) => { recorded.push(name); } }));

// jsdom has no matchMedia; xterm's DPR monitor asks for one on open().
beforeEach(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const events = { onCellSizeChange: () => {} };

function open(): { term: Terminal; container: HTMLElement } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return { term: openTerminal(container, { scrollback: 100 }, events).term, container };
}

const written = (term: Terminal, data: string) => new Promise<void>(resolve => term.write(data, resolve));

describe('openTerminal', () => {
  it('opens in the container', () => {
    const { term, container } = open();
    expect(container.querySelector('.xterm')).not.toBeNull();
    term.dispose();
  });

  it('keeps the DOM renderer when the browser has no WebGL2', () => {
    const { term, container } = open();
    expect(container.querySelector('.xterm-rows')).not.toBeNull();
    term.dispose();
  });

  it('gives an emoji two cells, as tmux counts it', async () => {
    const { term } = open();
    await written(term, '\u{1F600}');
    expect(term.buffer.active.cursorX).toBe(2);
    term.dispose();
  });

  // The cell tmux 3.4 puts the next character in, measured with tmux's #{cursor_x}.
  it.each([
    ['thumbs up with a skin tone', '\u{1F44D}\u{1F3FD}', 2],
    ['a ZWJ family', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', 2],
    ['a ZWJ family of four, past what a tmux cell holds', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}', 4],
    ['the rainbow flag', '\u{1F3F3}\ufe0f\u200d\u{1F308}', 2],
    ['a heart with VS16', '\u2764\ufe0f', 2],
    ['a keycap', '1\ufe0f\u20e3', 2],
    ['a flag', '\u{1F1FA}\u{1F1F8}', 2],
    ['Devanagari with a vowel sign', '\u0915\u093f', 2],
  ])('puts the next character where tmux does after %s', async (_, text, cell) => {
    const { term } = open();
    await written(term, `${text}x`);
    expect(term.buffer.active.getLine(0)!.getCell(cell)!.getChars()).toBe('x');
    term.dispose();
  });

  // What a Mac measures for 13px Maple Mono. 32 W's take 250px in a span 18px
  // high, its line height with the font's line gap, while canvas TextMetrics
  // give a W 7.8px and ascent plus descent 17px.
  it('fits an 800 x 400 pane by the span\'s cell, as xterm 5 did, where canvas and DOM measure a cell differently', () => {
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { font: '', measureText: () => ({ width: 7.8, fontBoundingBoxAscent: 13, fontBoundingBoxDescent: 4 }) }; }
    });
    const span = (el: HTMLElement, value: number) => (el.classList.contains('xterm-char-measure-element') ? value : 0);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return span(this, 250); });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return span(this, 18); });
    const container = document.createElement('div');
    Object.assign(container.style, { width: '800px', height: '400px' });
    document.body.appendChild(container);
    const { term, fit } = openTerminal(container, { scrollback: 100 }, events);
    term.element!.style.padding = '0px';
    fit();
    const size = `${term.cols}x${term.rows}`;
    term.dispose();
    vi.unstubAllGlobals();
    expect(size).toBe('100x22');
  });

  // Terminal.tsx sets fontFamily to monospace and back once a web font loads, so
  // xterm measures again. xterm 6 picks its measure strategy when it opens, so
  // that measure is the span's too, with OffscreenCanvas back by then.
  it('keeps the span\'s cell after the font-load remeasure', () => {
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { font: '', measureText: () => ({ width: 7.8, fontBoundingBoxAscent: 13, fontBoundingBoxDescent: 4 }) }; }
    });
    const span = (el: HTMLElement, value: number) => (el.classList.contains('xterm-char-measure-element') ? value : 0);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return span(this, 250); });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return span(this, 18); });
    const container = document.createElement('div');
    Object.assign(container.style, { width: '800px', height: '400px' });
    document.body.appendChild(container);
    const { term, fit } = openTerminal(container, { scrollback: 100, fontFamily: 'Maple Mono' }, events);
    term.element!.style.padding = '0px';
    term.options.fontFamily = 'monospace';
    term.options.fontFamily = 'Maple Mono';
    fit();
    const size = `${term.cols}x${term.rows}`;
    term.dispose();
    vi.unstubAllGlobals();
    expect(size).toBe('100x22');
  });

  it('sends Alt+Left as xterm 5 did, as typed input: through onData, clearing the selection and scrolling to the bottom', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const { term, encodeKey } = openTerminal(container, { scrollback: 100 }, events);
    await written(term, 'line\r\n'.repeat(20));
    term.scrollLines(-3);
    term.select(0, 2, 4);
    const data: string[] = [];
    term.onData(d => data.push(d));
    expect(encodeKey(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }))).toBe(true);
    expect(data).toEqual(['\x1b[1;5D']);
    expect(term.hasSelection()).toBe(false);
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    term.dispose();
  });
});

describe('ui.touch.scrolled on xterm 6', () => {
  // touchScrollEvents.ts takes the position of every .xterm-viewport in the pane as a
  // finger lands, so the first scroll of a pane already scrolled up compares against
  // where it was, as on xterm 5, whose .xterm-viewport is the element that scrolls.
  it('counts the first downward swipe of an already-scrolled pane, as on xterm 5', () => {
    recorded.length = 0;
    resetTouchScrollForTests();
    const stop = watchTouchScroll(document, () => '/abc', () => 1_000_000);
    try {
      const { term, container } = open();
      const scroller = [...container.querySelectorAll<HTMLElement>('*')].find(el => el.style.overflow.includes('scroll'))!;
      scroller.scrollTop = 500;
      // Not bubbling: the document's capture listener sees it, xterm's touch shim on the pane does not.
      const touch = (type: string, y: number) => {
        const e = new Event(type, { bubbles: false });
        Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 100, clientY: y }] });
        container.querySelector('.xterm-screen')!.dispatchEvent(e);
      };
      touch('touchstart', 300);
      touch('touchmove', 400);
      scroller.scrollTop -= 10;
      scroller.dispatchEvent(new Event('scroll'));
      expect(recorded).toEqual(['ui.touch.scrolled']);
      term.dispose();
    } finally {
      stop();
    }
  });
});
