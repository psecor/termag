// @vitest-environment jsdom
// A reply's file chips in the transcript (7/7, SdkChatView.tsx TranscriptGroup): one list for the whole reply,
// its text blocks before and after its tool runs together, and outside its quotable text (Devin, #2815).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key === actual.FLAGS.pageComments ? true : fallback) };
});
vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  pageCommentsApi: { list: mocks.list },
}));
vi.mock('./chatChrome', async importOriginal => ({
  ...(await importOriginal<typeof import('./chatChrome')>()),
  useChatChrome: () => ({ sidePanel: { open: false, toggle: () => {}, place: 'chat:p1:main', showFile: () => {} } }),
}));
vi.mock('./simpleData', async importOriginal => ({
  ...(await importOriginal<typeof import('./simpleData')>()),
  useSimpleDataIfAny: () => ({ items: { openInPanel: () => 'tab', pick: () => 'tab' }, activeTab: null }),
}));

import { QUOTE_KEY_ATTR } from '../../chat/quoteReply';
import { FollowBottomContext } from '../../chat/useFollowBottom';
import type { ChatGroup, ChatItem } from '../../chat/sdkChat';
import { resetFileChipCounts } from './ReplyFileChips';
import { TranscriptGroup } from './SdkChatView';

const at = (n: string) => `${window.location.origin}${import.meta.env.BASE_URL}files/docs/${n}.html`;
const text = (key: string, t: string, streaming = false): ChatItem => ({ kind: 'text', key, text: t, streaming });
const tool = (key: string): ChatItem => ({ kind: 'tool', key, id: key, name: 'Read', input: { file_path: 'a' }, status: 'done' } as unknown as ChatItem);

let root: Root;
let host: HTMLDivElement;
// The transcript's scroller, as a browser lays it out: 1000 px of content in a 400 px box, scrolled to `top`.
let scroll = { top: 0 };
async function render(items: ChatItem[], open = false, top = 0, stay: (() => void) | null = null) {
  host = document.createElement('div');
  host.style.overflowY = 'auto';
  scroll = { top };
  Object.defineProperty(host, 'scrollHeight', { configurable: true, get: () => 1000 });
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(host, 'scrollTop', { configurable: true, get: () => scroll.top, set: (v: number) => { scroll.top = v; } });
  document.body.appendChild(host);
  root = createRoot(host);
  const group: ChatGroup = { kind: 'reply', key: 'r1', userKey: null, items };
  await act(async () => { root.render(
    <MemoryRouter><FollowBottomContext.Provider value={stay}>
      <TranscriptGroup group={group} projectId="p1" workstream="main" cost={undefined} open={open} />
    </FollowBottomContext.Provider></MemoryRouter>,
  ); });
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}
const chipPaths = () => [...host.querySelectorAll<HTMLElement>('.chat-file-chip')].map(c => c.dataset.path);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetFileChipCounts();
  mocks.list.mockReset();
  mocks.list.mockResolvedValue({ threads: [{ id: 'a', resolved: null, replies: [] }], canComment: true, canModerate: false });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('a reply\'s file chips in the transcript (7/7)', () => {
  it('lists each page once for the whole reply, at most three, outside its quotable text (Devin, #2815)', async () => {
    await render([text('t1', `See ${at('a')} and ${at('b')}.`), tool('x1'), text('t2', `Then ${at('a')}, ${at('c')} and ${at('d')}.`)]);
    expect(host.querySelectorAll('.chat-file-chips')).toHaveLength(1);
    expect(chipPaths()).toEqual(['a.html', 'b.html', 'c.html']);
    expect(host.querySelector(`.chat-file-chips`)!.closest(`[${QUOTE_KEY_ATTR}]`)).toBeNull();
  });

  it('asks the transcript to keep its follower at the bottom when the chips come (Bugbot, #2815)', async () => {
    const stay = vi.fn();
    await render([text('t1', `See ${at('a')}.`)], false, 600, stay);
    expect(chipPaths()).toEqual(['a.html']);
    expect(stay).toHaveBeenCalledTimes(1);
  });

  it('scrolls nothing in a transcript that doesn\'t follow its bottom (a saved one while its box wakes; Devin, Bugbot, #2815)', async () => {
    await render([text('t1', `See ${at('a')}.`)], false, 590);
    expect(chipPaths()).toEqual(['a.html']);
    expect(scroll.top).toBe(590);
  });

  it('waits for the reply to finish', async () => {
    await render([text('t1', `See ${at('a')}.`)], true);
    expect(host.querySelector('.chat-file-chips')).toBeNull();
  });
});
