// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../flags', () => ({ FLAGS: { slackPhotos: 'slack-photos-enabled' }, useFlag: () => flag.on }));

import { PersonAvatar, resetPhotos } from './PersonAvatar';
import { EDGE_SIGNED_OUT_KEY, markEdgeSignedIn, markEdgeSignedOut, edgeCheckpoint } from '../utils/edgeSession';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PHOTO = '/termag/api/users/u1/photo';
let root: Root;
let el: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;

const image = () => new Response(new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), { status: 200 });
const noPhoto = () => new Response(JSON.stringify({ code: 'no_photo' }), { status: 404, headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=3600' } });

beforeEach(() => {
  flag.on = true;
  resetPhotos();
  localStorage.removeItem(EDGE_SIGNED_OUT_KEY);
  fetchMock = vi.fn(async () => image());
  vi.stubGlobal('fetch', fetchMock);
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:photo-${++n}`);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});

afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(EDGE_SIGNED_OUT_KEY);
});

const render = async (node: React.ReactNode) => { await act(async () => root.render(node)); };
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

describe('PersonAvatar', () => {
  it('draws initials until the photo is read, then the photo from a local URL, in the same size', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(r => { answer = r; }));
    await render(<PersonAvatar userId="u1" initials="AL" size="small" className="chat-account-avatar" />);
    expect(el.querySelector('svg')?.textContent).toBe('AL');
    expect(fetchMock).toHaveBeenCalledWith(PHOTO, { credentials: 'same-origin', redirect: 'manual' });
    await act(async () => answer(image()));
    await settle();
    const img = el.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('blob:photo-1');
    expect(img.className).toContain('chat-account-avatar');
    expect(img.className).toContain('person-avatar-photo');
    expect(img.getAttribute('aria-hidden')).toBe('true');
    expect(img.getAttribute('alt')).toBe('');
  });

  it('keeps initials when there is no photo', async () => {
    fetchMock.mockImplementation(async () => noPhoto());
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    expect(el.querySelector('svg')?.textContent).toBe('AL');
    expect(el.querySelector('img')).toBeNull();
  });

  it('asks for nothing with the flag off, or without a user id', async () => {
    flag.on = false;
    await render(<PersonAvatar userId="u1" initials="AL" />);
    flag.on = true;
    await render(<><PersonAvatar userId="u1" initials="AL" /><PersonAvatar userId={null} initials="IN" /></>);
    await settle();
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([PHOTO]);
  });

  it('the plain look is the caller\'s own span, and its photo takes the same class', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(r => { answer = r; }));
    await render(<PersonAvatar userId="u2" look="plain" className="chat-share-avatar" initials="GU" />);
    const span = el.querySelector('span.chat-share-avatar')!;
    expect(span.textContent).toBe('GU');
    expect(span.getAttribute('aria-hidden')).toBe('true');
    await act(async () => answer(image()));
    await settle();
    expect(el.querySelector('img.chat-share-avatar.person-avatar-photo')).not.toBeNull();
  });

  it('remembers a photo, so a remount draws it at once and asks once', async () => {
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    await render(<div key="again"><PersonAvatar userId="u1" initials="AL" /></div>);
    expect(el.querySelector('img')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('puts the initials back when the browser can\'t draw the bytes, and remembers that', async () => {
    URL.revokeObjectURL = vi.fn();
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    await act(async () => { el.querySelector('img')!.dispatchEvent(new Event('error')); });
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('svg')?.textContent).toBe('AL');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:photo-1');
    await render(<div key="again"><PersonAvatar userId="u1" initials="AL" /></div>);
    await settle();
    expect(el.querySelector('img')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while signed out at the edge, and asks once a sign-in clears the mark', async () => {
    markEdgeSignedOut();
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.querySelector('svg')?.textContent).toBe('AL');
    await act(async () => markEdgeSignedIn(edgeCheckpoint()));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(el.querySelector('img')).not.toBeNull();
  });

  it('an expired session\'s redirect marks every tab signed out, so no other avatar sends, and a sign-in brings the photo', async () => {
    fetchMock.mockImplementationOnce(async () => ({ type: 'opaqueredirect', status: 0, ok: false }) as Response);
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    expect(el.querySelector('img')).toBeNull();
    expect(localStorage.getItem(EDGE_SIGNED_OUT_KEY)).not.toBeNull();
    await render(<><PersonAvatar userId="u1" initials="AL" /><PersonAvatar userId="u2" initials="GU" /></>);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => markEdgeSignedIn(edgeCheckpoint()));
    await settle();
    expect(fetchMock.mock.calls.map(c => c[0]).sort()).toEqual([PHOTO, PHOTO, '/termag/api/users/u2/photo'].sort());
    expect(el.querySelectorAll('img')).toHaveLength(2);
  });

  it('remembers only a real no_photo: a failure that may clear is asked again by the next avatar', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('busy', { status: 503 }));
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: 'slack_photos_disabled' }), { status: 404 }));
    fetchMock.mockImplementationOnce(async () => { throw new TypeError('network'); });
    // The route's no_photo for an image it can't read right now, or a dead CDN URL it just dropped.
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: 'no_photo' }), { status: 404, headers: { 'cache-control': 'no-store' } }));
    for (const key of ['a', 'b', 'c', 'e']) {
      await render(<div key={key}><PersonAvatar userId="u1" initials="AL" /></div>);
      await settle();
      expect(el.querySelector('img')).toBeNull();
    }
    await render(<div key="d"><PersonAvatar userId="u1" initials="AL" /></div>);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(el.querySelector('img')).not.toBeNull();
  });

  it('an avatar still mounted after a failed read draws the photo a later avatar reads', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: 'no_photo' }), { status: 404, headers: { 'cache-control': 'no-store' } }));
    const Two = ({ second }: { second: boolean }) => (
      <>
        <PersonAvatar userId="u1" initials="AL" className="first" />
        {second && <PersonAvatar userId="u1" initials="AL" className="second" />}
      </>
    );
    await render(<Two second={false} />);
    await settle();
    expect(el.querySelector('img')).toBeNull();
    await render(<Two second />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(el.querySelector('img.first')).not.toBeNull();
    expect(el.querySelector('img.second')).not.toBeNull();
  });

  it('remembers a no_photo the route lets be kept, and asks no more', async () => {
    fetchMock.mockImplementation(async () => noPhoto());
    await render(<PersonAvatar userId="u1" initials="AL" />);
    await settle();
    await render(<div key="again"><PersonAvatar userId="u1" initials="AL" /></div>);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(el.querySelector('img')).toBeNull();
  });

  it('reads a GitHub login\'s photo where that is all the place knows, and prefers a user id', async () => {
    await render(<PersonAvatar githubLogin="Ada-Lovelace" look="plain" className="rv-comment-av" initials="AL" />);
    await settle();
    expect(fetchMock).toHaveBeenCalledWith('/termag/api/users/github/Ada-Lovelace/photo', { credentials: 'same-origin', redirect: 'manual' });
    expect(el.querySelector('img')?.className).toContain('rv-comment-av');
    await render(<PersonAvatar userId="u1" githubLogin="ada-lovelace" look="plain" initials="AL" />);
    await settle();
    expect(fetchMock).toHaveBeenLastCalledWith(PHOTO, { credentials: 'same-origin', redirect: 'manual' });
  });

  it('asks nothing for a bot or what isn\'t a GitHub login, and keeps the initials', async () => {
    for (const login of ['cursor[bot]', '../x', '']) {
      await render(<PersonAvatar githubLogin={login} look="plain" initials="CU" />);
      await settle();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.textContent).toBe('CU');
  });
});
