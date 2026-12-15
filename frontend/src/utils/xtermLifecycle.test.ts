// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { hasLayoutSize } from './xtermLifecycle';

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
  vi.useRealTimers();
  document.body.innerHTML = '';
});

// xterm 5 needed a guard here: a viewport refresh it queued before dispose
// threw once the terminal was gone. xterm 6 rewrote the Viewport (xterm.js
// #5096) and cancels its queued sync on dispose (#4984).
describe('dispose', () => {
  it('lets the timers xterm queued before dispose fire harmlessly', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const el = document.createElement('div');
    document.body.appendChild(el);
    const term = new Terminal();
    term.open(el);
    (term as unknown as { _core: { _viewport: { queueSync: () => void } } })._core._viewport.queueSync();
    term.write('line\r\n'.repeat(100));
    term.reset();
    term.dispose();
    expect(() => vi.runAllTimers()).not.toThrow();
  });
});

describe('hasLayoutSize', () => {
  const sized = (w: number, h: number) => {
    const el = document.createElement('div');
    Object.defineProperty(el, 'clientWidth', { value: w });
    Object.defineProperty(el, 'clientHeight', { value: h });
    return el;
  };
  it('is false while either side is zero', () => {
    expect(hasLayoutSize(sized(0, 0))).toBe(false);
    expect(hasLayoutSize(sized(800, 0))).toBe(false);
    expect(hasLayoutSize(sized(0, 600))).toBe(false);
  });
  it('is true once the container is laid out', () => {
    expect(hasLayoutSize(sized(800, 600))).toBe(true);
  });
});
