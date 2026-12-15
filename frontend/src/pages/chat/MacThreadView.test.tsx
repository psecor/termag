// @vitest-environment jsdom
// One Mac-only thread's view (pages/chat/MacThreadView.tsx): kept out of session replays,
// and one view per thread, so a draft typed for one is never sent to the next.
import React, { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ read: vi.fn(), reply: vi.fn(), takeBack: vi.fn() }));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, desktopThreadsApi: { ...actual.desktopThreadsApi, ...api } };
});
// Back and Forward read the chrome this file mocks without useChatChrome; they have tests of their own.
vi.mock('./ChatNavButtons', () => ({ ChatNavButtons: () => null }));
vi.mock('./chatChrome', () => ({ ChatHistoryButton: () => null }));
vi.mock('./SdkChatView', () => ({ ItemView: ({ item }: { item: { kind: string; text?: string } }) => <div className="item">{item.text}</div> }));

const { MacThreadRoute } = await import('./MacThreadView');

const read = (id: string) => ({
  thread: { id, title: `Thread ${id}`, status: 'idle', projectName: 'web', threadUpdatedAt: 'x', waiting: 0, device: { id: 'd1', name: 'MacBook Pro', lastSeenAt: 'x', awake: false } },
  entries: [{ type: 'user', message: { role: 'user', content: `hello ${id}` } }], truncated: false, replies: [],
});

let go: (to: string) => void = () => {};
function Nav() { const n = useNavigate(); go = n; return null; }

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); api.read.mockImplementation(async (id: string) => read(id)); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

describe('MacThreadView', () => {
  it('keeps the transcript and the reply box out of session replays', async () => {
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    expect(host.querySelector('.mt-transcript')?.classList.contains('replay-block')).toBe(true);
    expect(host.querySelector('.mt-composer')?.classList.contains('replay-block')).toBe(true);
    expect(host.textContent).toContain('hello a1');
  });

  it("starts each thread with an empty reply box: a draft for one never goes to the next (Devin, Bugbot)", async () => {
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Nav /><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    const box = () => host.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(box(), 'Review my local changes');
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(box().value).toBe('Review my local changes');
    await act(async () => { go('/mac/b1'); });
    await flush();
    expect(host.textContent).toContain('hello b1');
    expect(box().value).toBe('');
  });

  it('shows the thread under StrictMode, which runs its effects twice (Devin)', async () => {
    await act(async () => { root.render(<StrictMode><MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter></StrictMode>); });
    await flush();
    expect(host.textContent).toContain('hello a1');
  });

  it("says why a read failed, with a retry, instead of loading forever (Bugbot)", async () => {
    api.read.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't read this thread");
    const retry = [...host.querySelectorAll('button')].find(b => b.textContent === 'Try again')!;
    await act(async () => { retry.click(); });
    await flush();
    expect(host.textContent).toContain('hello a1');
  });

  it("shows a sent reply at once, even when the refresh after it fails (Bugbot)", async () => {
    api.reply.mockResolvedValue({ id: 'r1', text: 'Open a PR', createdAt: 'x', state: 'waiting', error: null });
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    api.read.mockRejectedValue(new Error('Network Error'));
    const box = host.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(box, 'Open a PR');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (host.querySelector('form') as HTMLFormElement).requestSubmit(); });
    await flush();
    expect(host.textContent).toContain('Open a PR');
    expect(host.textContent).toContain("Waiting for MacBook Pro: it's asleep or offline");
    expect(host.textContent).toContain("Couldn't refresh this thread");
  });

  it("takes a taken-back reply off the screen at once, even when the refresh after it fails, and says why one couldn't be (Bugbot)", async () => {
    api.read.mockImplementation(async (id: string) => ({ ...read(id), replies: [
      { id: 'r1', text: 'Open a PR', createdAt: 'x', state: 'waiting', error: null },
      { id: 'r2', text: 'Run the tests', createdAt: 'x', state: 'waiting', error: null },
    ] }));
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    api.read.mockRejectedValue(new Error('Network Error'));
    api.takeBack.mockResolvedValueOnce(undefined);
    const takeBack = () => [...host.querySelectorAll('button')].filter(b => b.textContent === 'Take back');
    await act(async () => { takeBack()[0]!.click(); });
    await flush();
    expect(host.textContent).not.toContain('Open a PR');
    expect(host.textContent).toContain('Run the tests');
    api.takeBack.mockRejectedValueOnce(Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status: 409, data: { error: 'MacBook Pro already took it' } } }));
    await act(async () => { takeBack()[0]!.click(); });
    await flush();
    expect(host.querySelector('.mt-error[role="alert"]')?.textContent).toBe('MacBook Pro already took it');
  });

  it("stops asking once the thread is gone (Bugbot)", async () => {
    vi.useFakeTimers();
    try {
      api.read.mockImplementation(async (id: string) => ({ ...read(id), replies: [{ id: 'r1', text: 'Open a PR', createdAt: 'x', state: 'waiting', error: null }] }));
      await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
      await flush();
      api.read.mockRejectedValue(Object.assign(new Error('Not found'), { isAxiosError: true, response: { status: 404, data: {} } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flush();
      expect(host.textContent).toContain("This thread isn't here any more");
      const asked = api.read.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(api.read.mock.calls.length).toBe(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows a turn that grows in place while it's read at the bottom (Bugbot)", async () => {
    vi.useFakeTimers();
    try {
      const turn = (text: string) => ({ ...read('a1'), thread: { ...read('a1').thread, status: 'working' }, entries: [
        { type: 'user', message: { role: 'user', content: 'hello a1' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
      ] });
      api.read.mockResolvedValue(turn('Looking'));
      await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
      await flush();
      const el = host.querySelector('.mt-transcript') as HTMLDivElement;
      let height = 400;
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height });
      el.scrollTop = 0;
      height = 900;
      api.read.mockResolvedValue(turn('Looking at the failing test, then the fix'));
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flush();
      expect(el.scrollTop).toBe(900);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a reply back with one press: a second press while it's under way sends nothing (Bugbot)", async () => {
    api.read.mockImplementation(async (id: string) => ({ ...read(id), replies: [{ id: 'r1', text: 'Open a PR', createdAt: 'x', state: 'waiting', error: null }] }));
    await act(async () => { root.render(<MemoryRouter initialEntries={['/mac/a1']}><Routes><Route path="mac/:id" element={<MacThreadRoute />} /></Routes></MemoryRouter>); });
    await flush();
    let done = () => {};
    api.takeBack.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
    const button = () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Take back');
    await act(async () => { button()!.click(); });
    await act(async () => { button()?.click(); });
    expect(api.takeBack).toHaveBeenCalledTimes(1);
    api.read.mockImplementation(async (id: string) => read(id));
    await act(async () => { done(); });
    await flush();
    expect(host.textContent).not.toContain('Open a PR');
    expect(host.querySelector('.mt-error')).toBeNull();
  });
});
