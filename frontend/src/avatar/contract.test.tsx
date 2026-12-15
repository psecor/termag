// @vitest-environment jsdom
// The renderer contract (README.md), run against every renderer through
// <AgentAvatar>, the way a screen uses it. A new renderer joins RENDERERS.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeWebgl } from '../test/fakeWebgl';
import { resetAtlasRendererForTests } from './astro3d/renderer';
import { AgentAvatar, AvatarConfigProvider, AVATAR_STATES, type AvatarState } from './index';
import { avatarRendererSlot } from './registry';

interface Harness {
  /** Lets the renderer run for `seconds` (frames, timers). */
  tick?: (seconds: number) => void;
  cleanup?: () => void;
}

interface RendererCase {
  id: string;
  /** Prepares the environment the renderer needs (fakes) and loads it. */
  setup?: () => Promise<Harness>;
}

const RENDERERS: RendererCase[] = [
  { id: 'monogram' },
  {
    id: 'astro3d',
    setup: async () => {
      const fake = installFakeWebgl();
      resetAtlasRendererForTests();
      await avatarRendererSlot('astro3d').slot.promise;
      return {
        tick: seconds => {
          fake.setVisible([...document.querySelectorAll('canvas')], true);
          fake.run(seconds);
        },
        cleanup: () => { resetAtlasRendererForTests(); fake.restore(); },
      };
    },
  },
];

let host: HTMLDivElement;
let root: Root;
let harness: Harness = {};

function setReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduce && query.includes('reduce'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

async function show(id: string, state: AvatarState, opts: { name?: string; size?: number; still?: boolean } = {}) {
  await act(async () => {
    root.render(
      <AvatarConfigProvider renderer={id}>
        <AgentAvatar identity={{ name: opts.name ?? 'Kit' }} state={state} size={opts.size ?? 32} still={opts.still} />
      </AvatarConfigProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  const wrapper = host.querySelector<HTMLElement>('[role="img"]')!;
  return { wrapper, inner: wrapper.firstElementChild as HTMLElement };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setReducedMotion(false);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  harness.cleanup?.();
  harness = {};
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(RENDERERS)('renderer contract: $id', ({ id, setup }) => {
  beforeEach(async () => { harness = (await setup?.()) ?? {}; });

  it('is drawn by the renderer the config picked', async () => {
    const { wrapper } = await show(id, 'working');
    expect(wrapper.dataset.avatarRenderer).toBe(id);
  });

  it('labels the avatar with the name and state, and hides its drawing from assistive tech', async () => {
    const { wrapper, inner } = await show(id, 'needs');
    expect(wrapper.getAttribute('aria-label')).toBe('Kit, needs you');
    expect(inner.getAttribute('aria-hidden')).toBe('true');
  });

  it('draws at the size asked for', async () => {
    const { wrapper } = await show(id, 'done', { size: 48 });
    expect(wrapper.style.width).toBe('48px');
    expect(wrapper.style.height).toBe('48px');
  });

  it('gives a name the same look every time, and different names different looks', async () => {
    const first = (await show(id, 'working', { name: 'Kit' })).inner.dataset.avatarLook;
    act(() => root.unmount());
    root = createRoot(host);
    const again = (await show(id, 'working', { name: 'Kit' })).inner.dataset.avatarLook;
    expect(first).toBeTruthy();
    expect(again).toBe(first);
    const looks = new Set<string>();
    for (let i = 0; i < 12; i++) looks.add((await show(id, 'working', { name: `agent ${i}` })).inner.dataset.avatarLook!);
    expect(looks.size).toBeGreaterThan(6);
  });

  it.each(AVATAR_STATES)('shows the %s state', async state => {
    const { wrapper, inner } = await show(id, state);
    expect(wrapper.dataset.state).toBe(state);
    expect(inner.dataset.avatarState).toBe(state);
  });

  it('follows a state change', async () => {
    await show(id, 'working');
    const { wrapper, inner } = await show(id, 'error');
    expect(wrapper.getAttribute('aria-label')).toBe('Kit, error');
    expect(inner.dataset.avatarState).toBe('error');
  });

  it('holds still under reduced motion: no animation, no frames after the first', async () => {
    setReducedMotion(true);
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    for (const state of AVATAR_STATES) {
      const { inner } = await show(id, state);
      expect(inner.dataset.avatarAnimating).toBe('false');
    }
    act(() => harness.tick?.(0.2)); // the first frame
    const afterMount = raf.mock.calls.length;
    act(() => harness.tick?.(3));
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(raf.mock.calls.length).toBe(afterMount);
  });

  it('holds still when asked for a still, whatever the motion setting', async () => {
    const { inner } = await show(id, 'working', { still: true });
    expect(inner.dataset.avatarAnimating).toBe('false');
  });

  it('cleans up on unmount: its DOM goes, and it asks for no more frames', async () => {
    await show(id, 'working');
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    act(() => root.unmount());
    const atUnmount = raf.mock.calls.length;
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(host.childElementCount).toBe(0);
    expect(raf.mock.calls.length).toBe(atUnmount);
    root = createRoot(host);
  });
});
