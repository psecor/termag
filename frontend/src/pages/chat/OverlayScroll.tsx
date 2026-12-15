// An overlay scrollbar that hides itself, Mac style, for the sidebar's
// session list (ProjectsList.tsx). The list's own scrollbar is hidden, so it
// takes no width and the cards sit centred; a thin thumb is drawn over the
// list's right padding instead. It is invisible at rest, shows while the list
// scrolls, when the pointer comes into the list or keyboard focus moves in it,
// and fades a second after the last of those; it stays while the pointer is on
// the list's right edge or dragging the thumb, so it can be grabbed. The
// browser's own scrolling is untouched: wheel, keys, screen readers and touch
// scroll the list as before, and on a touchscreen (no hover, a coarse pointer)
// none of this applies: the list keeps its native bar (overlayScroll.css).
// Hand-rolled because LaunchPad (and React Aria under it) has no scroll area,
// and CSS alone can't make a scrollbar overlay: `overflow: overlay` is gone,
// and a styled native bar always takes its width.
// Other lists could wrap the same way: the tabs view (OpenItems.tsx), the
// transcript, the file explorer and the side panel's lists.
import React, { useEffect, useRef, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import './overlayScroll.css';

/** The gap between the thumb's track and the list's top and bottom edges. */
export const TRACK_INSET = 2;
/** The thumb never draws shorter than this, however long the list. */
export const MIN_THUMB = 24;
/** How long the thumb stays after the last scroll, hover or focus before it fades. */
export const HIDE_AFTER_MS = 1000;
/** The right edge, in pixels, where the pointer keeps the thumb shown. */
export const NEAR_EDGE = 12;

export interface ScrollBox { scrollTop: number; clientHeight: number; scrollHeight: number }

/** The thumb's height and its offset down a track `track` pixels tall; null when nothing scrolls. */
export function thumbFor(box: ScrollBox, track: number, min = MIN_THUMB): { size: number; offset: number } | null {
  const range = box.scrollHeight - box.clientHeight;
  if (range <= 0.5 || track <= 0) return null;
  const size = Math.min(track, Math.max(min, Math.round((track * box.clientHeight) / box.scrollHeight)));
  const at = Math.min(1, Math.max(0, box.scrollTop / range));
  return { size, offset: Math.round((track - size) * at * 10) / 10 };
}

/** How far the list scrolls for a drag of `dy` pixels on the thumb. */
export function scrollForDrag(box: ScrollBox, track: number, dy: number, min = MIN_THUMB): number {
  const thumb = thumbFor(box, track, min);
  if (!thumb || track <= thumb.size) return 0;
  return (dy * (box.scrollHeight - box.clientHeight)) / (track - thumb.size);
}

const focusVisible = (t: EventTarget | null): boolean => {
  try { return t instanceof Element && t.matches(':focus-visible'); } catch { return false; }
};

/** A wheel's distance in pixels, whatever unit the device reports it in. */
const wheelPixels = (e: WheelEvent, page: number): number =>
  e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * page : e.deltaY;

/**
 * Wraps the scrolling element `view` points at (give it the class `ov-scroll-view`) and draws the
 * thumb over it. With `on` false it renders the children alone, unchanged. `rootProps` go on the
 * wrapper, which holds the list and the thumb: a handler that means "the pointer is over the list"
 * belongs there, since the thumb sits beside the list, not in it, and moving onto it leaves the list.
 */
export function OverlayScroll({ view, on = true, rootProps, children }: {
  view: RefObject<HTMLElement | null>;
  on?: boolean;
  rootProps?: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = view.current;
    const box = root.current;
    const track = bar.current;
    const knob = thumb.current;
    if (!on || !el || !box || !track || !knob) return undefined;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let near = false;
    let drag: { pointer: number; y: number; top: number } | null = null;
    const held = () => near || drag !== null;
    const clear = () => { if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; } };
    const hide = () => { hideTimer = null; if (!held()) box.removeAttribute('data-shown'); };
    const fadeLater = () => { clear(); if (!held()) hideTimer = setTimeout(hide, HIDE_AFTER_MS); };
    const show = () => { box.setAttribute('data-shown', ''); fadeLater(); };
    const trackHeight = () => el.clientHeight - 2 * TRACK_INSET;
    const measure = () => {
      const h = trackHeight();
      const t = thumbFor(el, h);
      box.toggleAttribute('data-overflow', t !== null);
      if (!t) return;
      track.style.top = `${el.offsetTop + TRACK_INSET}px`;
      track.style.height = `${h}px`;
      knob.style.height = `${t.size}px`;
      knob.style.transform = `translateY(${t.offset}px)`;
    };

    const onScroll = () => { measure(); show(); };
    const onEnter = (e: PointerEvent) => { if (e.pointerType === 'touch') return; measure(); show(); };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || drag) return;
      const edge = e.clientX >= el.getBoundingClientRect().right - NEAR_EDGE;
      if (edge === near) return;
      near = edge;
      if (near) show(); else fadeLater();
    };
    const onLeave = () => { near = false; if (!drag) fadeLater(); };
    const onFocus = (e: FocusEvent) => { if (focusVisible(e.target)) { measure(); show(); } };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || !box.hasAttribute('data-shown')) return;
      e.preventDefault();
      drag = { pointer: e.pointerId, y: e.clientY, top: el.scrollTop };
      knob.setPointerCapture?.(e.pointerId);
      box.setAttribute('data-dragging', '');
      show();
    };
    const onDrag = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointer) return;
      const start = { scrollTop: drag.top, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
      el.scrollTop = drag.top + scrollForDrag(start, trackHeight(), e.clientY - drag.y);
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointer) return;
      drag = null;
      box.removeAttribute('data-dragging');
      fadeLater();
    };
    // The thumb sits over the list, outside it: a wheel turned over it scrolls the list, as the native bar's would.
    const onWheel = (e: WheelEvent) => { el.scrollTop += wheelPixels(e, el.clientHeight); };

    // The list's height, and its sections' (one folding or a session arriving), move the thumb.
    const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure());
    sized?.observe(el);
    for (const child of el.children) sized?.observe(child);
    const kids = typeof MutationObserver === 'undefined' || !sized ? null : new MutationObserver(records => {
      for (const r of records) {
        r.addedNodes.forEach(n => { if (n instanceof Element) sized.observe(n); });
        r.removedNodes.forEach(n => { if (n instanceof Element) sized.unobserve(n); });
      }
      measure();
    });
    kids?.observe(el, { childList: true });

    measure();
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('focusin', onFocus);
    box.addEventListener('pointerenter', onEnter);
    box.addEventListener('pointermove', onMove);
    box.addEventListener('pointerleave', onLeave);
    knob.addEventListener('pointerdown', onDown);
    knob.addEventListener('pointermove', onDrag);
    knob.addEventListener('pointerup', onUp);
    knob.addEventListener('pointercancel', onUp);
    knob.addEventListener('lostpointercapture', onUp);
    knob.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      clear();
      sized?.disconnect();
      kids?.disconnect();
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('focusin', onFocus);
      box.removeEventListener('pointerenter', onEnter);
      box.removeEventListener('pointermove', onMove);
      box.removeEventListener('pointerleave', onLeave);
      knob.removeEventListener('pointerdown', onDown);
      knob.removeEventListener('pointermove', onDrag);
      knob.removeEventListener('pointerup', onUp);
      knob.removeEventListener('pointercancel', onUp);
      knob.removeEventListener('lostpointercapture', onUp);
      knob.removeEventListener('wheel', onWheel);
      for (const a of ['data-shown', 'data-dragging', 'data-overflow']) box.removeAttribute(a);
    };
  }, [view, on]);

  if (!on) return <>{children}</>;
  return (
    <div {...rootProps} ref={root} className="ov-scroll">
      {children}
      {/* Decorative: the list itself is what keyboards and screen readers scroll. */}
      <div ref={bar} className="ov-scroll-bar" aria-hidden="true">
        <div ref={thumb} className="ov-scroll-thumb" />
      </div>
    </div>
  );
}
