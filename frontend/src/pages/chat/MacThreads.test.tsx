// @vitest-environment jsdom
// The sidebar's "On <Mac name>" groups (pages/chat/MacThreads.tsx): nothing while the flag is
// off (404) or there are none, else each Mac's threads linking to their view.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

const api = vi.hoisted(() => ({ list: vi.fn<() => Promise<unknown[]>>() }));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, desktopThreadsApi: { ...actual.desktopThreadsApi, list: api.list } };
});

const { MacThreadsGroup } = await import('./MacThreads');

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

const render = async () => {
  await act(async () => { root.render(<MemoryRouter><MacThreadsGroup /></MemoryRouter>); });
  await act(async () => { await Promise.resolve(); });
};

describe('MacThreadsGroup', () => {
  it("lists each Mac's threads under 'On <name>', saying when it's asleep", async () => {
    api.list.mockResolvedValue([
      { id: 'a1', title: 'Fix the login bug', status: 'working', projectName: 'web', threadUpdatedAt: 'x', waiting: 1, device: { id: 'd1', name: "Jo's MacBook", lastSeenAt: 'x', awake: false } },
    ]);
    await render();
    expect(host.querySelector('.mt-head')?.textContent).toBe("On Jo's MacBookasleep or offline");
    const row = host.querySelector('a.mt-row');
    expect(row?.getAttribute('href')).toBe('/mac/a1');
    expect(row?.textContent).toContain('Fix the login bug');
    expect(host.querySelector('.mt-waiting')?.textContent).toBe('1');
  });

  it('shows nothing while the flag is off, or with no threads', async () => {
    api.list.mockRejectedValue(new AxiosError('nope', '404', undefined, undefined, { status: 404, statusText: 'Not Found', headers: {}, config: { headers: new AxiosHeaders() }, data: {} }));
    await render();
    expect(host.innerHTML).toBe('');
    api.list.mockResolvedValue([]);
    act(() => root.unmount());
    root = createRoot(host);
    await render();
    expect(host.innerHTML).toBe('');
  });
});
