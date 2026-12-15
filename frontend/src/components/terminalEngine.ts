import { Terminal, type ITerminalAddon, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { tmuxWidths } from '../utils/tmuxWidths';
import { xterm5KeySequence } from '../utils/terminalKeys';

export interface OpenedTerminal {
  term: Terminal;
  fit: () => void;
  /** Sends a key the terminal encodes as xterm 5 did, as typed input, and whether it did; the caller then cancels the event. */
  encodeKey: (ev: KeyboardEvent) => boolean;
}

export interface PaneEvents {
  /** The cells changed size with no change to the container, so the pane fits again and tells tmux. */
  onCellSizeChange: () => void;
}

export function openTerminal(container: HTMLElement, options: ITerminalOptions, { onCellSizeChange }: PaneEvents): OpenedTerminal {
  // term.unicode is a proposed API in xterm 6.
  const term = new Terminal({ ...options, allowProposedApi: true, overviewRuler: { width: xterm5ScrollbarWidth(container) } });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new WebLinksAddon());
  term.unicode.register(tmuxWidths());
  term.unicode.activeVersion = 'tmux';
  openMeasuringAsXterm5(term, container);
  const viewport = xterm5Viewport(term);
  scrollOnTouch(term, viewport);
  wheelAsXterm5(term, viewport);
  loadWebgl(term, onCellSizeChange);
  return { term, fit: () => fitAddon.fit(), encodeKey: ev => encodeAsXterm5(term, ev) };
}

// xterm 6 encodes Alt+arrow and Ctrl+Backspace differently from xterm 5
// (xterm5KeySequence). Its keydown handler sends a key with
// coreService.triggerDataEvent(key, true), and term.input(data, true) is that
// call: onData fires, the selection clears, the viewport scrolls to the bottom,
// and the next write is parsed at once (CoreTerminal.input, CoreService.ts).
function encodeAsXterm5(term: Terminal, ev: KeyboardEvent): boolean {
  const bytes = xterm5KeySequence(ev, navigator.platform);
  if (bytes === null) return false;
  term.input(bytes, true);
  return true;
}

// xterm 6 measures a cell with canvas TextMetrics where it can (CharSizeService.ts),
// from one W's advance and the font's ascent plus descent. xterm 5 measured 32
// W's in a DOM span, whose height is the font's line height, line gap included.
// Linux's hinted fonts measure 8 x 17px either way, and macOS's do not. On a
// Retina display, 13px Maple Mono is 7.81 x 18 in Chrome's span and 7.80 x 17 on
// its canvas, so an xterm 6 pane had another row, tmux was told a different
// size, and a wheel or a swipe scrolled by rows of another height. Without
// OffscreenCanvas, CharSizeService measures with xterm 5's span, and nothing
// else in xterm 6 uses OffscreenCanvas.
function openMeasuringAsXterm5(term: Terminal, container: HTMLElement): void {
  const global = globalThis as { OffscreenCanvas?: unknown };
  const offscreen = global.OffscreenCanvas;
  if (offscreen) global.OffscreenCanvas = undefined;
  try {
    term.open(container);
  } finally {
    if (offscreen) global.OffscreenCanvas = offscreen;
  }
}

