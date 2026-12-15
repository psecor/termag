// @vitest-environment jsdom
// Multiplayer chat's avatar (PersonAv, ChatPeople.tsx): the person's Slack photo through PersonAvatar, with their
// initials on their hue until it loads or when they have none, and the here-now dot either way.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => key === actual.FLAGS.slackPhotos ? true : fallback };
});

import { PersonAv } from './ChatPeople';
import { resetPhotos } from '../../components/PersonAvatar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
const image = () => new Response(new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), { status: 200 });
const noPhoto = () => new Response(JSON.stringify({ code: 'no_photo' }), { status: 404, headers: { 'cache-control': 'private, max-age=3600' } });

beforeEach(() => {
  resetPhotos();
  fetchMock = vi.fn(async () => image());
  vi.stubGlobal('fetch', fetchMock);
  URL.createObjectURL = vi.fn(() => 'blob:photo');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = async (node: React.ReactNode) => {
  await act(async () => root.render(node));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
};

describe('PersonAv', () => {
  it("draws the person's photo inside their ring, with the here-now dot", async () => {
    await render(<PersonAv userId="u1" name="Jo Avery" size="medium" here />);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/users/u1/photo');
    const ring = host.querySelector('.mpc-av')!;
    expect(ring.getAttribute('data-size')).toBe('medium');
    const img = ring.querySelector('img.mpc-av-face')!;
    expect(img.getAttribute('src')).toBe('blob:photo');
    expect(ring.querySelector('.mpc-av-here')).not.toBeNull();
    expect(ring.textContent).toBe('');
  });

  it('keeps their initials on their hue when they have no photo', async () => {
    fetchMock.mockImplementation(async () => noPhoto());
    await render(<PersonAv userId="u2" name="Ada Lovelace" />);
    const ring = host.querySelector<HTMLElement>('.mpc-av')!;
    expect(ring.querySelector('img')).toBeNull();
    expect(ring.textContent).toBe('AL');
    expect(ring.style.getPropertyValue('--mpc-hue')).not.toBe('');
    expect(ring.querySelector('.mpc-av-here')).toBeNull();
  });
});
