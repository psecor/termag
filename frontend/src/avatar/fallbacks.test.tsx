// @vitest-environment jsdom
// What a page gets where it can't have the 3D heads: no WebGL2 shows the
// monogram, and a still image always comes back, from the 3D renderer when it
// can draw here and as the monogram's SVG when it can't.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeWebgl, type FakeWebgl } from '../test/fakeWebgl';
import { resetAtlasRendererForTests } from './astro3d/renderer';
import { AgentAvatar, AvatarConfigProvider, avatarStill } from './index';
import { avatarRendererSlot } from './registry';
import { monogramSvg } from './monogram/still';

let fake: FakeWebgl;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fake = installFakeWebgl();
  resetAtlasRendererForTests();
  await avatarRendererSlot('astro3d').slot.promise;
});

afterEach(() => {
  resetAtlasRendererForTests();
  fake.restore();
});

describe('without WebGL2', () => {
  it('a page set to the 3D heads shows monograms', async () => {
    fake.failContexts();
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(
      <AvatarConfigProvider renderer="astro3d"><AgentAvatar identity={{ name: 'Kit' }} state="working" /></AvatarConfigProvider>,
    ));
    expect(host.querySelector<HTMLElement>('[role="img"]')!.dataset.avatarRenderer).toBe('monogram');
    act(() => root.unmount());
  });

  it('a still comes back as the monogram SVG', async () => {
    fake.failContexts();
    const still = await avatarStill({ identity: { name: 'Kit' }, state: 'needs', size: 64 }, 'astro3d');
    expect(still).toMatch(/^data:image\/svg\+xml/);
  });
});

describe('avatarStill', () => {
  it('draws the 3D head when it can', async () => {
    expect(await avatarStill({ identity: { name: 'Kit' }, state: 'done', size: 64 }, 'astro3d')).toMatch(/^data:image\/png/);
  });

  it('gives the monogram by default, and for an unknown renderer', async () => {
    expect(await avatarStill({ identity: { name: 'Kit' }, state: 'done', size: 64 })).toMatch(/^data:image\/svg\+xml/);
    expect(await avatarStill({ identity: { name: 'Kit' }, state: 'done', size: 64 }, 'nope')).toMatch(/^data:image\/svg\+xml/);
  });

  it('makes a valid SVG with the initials escaped and the state ring drawn', () => {
    const svg = monogramSvg({ identity: { name: '<b>& co' }, state: 'working', size: 48 });
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelector('text')!.textContent).toBe('<C');
    expect(doc.querySelector('circle')!.getAttribute('stroke-dasharray')).toBeTruthy();
  });
});
