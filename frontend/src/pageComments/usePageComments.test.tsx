// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageThreadView } from '../services/api';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  reply: vi.fn(),
  resolve: vi.fn(),
  reopen: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('../services/api', () => ({
  pageCommentsApi: { list: mocks.list, add: mocks.add, reply: mocks.reply, resolve: mocks.resolve, reopen: mocks.reopen, remove: mocks.remove },
}));

import { pageCommentEvents } from './commentEvents';
import { usePageComments } from './usePageComments';

type Hook = ReturnType<typeof usePageComments>;
const who = (name: string) => ({ userId: name, name });
const thread = (id: string, o: Partial<PageThreadView> = {}): PageThreadView => ({
  id, path: 'plan.html', anchor: { v: 1, id }, author: who('Sam Chen'), body: `${id} body`,
  createdAt: new Date().toISOString(), canRemove: true, resolved: null, replies: [], ...o,
});
const refused = (error: string) => ({ response: { data: { error } } });

let host: HTMLDivElement;
let root: Root;
let c: Hook;
function Probe() { c = usePageComments('plans', 'plan.html'); return null; }

async function mount() {
  await act(async () => { root.render(<Probe />); });
  await act(async () => { await Promise.resolve(); });
}
/** Another person's write arrives as a live frame: the list is read again. */
async function liveFrame() {
  await act(async () => {
    pageCommentEvents.publish({ type: 'page-comment', space: 'plans', path: 'plan.html', kind: 'add', thread: 'b' });
    await new Promise(r => setTimeout(r, 200));
  });
}

beforeEach(() => {
  for (const k of ['list', 'add', 'reply', 'resolve', 'reopen', 'remove'] as const) mocks[k].mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('usePageComments errors (Bugbot, #2346)', () => {
  it('keeps the reason a post was refused through a live refetch and a reply elsewhere', async () => {
    mocks.list.mockResolvedValue({ threads: [thread('a')], canComment: true, canModerate: false });
    await mount();
    mocks.add.mockRejectedValue(refused('A comment is at most 4000 characters'));
    await act(async () => { await c.add({ v: 1, id: 'x' }, 'too long'); });
    expect(c.error).toBe('A comment is at most 4000 characters');

    // Someone else's thread comes: the list is read again and the composer's reason stays.
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b')], canComment: true, canModerate: false });
    await liveFrame();
    expect(c.threads.map(t => t.id)).toEqual(['a', 'b']);
    expect(c.error).toBe('A comment is at most 4000 characters');

    // A reply on another thread goes through: still the post's reason.
    mocks.reply.mockResolvedValue({ thread: thread('a', { replies: [{ id: 'r1', author: who('Jo'), body: 'yes', createdAt: new Date().toISOString(), canRemove: true }] }) });
    await act(async () => { await c.reply('a', 'yes'); });
    expect(c.error).toBe('A comment is at most 4000 characters');

    // The post itself, tried again, goes through: its reason goes.
    mocks.add.mockResolvedValue({ thread: thread('x') });
    await act(async () => { await c.add({ v: 1, id: 'x' }, 'short'); });
    expect(c.error).toBeNull();
  });

  it('clears a failed read on the next good one, and a failed change on that kind\'s next success', async () => {
    mocks.list.mockRejectedValueOnce(refused('Could not reach the space'));
    mocks.list.mockResolvedValue({ threads: [thread('a')], canComment: true, canModerate: false });
    await mount();
    expect(c.error).toBe('Could not reach the space');
    await liveFrame();
    expect(c.error).toBeNull();

    mocks.resolve.mockRejectedValue(refused('That thread is gone'));
    await act(async () => { await c.setResolved('a', true); });
    expect(c.error).toBe('That thread is gone');
    // A read doesn't answer for a change that failed.
    await liveFrame();
    expect(c.error).toBe('That thread is gone');
    mocks.reply.mockResolvedValue({ thread: thread('a') });
    await act(async () => { await c.reply('a', 'ok'); });
    expect(c.error).toBeNull();
  });

  it('drops a removed comment at once, so a read that fails after it can\'t leave it showing (Bugbot)', async () => {
    const r1 = { id: 'r1', author: who('Jo'), body: 'yes', createdAt: new Date().toISOString(), canRemove: true };
    mocks.list.mockResolvedValue({ threads: [thread('a', { replies: [r1] }), thread('b')], canComment: true, canModerate: false });
    await mount();
    mocks.remove.mockResolvedValue({ ok: true, removed: 1 });
    mocks.list.mockRejectedValue(refused('Could not reach the space'));
    // A reply, then a whole thread: each is gone though the read after it failed.
    await act(async () => { await c.remove('r1'); });
    expect(c.threads.map(t => [t.id, t.replies.length])).toEqual([['a', 0], ['b', 0]]);
    await act(async () => { await c.remove('b'); });
    expect(c.threads.map(t => t.id)).toEqual(['a']);
    expect(c.error).toBe('Could not reach the space');
  });
});

describe('usePageComments across a file change (Bugbot, #2804)', () => {
  let shownPath = 'plan.html';
  function Switching() { c = usePageComments('plans', shownPath); return null; }

  it("never lets the last file's reads or writes cancel or fill the next file's list", async () => {
    mocks.list.mockResolvedValueOnce({ threads: [thread('a')], canComment: true, canModerate: false });
    shownPath = 'plan.html';
    await act(async () => { root.render(<Switching />); });
    await act(async () => { await Promise.resolve(); });
    const old = c;
    let answer: (v: unknown) => void = () => {};
    mocks.list.mockReturnValueOnce(new Promise(r => { answer = r; }));
    shownPath = 'next.html';
    await act(async () => { root.render(<Switching />); });
    expect(c.threads).toEqual([]);
    // A follow-up read the last file asked for, and its write answering now: neither touches next.html.
    mocks.add.mockResolvedValueOnce({ thread: thread('late') });
    await act(async () => { void old.reload(); await old.add({ v: 1, id: 'x' }, 'late'); });
    await act(async () => { answer({ threads: [thread('n', { path: 'next.html' })], canComment: true, canModerate: false }); });
    await act(async () => { await Promise.resolve(); });
    expect(c.threads.map(t => t.id)).toEqual(['n']);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});
