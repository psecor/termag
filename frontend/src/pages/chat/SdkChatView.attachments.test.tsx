// @vitest-environment jsdom
// A message's attachments on a phone (pages/chat/chat.css): an image-only message has no bubble, so it is a
// standalone preview whose stamp drops into a reserved strip below it, while a captioned attachment keeps a text
// bubble the stamp sits beside — and the row is then narrow enough that the preview must be cappable to it. jsdom
// lays nothing out (and cannot evaluate :has()), so these pin the DOM structure those phone rules key on.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatItem } from '../../chat/sdkChat';
import { withTextFiles } from '../../chat/chatTextFiles';
import { ItemView } from './SdkChatView';

type UserItem = Extract<ChatItem, { kind: 'user' }>;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (item: UserItem) => act(() => root.render(<ItemView item={item} projectId="p1" workstream="main" />));
const user = (over: Partial<UserItem> = {}): UserItem => ({
  kind: 'user', key: 'u1', text: 'a caption', at: '2026-11-24T01:00:00Z',
  images: [{ mediaType: 'image/png', src: 'blob:one' }],
  ...over,
});
const row = () => host.querySelector('.sdk-user')!;
const twoImages = [{ mediaType: 'image/png', src: 'blob:one' }, { mediaType: 'image/png', src: 'blob:two' }];

describe('a captioned attachment in the transcript', () => {
  it('is the preview and its bubble as siblings in one row, so the phone rule sizes it to the beside-stamp row', () => {
    render(user());
    expect(row().querySelector(':scope > .sdk-images')).not.toBeNull();
    expect(row().querySelector(':scope > .sdk-user-bubble')?.textContent).toBe('a caption');
    // The plain .sdk-image the phone cap reaches (not a stack, where the box is capped instead).
    expect(row().querySelector(':scope > .sdk-images:not(.sdk-image-stack) > .sdk-image > img')).not.toBeNull();
  });

  it('is a file chip as a sibling of a bubble when the attachment is a document', () => {
    render(user({ images: [], text: withTextFiles('the minutes', [{ name: 'notes.txt', text: 'hi' }]) }));
    expect(row().querySelector(':scope > .sdk-files > .sdk-file')).not.toBeNull();
    expect(row().querySelector(':scope > .sdk-user-bubble')).not.toBeNull();
  });

  it('is a standalone preview with no bubble when the message has no caption', () => {
    render(user({ text: '' }));
    expect(row().querySelector(':scope > .sdk-images')).not.toBeNull();
    expect(row().querySelector(':scope > .sdk-user-bubble')).toBeNull();
  });

  // A stack's cards are absolute (chat.css .sdk-image-stack .sdk-image): they give the box no intrinsic width, so the
  // stack must keep a definite one (176 px, capped by max-width) or the row collapses to its margins and the cards
  // cover a caption. jsdom measures nothing; this pins that the row holds a definite-width stack element either way.
  it('keeps a two-image stack as a definite-box child of an image-only row, not a zero-width one', () => {
    render(user({ text: '', images: twoImages }));
    const stack = row().querySelector(':scope > .sdk-images.sdk-image-stack')!;
    expect(stack).not.toBeNull();
    expect(stack.querySelectorAll(':scope > .sdk-image[data-layer]')).toHaveLength(2);
    expect(row().querySelector(':scope > .sdk-user-bubble')).toBeNull();
  });

  it('keeps a two-image stack beside a short caption rather than over it', () => {
    render(user({ text: 'ok', images: twoImages }));
    expect(row().querySelector(':scope > .sdk-images.sdk-image-stack')).not.toBeNull();
    expect(row().querySelector(':scope > .sdk-user-bubble')?.textContent).toBe('ok');
  });
});