// xterm 5 measured its viewport's scrollbar when it opened (Viewport.ts), took
// 15px when that was 0 (an overlay scrollbar), and fit left it out of the
// columns. App.css draws 6px scrollbars, so that was 6px in Chrome and Safari.
// xterm 6 draws its own scrollbar, 14px unless an overview ruler sets its
// width, so a pane had 8px less room and often one column fewer than tmux was
// told before. This measures the same way, for the ruler to size xterm 6's
// scrollbar to; the ruler draws only a border, transparent in terminalTheme.ts.
function xterm5ScrollbarWidth(container: HTMLElement): number {
  const probe = document.createElement('div');
  probe.style.cssText = 'position: absolute; visibility: hidden; overflow-y: scroll; width: 50px; height: 50px';
  container.appendChild(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return width || 15;
}

interface Xterm5Viewport {
  /** xterm 5's row height: the device cell height over the DPR, where the screen's CSS height is rounded. */
  rowHeight: () => number;
  /** Scrolls the scrollback by `pixels` as xterm 5's viewport did, and whether it had room to (xterm 5 then cancelled the event). */
  scrollBy: (pixels: number) => boolean;
}

// xterm 5 scrolled the scrollback by moving a real element's scrollTop, each
// wheel event or swipe by its pixels, and showed row
// Math.round(scrollTop / rowHeight) (Viewport.ts). A browser keeps scrollTop
// in whole CSS pixels, each its own way: Chromium rounds, Firefox rounds a
// half down, WebKit floors. A float in its place drifted a row from xterm 5
// at a DPR other than 1. xterm 6 has no such element, so this is one, hidden
// and sized as xterm 5's: it scrolls Math.round(rowHeight * buffer length)
// less the screen's height. Like xterm 5's (Viewport.syncScrollArea), it goes
// back to the row shown at the next frame after a scroll of xterm's own, such
// as new output, a key or Terminal's scrollLines. Its scroll event is then the
// one ui.touch.scrolled counts for a terminal (touchScrollEvents.ts), as
// xterm 5's was.
function xterm5Viewport(term: Terminal): Xterm5Viewport {
  const el = term.element!.appendChild(document.createElement('div'));
  // touchScrollEvents.ts reads every .xterm-viewport's position as a finger lands.
  el.className = 'xterm-viewport';
  // Wider than a scrollbar, which would otherwise leave it nothing to scroll.
  el.style.cssText = 'position: absolute; top: 0; left: 0; width: 50px; overflow: hidden scroll; visibility: hidden; pointer-events: none';
  const area = el.appendChild(document.createElement('div'));
  let scrolling = false;
  let synced = false;
  let frame = 0;
  const screenHeight = () => term.element!.querySelector('.xterm-screen')!.getBoundingClientRect().height;
  const rowHeight = () => Math.round(screenHeight() * window.devicePixelRatio / term.rows) / window.devicePixelRatio;
  let lastRow = 0;
  const sync = () => {
    const row = rowHeight();
    const buffer = term.buffer.active;
    el.style.height = `${screenHeight()}px`;
    area.style.height = `${Math.round(row * buffer.length)}px`;
    if (!synced || row !== lastRow || Math.round(el.scrollTop / row) !== buffer.viewportY) el.scrollTop = buffer.viewportY * row;
    synced = true;
    lastRow = row;
    return row;
  };
  const resync = () => {
    synced = false;
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (el.isConnected) sync(); });
  };
  term.onScroll(() => { if (!scrolling) resync(); });
  term.onResize(resync);
  term.loadAddon({ activate: () => {}, dispose: () => cancelAnimationFrame(frame) });
  return {
    rowHeight,
    scrollBy(pixels) {
      const row = sync();
      el.scrollTop += pixels;
      scrolling = true;
      term.scrollLines(Math.round(el.scrollTop / row) - term.buffer.active.viewportY);
      scrolling = false;
      return pixels < 0 ? el.scrollTop > 0 : el.scrollTop < el.scrollHeight - el.clientHeight;
    },
  };
}

// xterm 5 scrolled the scrollback under one finger while no program had the
// mouse, and xterm 6.0 has no touch handling (xterm.js #5489, fixed for 7.0).
// These are xterm 5's two listeners (Terminal.ts, Viewport.handleTouchMove and
// _bubbleScroll) on xterm 6's API.
function scrollOnTouch(term: Terminal, viewport: Xterm5Viewport): void {
  const el = term.element!;
  const tracking = () => term.modes.mouseTrackingMode !== 'none';
  let lastY = 0;
  el.addEventListener('touchstart', ev => {
    if (tracking()) return;
    lastY = ev.touches[0].pageY;
  }, { passive: true });
  el.addEventListener('touchmove', ev => {
    if (tracking()) return;
    const y = ev.touches[0].pageY;
    const delta = lastY - y;
    lastY = y;
    if (delta === 0) return;
    if (viewport.scrollBy(delta) && ev.cancelable) ev.preventDefault();
  }, { passive: false });
}

// The mouse tracking modes that report the wheel; X10 reports presses only.
const WHEEL_REPORTED = new Set(['vt200', 'drag', 'any']);

