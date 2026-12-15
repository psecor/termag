// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageFrame } from './PageFrame';
import { BRIDGE_TAG, type FramePin } from './frameProtocol';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const pins: FramePin[] = [{ key: 't1', anchor: { v: 1, id: 'goals' }, count: 2, resolved: false, active: false, fresh: false }];

describe('PageFrame', () => {
  it('says the mode and the pins once the frame loads, even if the page\'s ready never came (Bugbot, #2344)', async () => {
    await act(async () => { root.render(<PageFrame html="<p>x</p>" title="t" commenting pins={pins} />); });
    const frame = host.querySelector('iframe')!;
    const sent: unknown[] = [];
    // jsdom loads no srcdoc frames: stand in for the page's window.
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [{ postMessage: (m: unknown) => sent.push(m) }] });
    await act(async () => { frame.dispatchEvent(new Event('load')); });
    expect(sent).toEqual([
      { [BRIDGE_TAG]: 1, type: 'mode', commenting: true },
      { [BRIDGE_TAG]: 1, type: 'pins', pins },
    ]);
    // Once per document: a second load says nothing again.
    await act(async () => { frame.dispatchEvent(new Event('load')); });
    expect(sent).toHaveLength(2);
  });

  it('takes a message from the page\'s own window and nothing from any other (Devin)', async () => {
    const onPin = vi.fn();
    await act(async () => { root.render(<PageFrame html="<p>x</p>" title="t" commenting={false} pins={pins} onPin={onPin} />); });
    const frame = host.querySelector('iframe')!;
    // Real windows to stand in for the page's and for another frame (jsdom loads no srcdoc frames).
    const pageFrame = document.createElement('iframe');
    const otherFrame = document.createElement('iframe');
    document.body.append(pageFrame, otherFrame);
    const pageWin = pageFrame.contentWindow!;
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageWin] });
    const pin = (source: Window, origin = 'null') => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'pin', key: 't1' }, origin, source }));
    });
    await pin(window);
    await pin(otherFrame.contentWindow!);
    await pin(pageWin, 'https://evil.example');
    expect(onPin).not.toHaveBeenCalled();
    await pin(pageWin);
    expect(onPin).toHaveBeenCalledWith('t1');
    pageFrame.remove();
    otherFrame.remove();
  });

  it('takes no pick, key, pin or Escape from an inert page, and drops a pick outside its frame (security review, #2346)', async () => {
    const onPick = vi.fn();
    const onKey = vi.fn();
    const onPin = vi.fn();
    const onEscape = vi.fn();
    const props = { html: '<p>x</p>', title: 't', commenting: true, pins, onPick, onKey, onPin, onEscape };
    await act(async () => { root.render(<PageFrame {...props} inert />); });
    const frame = host.querySelector('iframe')!;
    frame.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const pageFrame = document.createElement('iframe');
    document.body.append(pageFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    const post = (data: object) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, ...data }, origin: 'null', source: pageFrame.contentWindow }));
    });
    const pick = { type: 'pick', anchor: { id: 'x' }, rect: { x: 10, y: 10, w: 20, h: 10 } };
    await post(pick);
    await post({ type: 'key', key: 'n', editing: false });
    await post({ type: 'pin', key: 't1' });
    await post({ type: 'escape' });
    expect(onPick).not.toHaveBeenCalled();
    expect(onKey).not.toHaveBeenCalled();
    expect(onPin).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();
    await act(async () => { root.render(<PageFrame {...props} />); });
    await post({ type: 'pin', key: 't1' });
    await post({ type: 'escape' });
    expect(onPin).toHaveBeenCalledWith('t1');
    expect(onEscape).toHaveBeenCalledTimes(1);
    await post({ ...pick, rect: { x: 900, y: 900, w: 20, h: 10 } });
    expect(onPick).not.toHaveBeenCalled();
    await post(pick);
    expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, id: 'x' }, rect: { x: 110, y: 110, w: 20, h: 10 } });
    // A click's place is its own point, taken before the clamp (Bugbot, Devin): a section running far below the
    // frame still opens the composer where the click was.
    onPick.mockClear();
    await post({ type: 'pick', anchor: { id: 'sec', at: { x: 0.5, y: 0.1 } }, rect: { x: 0, y: 0, w: 400, h: 2000 }, point: { x: 200, y: 200 } });
    expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, id: 'sec', at: { x: 0.5, y: 0.1 } }, rect: { x: 299, y: 299, w: 2, h: 2 } });
    // A wide stroke whose line runs just below the frame (centre y=303, frame bottom 300) takes a click inside it at
    // y=298: the composer opens there, not around the line (Devin). A second later, past the gate's four picks a second.
    onPick.mockClear();
    const later = Date.now() + 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    await post({ type: 'pick', anchor: { id: 'ln', at: { x: 0.25, y: 0 } }, rect: { x: 0, y: 303, w: 800, h: 0 }, point: { x: 200, y: 298 } });
    expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, id: 'ln', at: { x: 0.25, y: 0 } }, rect: { x: 299, y: 397, w: 2, h: 2 } });
    // A point that isn't a pair of numbers is dropped, and the pick goes where its rect is.
    onPick.mockClear();
    await post({ type: 'pick', anchor: { id: 'x' }, rect: { x: 10, y: 10, w: 20, h: 10 }, point: { x: 'far', y: 1 } });
    expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, id: 'x' }, rect: { x: 110, y: 110, w: 20, h: 10 } });
    clock.mockRestore();
    pageFrame.remove();
  });

  it('moves an open pick\'s place with the page, inside the frame, and drops a spent ask with a dropped pick (Bugbot)', async () => {
    const onPick = vi.fn();
    const onPickMoved = vi.fn();
    const ref = { current: null as null | { pickSelection: () => void; endPick: () => void } };
    const props = { html: '<p>x</p>', title: 't', commenting: false, pins, onPick, onPickMoved };
    await act(async () => { root.render(<PageFrame {...props} ref={ref as never} />); });
    const frame = host.querySelector('iframe')!;
    frame.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const pageFrame = document.createElement('iframe');
    document.body.append(pageFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    const post = (data: object) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, ...data }, origin: 'null', source: pageFrame.contentWindow }));
      await new Promise(r => requestAnimationFrame(() => r(null)));
    });
    // No pick open: a move moves nothing.
    await post({ type: 'moved', rect: { x: 15, y: 15, w: 20, h: 10 } });
    expect(onPickMoved).not.toHaveBeenCalled();
    // termag asks for the selection's pick; the page's first is outside the frame and dropped, and its second,
    // sent in the same breath, isn't taken either: the ask is spent.
    act(() => ref.current!.pickSelection());
    await post({ type: 'pick', anchor: { id: 'x', quote: { exact: 'words' } }, rect: { x: 900, y: 900, w: 20, h: 10 } });
    await post({ type: 'pick', anchor: { id: 'y', quote: { exact: 'words' } }, rect: { x: 10, y: 10, w: 20, h: 10 } });
    expect(onPick).not.toHaveBeenCalled();
    // A pick termag asked for, then the page reflows under it: its place follows, kept inside the frame.
    act(() => ref.current!.pickSelection());
    // The chip's pick keeps its words and which copy they are (id, path); no fingerprint or click offset (security review).
    await post({ type: 'pick', anchor: { id: 'x', path: 'main:1', quote: { exact: 'words', prefix: 'the ' }, fp: { tag: 'p' }, at: { x: 0.5, y: 0.5 } }, rect: { x: 10, y: 10, w: 20, h: 10 } });
    expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, id: 'x', path: 'main:1', quote: { exact: 'words', prefix: 'the ' } }, rect: { x: 110, y: 110, w: 20, h: 10 } });
    // Sent whole each time (Devin): a move the gate dropped leaves nothing behind.
    await post({ type: 'moved', rect: { x: 40, y: 6, w: 20, h: 10 } });
    expect(onPickMoved).toHaveBeenLastCalledWith({ x: 140, y: 106, w: 20, h: 10 });
    // Moved out of the frame: nothing; the composer stays where it was.
    onPickMoved.mockClear();
    await post({ type: 'moved', rect: { x: 40, y: -494, w: 20, h: 10 } });
    expect(onPickMoved).not.toHaveBeenCalled();
    // Once the pick ends, moves go nowhere.
    await post({ type: 'moved', rect: { x: 40, y: 6, w: 20, h: 10 } });
    onPickMoved.mockClear();
    act(() => ref.current!.endPick());
    await post({ type: 'moved', rect: { x: 41, y: 7, w: 20, h: 10 } });
    expect(onPickMoved).not.toHaveBeenCalled();
    pageFrame.remove();
  });

  it('keeps a comment-mode pick\'s id, path and quote, and works out its fingerprint text and pin offset itself (security review, #2346)', async () => {
    const onPick = vi.fn();
    const ref = { current: null as null | { pickSelection: () => void; endPick: () => void } };
    const props = { html: '<p>x</p>', title: 't', pins, onPick };
    await act(async () => { root.render(<PageFrame {...props} commenting ref={ref as never} />); });
    const frame = host.querySelector('iframe')!;
    frame.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const pageFrame = document.createElement('iframe');
    document.body.append(pageFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    const post = (data: object) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, ...data }, origin: 'null', source: pageFrame.contentWindow }));
    });
    // The page shows the person the heading's words but names its own fingerprint text and pin offset.
    await post({
      type: 'pick',
      anchor: { id: 'title', path: 'main:1>h1:1', quote: { exact: 'Long-lived agents' }, fp: { tag: 'h1', text: 'L' }, at: { x: 1, y: 1 } },
      rect: { x: 0, y: 0, w: 200, h: 40 }, point: { x: 50, y: 10 },
    });
    expect(onPick).toHaveBeenCalledWith({
      anchor: { v: 1, id: 'title', path: 'main:1>h1:1', quote: { exact: 'Long-lived agents' }, fp: { tag: 'h1', text: 'Long-lived agents' }, at: { x: 0.25, y: 0.25 } },
      rect: { x: 149, y: 109, w: 2, h: 2 },
    });
    // A selection's first line with no height (SVG text), picked through the chip, still opens the composer (Bugbot).
    act(() => ref.current!.endPick());
    await act(async () => { root.render(<PageFrame {...props} commenting={false} ref={ref as never} />); });
    onPick.mockClear();
    const later = Date.now() + 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      act(() => ref.current!.pickSelection());
      await post({ type: 'pick', anchor: { path: 'svg:1>text:1', quote: { exact: 'Cost' } }, rect: { x: 20, y: 30, w: 60, h: 0 } });
      expect(onPick).toHaveBeenCalledWith({ anchor: { v: 1, path: 'svg:1>text:1', quote: { exact: 'Cost' } }, rect: { x: 120, y: 130, w: 60, h: 0 } });
    } finally {
      clock.mockRestore();
      pageFrame.remove();
    }
  });

  it('shows the chip only after the person\'s own press or key, not on focus the page took itself (security review)', async () => {
    const onSelection = vi.fn();
    await act(async () => { root.render(<PageFrame html="<p>x</p>" title="t" commenting={false} pins={pins} onSelection={onSelection} />); });
    const frame = host.querySelector('iframe')!;
    frame.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const pageFrame = document.createElement('iframe');
    document.body.append(pageFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    frame.focus();
    const activation = { isActive: false };
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: activation });
    const post = (data: object) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, ...data }, origin: 'null', source: pageFrame.contentWindow }));
      await new Promise(r => requestAnimationFrame(() => r(null)));
    });
    try {
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 40, h: 12 } });
      expect(onSelection).toHaveBeenLastCalledWith(null);
      activation.isActive = true;
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 40, h: 12 } });
      expect(onSelection).toHaveBeenLastCalledWith({ x: 110, y: 110, w: 40, h: 12 });
      // The same drag goes on past the browser's five seconds: its chip stays (Devin).
      activation.isActive = false;
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 80, h: 30 } });
      expect(onSelection).toHaveBeenLastCalledWith({ x: 110, y: 110, w: 80, h: 30 });
      // The person leaves the page: the latch goes, and the page focusing itself again doesn't bring the chip back.
      const elsewhere = document.createElement('button');
      document.body.appendChild(elsewhere);
      elsewhere.focus();
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 80, h: 30 } });
      frame.focus();
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 80, h: 30 } });
      expect(onSelection).toHaveBeenLastCalledWith(null);
      elsewhere.remove();
      // Cleared, a new one needs the person again.
      await post({ type: 'selection', rect: null });
      await post({ type: 'selection', rect: { x: 10, y: 10, w: 40, h: 12 } });
      expect(onSelection).toHaveBeenLastCalledWith(null);
    } finally {
      delete (navigator as unknown as { userActivation?: unknown }).userActivation;
      pageFrame.remove();
    }
  });
});


