// @vitest-environment jsdom
// The sidebar list's overlay scrollbar (OverlayScroll.tsx): its thumb's size and place, and when it shows.
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDE_AFTER_MS, MIN_THUMB, OverlayScroll, scrollForDrag, thumbFor, TRACK_INSET } from './OverlayScroll';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('thumbFor', () => {
  it('is none when the list fits', () => {
    expect(thumbFor({ scrollTop: 0, clientHeight: 400, scrollHeight: 400 }, 396)).toBeNull();
  });

  it('is as tall as the share of the list in view, and moves down the track as it scrolls', () => {
    expect(thumbFor({ scrollTop: 0, clientHeight: 400, scrollHeight: 1600 }, 400)).toEqual({ size: 100, offset: 0 });
    expect(thumbFor({ scrollTop: 600, clientHeight: 400, scrollHeight: 1600 }, 400)).toEqual({ size: 100, offset: 150 });
    expect(thumbFor({ scrollTop: 1200, clientHeight: 400, scrollHeight: 1600 }, 400)).toEqual({ size: 100, offset: 300 });
  });

  it('never draws shorter than the minimum, and stays on the track past either end (an overscroll)', () => {
    expect(thumbFor({ scrollTop: 0, clientHeight: 400, scrollHeight: 40_000 }, 400)?.size).toBe(MIN_THUMB);
    expect(thumbFor({ scrollTop: -30, clientHeight: 400, scrollHeight: 1600 }, 400)?.offset).toBe(0);
    expect(thumbFor({ scrollTop: 1300, clientHeight: 400, scrollHeight: 1600 }, 400)?.offset).toBe(300);
  });
});

describe('scrollForDrag', () => {
  it('scrolls the list in proportion: the thumb dragged down the whole track reaches its end', () => {
    const box = { scrollTop: 0, clientHeight: 400, scrollHeight: 1600 };
    expect(scrollForDrag(box, 400, 300)).toBe(1200);
    expect(scrollForDrag(box, 400, 30)).toBe(120);
    expect(scrollForDrag({ ...box, scrollHeight: 400 }, 400, 30)).toBe(0);
  });
});