// xterm 6 turns the wheel into lines its own way: a delta under 50px counts
// 0.3 as far (CoreMouseService.consumeWheelEvent, taken for a trackpad), the
// alternate screen with no mouse tracking gets one arrow per event, and the
// scrollback follows its smooth-scroll rules. Three 33px wheel events sent tmux
// three wheel reports on xterm 5 and one on xterm 6. This listener runs before
// xterm 6's and does what xterm 5 did (Terminal.ts's wheel listeners,
// Viewport.getLinesScrolled and handleWheel), with xterm 5's defaults:
// scrollSensitivity 1, and 5x with Alt. With the wheel reported, it replays
// one 1e5px event per report xterm 5 sent, because xterm 6 exposes no mouse
// encoding to build the report itself.
function wheelAsXterm5(term: Terminal, viewport: Xterm5Viewport): void {
  const el = term.element!;
  let partial = 0;
  let replaying = false;
  const pixels = (ev: WheelEvent) => {
    if (ev.deltaY === 0 || ev.shiftKey) return 0;
    const amount = ev.deltaY * (ev.altKey ? 5 : 1);
    if (ev.deltaMode === WheelEvent.DOM_DELTA_LINE) return amount * viewport.rowHeight();
    if (ev.deltaMode === WheelEvent.DOM_DELTA_PAGE) return amount * viewport.rowHeight() * term.rows;
    return amount;
  };
  const lines = (ev: WheelEvent) => {
    if (ev.deltaY === 0 || ev.shiftKey) return 0;
    const amount = ev.deltaY * (ev.altKey ? 5 : 1);
    if (ev.deltaMode === WheelEvent.DOM_DELTA_LINE) return amount;
    if (ev.deltaMode === WheelEvent.DOM_DELTA_PAGE) return amount * term.rows;
    partial += amount / viewport.rowHeight();
    const whole = Math.trunc(partial);
    partial %= 1;
    return whole;
  };
  el.addEventListener('wheel', ev => {
    if (replaying) return;
    ev.stopPropagation();
    if (WHEEL_REPORTED.has(term.modes.mouseTrackingMode)) {
      ev.preventDefault();
      if (lines(ev) === 0) return;
      replaying = true;
      ev.target!.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY, screenX: ev.screenX, screenY: ev.screenY,
        ctrlKey: ev.ctrlKey, altKey: ev.altKey, shiftKey: ev.shiftKey, metaKey: ev.metaKey, buttons: ev.buttons,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL, deltaY: Math.sign(ev.deltaY) * 1e5,
      }));
      replaying = false;
      return;
    }
    const buffer = term.buffer.active;
    if (buffer.type === 'alternate') {
      const n = lines(ev);
      if (n === 0) return;
      const arrow = `\x1b${term.modes.applicationCursorKeysMode ? 'O' : '['}${ev.deltaY < 0 ? 'A' : 'B'}`;
      // One arrow for each line or part of one: xterm 5 counted i < Math.abs(n).
      term.input(arrow.repeat(Math.ceil(Math.abs(n))), true);
      ev.preventDefault();
      return;
    }
    const amount = pixels(ev);
    if (amount === 0) return;
    if (viewport.scrollBy(amount) && ev.cancelable) ev.preventDefault();
  }, { capture: true, passive: false });
}

// Disposing the WebGL addon restores the DOM renderer, so a lost context (a GPU
// reset, or more panes than the browser keeps contexts for) falls back to it.
// The WebGL renderer sizes a cell in whole device pixels and the DOM renderer
// does not, so the cells change size with no container resize when the context
// is lost, or when the devicePixelRatio changes (another display, or the
// browser's zoom), and the pane fits again. xterm 5's one renderer did neither.
function loadWebgl(term: Terminal, onCellSizeChange: () => void): void {
  let addon: WebglAddon;
  try {
    addon = new WebglAddon();
    term.loadAddon(addon);
  } catch {
    // The addon throws "WebGL2 not supported" on load; the DOM renderer stays.
    return;
  }
  const dpr = devicePixelRatioWatch(onCellSizeChange);
  term.loadAddon(dpr);
  addon.onContextLoss(() => {
    addon.dispose();
    dpr.dispose();
    onCellSizeChange();
  });
}

// Fires when (resolution: <the DPR>dppx) stops matching. xterm's own watch
// (CoreBrowserService.ts) began first, so the renderer has its new cells when this runs.
function devicePixelRatioWatch(onChange: () => void): ITerminalAddon {
  let query: MediaQueryList | undefined;
  const changed = () => {
    listen();
    onChange();
  };
  const listen = () => {
    query?.removeEventListener('change', changed);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener('change', changed);
  };
  return { activate: listen, dispose: () => query?.removeEventListener('change', changed) };
}