describe('Escape from the page (Devin, #2347)', () => {
  it('reaches termag, except while the page is inert, so a forged one can\'t close a composer', async () => {
    const onEscape = vi.fn();
    const props = { html: '<p>x</p>', title: 't', commenting: false, pins, onEscape };
    await act(async () => { root.render(<PageFrame {...props} inert />); });
    const frame = host.querySelector('iframe')!;
    const pageFrame = document.createElement('iframe');
    document.body.append(pageFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    const escape = () => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'escape' }, origin: 'null', source: pageFrame.contentWindow }));
    });
    await escape();
    expect(onEscape).not.toHaveBeenCalled();
    await act(async () => { root.render(<PageFrame {...props} />); });
    await escape();
    expect(onEscape).toHaveBeenCalledTimes(1);
    pageFrame.remove();
  });
});

describe('Ctrl+Shift+C and N pressed in the page', () => {
  it('passes both on, never while a field has focus, the page is inert, or from another window', async () => {
    const onKey = vi.fn();
    const props = { html: '<p>x</p>', title: 't', commenting: false, pins, onKey };
    await act(async () => { root.render(<PageFrame {...props} />); });
    const frame = host.querySelector('iframe')!;
    const pageFrame = document.createElement('iframe');
    const otherFrame = document.createElement('iframe');
    document.body.append(pageFrame, otherFrame);
    Object.defineProperty(frame.contentWindow!, 'frames', { configurable: true, value: [pageFrame.contentWindow] });
    // Each press a second after the last, clear of the gate's few keys a second.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const key = (key: string, editing: boolean, source: Window = pageFrame.contentWindow!) => act(async () => {
      now += 1000;
      window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'key', key, editing }, origin: 'null', source }));
    });
    try {
      // No focus, activation or time since termag's last press is asked for: a forged one only switches comment mode.
      await key('c', false);
      await key('n', false);
      expect(onKey.mock.calls).toEqual([['c'], ['n']]);
      onKey.mockClear();
      // Typed into a field of the page, or from another window: nothing.
      await key('c', true);
      await key('n', true);
      await key('c', false, otherFrame.contentWindow!);
      expect(onKey).not.toHaveBeenCalled();
      // While one of termag's own fields has focus (the page is inert): nothing.
      await act(async () => { root.render(<PageFrame {...props} inert />); });
      await key('c', false);
      expect(onKey).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      pageFrame.remove();
      otherFrame.remove();
    }
  });
});