describe('OverlayScroll', () => {
  let host: HTMLDivElement;
  let root: Root;
  let list: HTMLUListElement;

  const hold = { enter: vi.fn(), leave: vi.fn() };

  function Harness({ on = true }: { on?: boolean }) {
    const ref = useRef<HTMLUListElement>(null);
    return (
      <OverlayScroll view={ref} on={on} rootProps={{ onPointerEnter: hold.enter, onPointerLeave: hold.leave }}>
        <ul ref={ref} className="ov-scroll-view" data-testid="list">
          <li><a href="#a">One</a></li>
          <li><a href="#b">Two</a></li>
        </ul>
      </OverlayScroll>
    );
  }

  function size(el: HTMLElement, clientHeight: number, scrollHeight: number) {
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
    el.getBoundingClientRect = () => ({ left: 0, right: 260, top: 0, bottom: clientHeight, width: 260, height: clientHeight, x: 0, y: 0, toJSON: () => ({}) });
  }

  function mount(on = true, dims: [number, number] = [404, 1616]) {
    // Sizes go on the prototype before the first render, since the effect measures as it mounts.
    const proto = HTMLUListElement.prototype;
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get() { return dims[0]; } });
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get() { return dims[1]; } });
    act(() => { root.render(<Harness on={on} />); });
    list = host.querySelector('ul')!;
    if (list) size(list, dims[0], dims[1]);
  }

  const wrapper = () => host.querySelector<HTMLElement>('.ov-scroll')!;
  const thumb = () => host.querySelector<HTMLElement>('.ov-scroll-thumb')!;
  const shown = () => wrapper().hasAttribute('data-shown');
  // jsdom has no PointerEvent: a MouseEvent carrying a pointer's id and type stands in.
  const pointer = (type: string, target: Element, init: MouseEventInit & { pointerType?: string } = {}) => {
    const { pointerType = 'mouse', ...mouse } = init;
    const e = new MouseEvent(type, { bubbles: type !== 'pointerenter' && type !== 'pointerleave', button: 0, ...mouse });
    Object.defineProperty(e, 'pointerType', { value: pointerType });
    Object.defineProperty(e, 'pointerId', { value: 1 });
    act(() => { target.dispatchEvent(e); });
  };
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (HTMLUListElement.prototype as { clientHeight?: number }).clientHeight;
    delete (HTMLUListElement.prototype as { scrollHeight?: number }).scrollHeight;
    vi.useRealTimers();
  });

  it('renders the list alone when off', () => {
    mount(false);
    expect(host.querySelector('.ov-scroll')).toBeNull();
    expect(host.querySelector('.ov-scroll-thumb')).toBeNull();
    expect(host.querySelector('ul')).not.toBeNull();
  });

  it('draws a thumb sized to the list, hidden at rest, and none when the list fits', () => {
    mount();
    expect(wrapper().hasAttribute('data-overflow')).toBe(true);
    expect(shown()).toBe(false);
    // A 400 px track (404 less the insets), a quarter of the list in view: a 100 px thumb.
    expect(thumb().style.height).toBe('100px');
    expect(host.querySelector<HTMLElement>('.ov-scroll-bar')!.style.top).toBe(`${TRACK_INSET}px`);
    act(() => root.unmount());
    root = createRoot(host);
    mount(true, [400, 400]);
    expect(wrapper().hasAttribute('data-overflow')).toBe(false);
  });

  it('shows while the list scrolls, moves with it, and fades a moment after the last scroll', () => {
    mount();
    list.scrollTop = 606;
    act(() => { list.dispatchEvent(new Event('scroll')); });
    expect(shown()).toBe(true);
    expect(thumb().style.transform).toBe('translateY(150px)');
    wait(HIDE_AFTER_MS - 100);
    act(() => { list.dispatchEvent(new Event('scroll')); });
    wait(HIDE_AFTER_MS - 100);
    expect(shown()).toBe(true);
    wait(200);
    expect(shown()).toBe(false);
  });

  it('shows when a mouse comes into the list, then fades; a touch does not', () => {
    mount();
    pointer('pointerenter', wrapper(), { pointerType: 'touch' });
    expect(shown()).toBe(false);
    pointer('pointerenter', wrapper(), { clientX: 100 });
    expect(shown()).toBe(true);
    wait(HIDE_AFTER_MS);
    expect(shown()).toBe(false);
  });

  it('stays while the pointer is at the right edge, where it can be grabbed, and fades once it leaves', () => {
    mount();
    pointer('pointerenter', wrapper(), { clientX: 255 });
    pointer('pointermove', list, { clientX: 255 });
    wait(HIDE_AFTER_MS * 3);
    expect(shown()).toBe(true);
    pointer('pointermove', list, { clientX: 120 });
    wait(HIDE_AFTER_MS);
    expect(shown()).toBe(false);
  });

  it('shows when keyboard focus moves into the list', () => {
    mount();
    const link = list.querySelector('a')!;
    const matches = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, sel: string) {
      return sel === ':focus-visible' ? this === link : false;
    });
    act(() => { link.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    matches.mockRestore();
    expect(shown()).toBe(true);
    wait(HIDE_AFTER_MS);
    expect(shown()).toBe(false);
  });

  it('a click that moves focus into the list does not show it', () => {
    mount();
    act(() => { list.querySelector('a')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    expect(shown()).toBe(false);
  });

  it('drags: the thumb pulled down scrolls the list, and it stays shown until let go', () => {
    mount();
    pointer('pointerenter', wrapper(), { clientX: 255 });
    pointer('pointerdown', thumb(), { clientY: 10, clientX: 257 });
    expect(wrapper().hasAttribute('data-dragging')).toBe(true);
    pointer('pointermove', thumb(), { clientY: 85, clientX: 257 });
    // 75 px of the thumb's 300 px run: a quarter of the 1212 px the list can scroll.
    expect(list.scrollTop).toBe(303);
    pointer('pointerleave', wrapper());
    wait(HIDE_AFTER_MS * 2);
    expect(shown()).toBe(true);
    pointer('pointerup', thumb(), { clientY: 85 });
    expect(wrapper().hasAttribute('data-dragging')).toBe(false);
    wait(HIDE_AFTER_MS);
    expect(shown()).toBe(false);
  });

  it('moving from the list onto the thumb stays inside the wrapper: its pointer handlers see no leave', () => {
    mount();
    hold.enter.mockClear();
    hold.leave.mockClear();
    // React's enter and leave come from pointerover and pointerout, by their related targets.
    const cross = (type: string, target: Element, related: Element | null) => {
      const e = new MouseEvent(type, { bubbles: true, relatedTarget: related });
      Object.defineProperty(e, 'pointerType', { value: 'mouse' });
      act(() => { target.dispatchEvent(e); });
    };
    cross('pointerover', list, document.body);
    expect(hold.enter).toHaveBeenCalledTimes(1);
    cross('pointerout', list, thumb());
    cross('pointerover', thumb(), list);
    expect(hold.leave).not.toHaveBeenCalled();
    cross('pointerout', thumb(), document.body);
    expect(hold.leave).toHaveBeenCalledTimes(1);
  });

  it('a wheel turned over the thumb scrolls the list', () => {
    mount();
    pointer('pointerenter', wrapper(), { clientX: 257 });
    act(() => { thumb().dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true })); });
    expect(list.scrollTop).toBe(48);
  });
});
