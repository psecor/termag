// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentAvatar, AvatarConfigProvider, type AvatarMotion } from './index';
import { registerAvatarRenderer } from './registry';
import type { AvatarRenderer, AvatarRenderProps } from './types';

let host: HTMLDivElement;
let root: Root;
const undo: Array<() => void> = [];
const seen: AvatarRenderProps[] = [];

function Probe(props: AvatarRenderProps) {
  seen.push(props);
  return <span aria-hidden="true" data-probe="yes" />;
}
const probe: AvatarRenderer = { Component: Probe };

async function show(renderer: string, motion?: AvatarMotion) {
  await act(async () => {
    root.render(
      <AvatarConfigProvider renderer={renderer} motion={motion}>
        <AgentAvatar identity={{ name: 'Kit' }} state="working" />
      </AvatarConfigProvider>,
    );
  });
}
const drawnBy = () => host.querySelector<HTMLElement>('[role="img"]')!.dataset.avatarRenderer;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  seen.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  while (undo.length) undo.pop()!();
  vi.unstubAllGlobals();
});

describe('AgentAvatar', () => {
  it('uses the monogram without a config, and for an id nobody registered', async () => {
    await act(async () => root.render(<AgentAvatar identity={{ name: 'Kit' }} state="done" />));
    expect(drawnBy()).toBe('monogram');
    await show('no-such-renderer');
    expect(drawnBy()).toBe('monogram');
  });

  it('shows the monogram while a lazy renderer loads, then switches to it', async () => {
    let resolve!: (r: AvatarRenderer) => void;
    undo.push(registerAvatarRenderer({ id: 'lazy', load: () => new Promise(r => { resolve = r; }) }));
    await show('lazy');
    expect(drawnBy()).toBe('monogram');
    await act(async () => { resolve(probe); await Promise.resolve(); });
    expect(drawnBy()).toBe('lazy');
    expect(host.querySelector('[data-probe]')).not.toBeNull();
  });

  it('loads a renderer once, however many avatars use it', async () => {
    const load = vi.fn(() => probe);
    undo.push(registerAvatarRenderer({ id: 'counted', load }));
    await act(async () => {
      root.render(
        <AvatarConfigProvider renderer="counted">
          {Array.from({ length: 5 }, (_, i) => <AgentAvatar key={i} identity={{ name: `a${i}` }} state="working" />)}
        </AvatarConfigProvider>,
      );
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('falls back to the monogram when a renderer fails to load or throws', async () => {
    undo.push(registerAvatarRenderer({ id: 'rejects', load: () => Promise.reject(new Error('chunk failed')) }));
    undo.push(registerAvatarRenderer({ id: 'throws', load: () => { throw new Error('boom'); } }));
    await show('rejects');
    await act(async () => { await Promise.resolve(); });
    expect(drawnBy()).toBe('monogram');
    await show('throws');
    expect(drawnBy()).toBe('monogram');
  });

  it('falls back to the monogram where the renderer says this browser cannot draw it', async () => {
    undo.push(registerAvatarRenderer({ id: 'unsupported', load: () => ({ ...probe, supported: () => false }) }));
    await show('unsupported');
    expect(drawnBy()).toBe('monogram');
  });

  it('tells the renderer full motion by default, and reduced under the OS preference or the config', async () => {
    undo.push(registerAvatarRenderer({ id: 'probe', load: () => probe }));
    await show('probe');
    expect(seen.at(-1)).toMatchObject({ motion: 'full', still: false, size: 32, state: 'working' });
    await show('probe', 'reduced');
    expect(seen.at(-1)!.motion).toBe('reduced');
    act(() => root.unmount());
    root = createRoot(host);
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} }));
    await show('probe');
    expect(seen.at(-1)!.motion).toBe('reduced');
  });
});
