// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '../types';
import { COMPOSE_WAKE_DEBOUNCE_MS, composeWakeTarget, useComposeWake } from './composeWake';

const box = (status: Instance['status'], over: Partial<Instance> = {}): Instance =>
  ({ id: 'b1', name: 'dev', kind: 'ec2', ec2InstanceId: 'i-b1', status, createdAt: '', ...over }) as Instance;
const none = new Set<string>();

describe('composeWakeTarget', () => {
  it("is Auto's parked pick of yours, with the flag", () => {
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box('stopped'), waking: null, tried: none })?.id).toBe('b1');
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box('hibernated'), waking: null, tried: none })?.id).toBe('b1');
  });

  it('is nothing for a schedule: its create wakes the box', () => {
    expect(composeWakeTarget({ on: true, auto: true, scheduled: true, box: box('stopped'), waking: null, tried: none })).toBeNull();
  });

  it('is nothing off the flag, for a pick by hand, for New box, or for a box already waking, up or asked', () => {
    expect(composeWakeTarget({ on: false, auto: true, scheduled: false, box: box('stopped'), waking: null, tried: none })).toBeNull();
    expect(composeWakeTarget({ on: true, auto: false, scheduled: false, box: box('stopped'), waking: null, tried: none })).toBeNull();
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: null, waking: null, tried: none })).toBeNull();
    for (const s of ['ready', 'starting', 'stopping', 'hibernating', 'provisioning'] as const) {
      expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box(s), waking: null, tried: none })).toBeNull();
    }
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box('stopped'), waking: 'b1', tried: none })).toBeNull();
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box('stopped'), waking: null, tried: new Set(['b1']) })).toBeNull();
    expect(composeWakeTarget({ on: true, auto: true, scheduled: false, box: box('stopped', { kind: 'external', ec2InstanceId: undefined }), waking: null, tried: none })).toBeNull();
  });
});

describe('useComposeWake', () => {
  let root: Root;
  let host: HTMLDivElement;
  const start = vi.fn();
  let target: Instance | null = box('stopped');

  function Probe({ visit = 'v1' }: { visit?: string }) {
    const ref = useRef<HTMLTextAreaElement>(null);
    useComposeWake(ref, tried => (target && !tried.has(target.id) ? target : null), start, visit);
    return <><textarea ref={ref} /><input id="other" /></>;
  }

  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    start.mockReset();
    target = box('stopped');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(<Probe />); });
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  const textarea = () => host.querySelector('textarea')!;
  const typeIn = (el: Element) => act(() => { el.dispatchEvent(new Event('input', { bubbles: true })); });

  it('asks nothing for the page focusing the message on its own', () => {
    act(() => { textarea().focus(); });
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS * 2); });
    expect(start).not.toHaveBeenCalled();
  });

  it('starts the box once, a debounce after typing, however much is typed', () => {
    typeIn(textarea());
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS - 100); });
    typeIn(textarea());
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS - 100); });
    expect(start).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(200); });
    expect(start).toHaveBeenCalledTimes(1);
    typeIn(textarea());
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS * 2); });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts it after a click into the message, not into anything else, nor a right-click', () => {
    act(() => { host.querySelector('#other')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => { textarea().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 })); });
    act(() => { textarea().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 })); });
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS * 2); });
    expect(start).not.toHaveBeenCalled();
    act(() => { textarea().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS); });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('asks again on a new visit of the mounted page', async () => {
    typeIn(textarea());
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS); });
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(<Probe visit="v2" />); });
    typeIn(textarea());
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS); });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('drops a wait still running when a new visit starts', async () => {
    typeIn(textarea());
    await act(async () => { root.render(<Probe visit="v2" />); });
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS * 2); });
    expect(start).not.toHaveBeenCalled();
  });

  it('reads the target when the wait ends: nothing once there is none', () => {
    typeIn(textarea());
    target = null;
    act(() => { vi.advanceTimersByTime(COMPOSE_WAKE_DEBOUNCE_MS); });
    expect(start).not.toHaveBeenCalled();
  });
});
