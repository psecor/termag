// @vitest-environment jsdom
// Reopening an archived chat on a sleeping box (box-wake-on-action-enabled): the chat opens at once, read
// only, on its stored transcript with the box's status; useReopenWakes asks the reopen until it takes, and the live
// chat takes over.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '../../types';

const mocks = vi.hoisted(() => {
  let boxes: Instance[] = [];
  const listeners = new Set<() => void>();
  return {
    view: vi.fn(),
    reopen: vi.fn(),
    projects: [] as Array<{ id: string }>,
    reloadProjects: vi.fn(async () => {}),
    setBoxes(next: Instance[]) { boxes = next; listeners.forEach(l => l()); },
    feed: {
      subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
      getSnapshot: () => boxes,
      reload: vi.fn(async () => {}),
      upsert: vi.fn((b: Instance) => { boxes = boxes.map(x => (x.id === b.id ? b : x)); listeners.forEach(l => l()); }),
    },
  };
});
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, chatsApi: { ...actual.chatsApi, archivedView: mocks.view, reopen: mocks.reopen } };
});
vi.mock('../../services/boxFeed', () => ({ boxFeed: mocks.feed }));
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ projects: mocks.projects, reloadProjects: mocks.reloadProjects }) }));
// The transcript's own drawing is SdkChatView's (tested there): here, each group as its kind and first words.
vi.mock('./SdkChatView', () => ({
  TranscriptGroup: ({ group }: { group: { kind: string; item?: { text?: string }; items?: Array<{ text?: string }> } }) => (
    <div className="t-group" data-kind={group.kind}>{group.item?.text ?? group.items?.map(i => i.text).join(' ')}</div>
  ),
}));

import { clearReopenWake, failReopenWake, pendingReopenIds, readReopenWake, reopenWakeLine, resetReopenWakesForTests, saveReopenWake, wakeOpensAtOnce, type ReopenWake } from '../../chat/reopenWake';
import { ARCHIVED_VIEW_RETRY_MS, ReopeningChatView } from './ReopeningChatView';
import { REOPEN_WAKE_POLL_MS, reopenAskAgain, useReopenWakes } from './useReopenWakes';

const box = (status: Instance['status']) => ({ id: 'b1', name: 'olive', kind: 'ec2', status, ec2InstanceId: 'i-1' }) as Instance;
const wake = { name: 'Fix the flaky test', boxId: 'b1', boxName: 'olive' };
const stored = {
  workstream: 'main', sessionId: 's1',
  entries: [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'why does it flake?' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'A race in the setup.' }] } },
  ],
  box: { id: 'b1', name: 'olive', kind: 'ec2', status: 'stopped', hibernationConfigured: true },
};

let root: Root;
let host: HTMLDivElement;
let where = '';
const Where = () => { where = useLocation().pathname; return null; };
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetReopenWakesForTests();
  sessionStorage.clear();
  mocks.view.mockReset().mockResolvedValue(stored);
  mocks.reopen.mockReset().mockResolvedValue({ reopened: false, pending: true, box: stored.box });
  mocks.projects = [];
  // The live list's read: the reopened chat is in it.
  mocks.reloadProjects.mockReset().mockImplementation(async () => { mocks.projects = [{ id: 'p1' }]; });
  mocks.feed.reload.mockClear();
  mocks.feed.upsert.mockClear();
  mocks.setBoxes([box('starting')]);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const text = () => host.textContent ?? '';
const status = () => host.querySelector('.chat-reopening-status')?.textContent ?? '';

describe('chat/reopenWake', () => {
  it('opens at once only with the flag on, on a box asleep or on its way up', () => {
    expect(wakeOpensAtOnce(true, 'stopped')).toBe(true);
    expect(wakeOpensAtOnce(true, 'hibernated')).toBe(true);
    expect(wakeOpensAtOnce(true, 'starting')).toBe(true);
    expect(wakeOpensAtOnce(false, 'stopped')).toBe(false);
    for (const s of ['ready', 'stopping', 'hibernating', 'terminated', null]) expect(wakeOpensAtOnce(true, s)).toBe(false);
  });

  it('keeps each wake in this tab, a refusal with why, and asks only the ones not refused', () => {
    saveReopenWake('p1', wake);
    saveReopenWake('p2', { ...wake, boxId: 'b2' });
    expect(readReopenWake('p1')).toEqual(wake);
    expect(JSON.parse(sessionStorage.getItem('termag.reopenWakes')!)).toHaveProperty('p2');
    failReopenWake('p2', 'EC2 would not start it');
    expect(pendingReopenIds({ ...(readReopenWake('p1') ? { p1: wake } : {}), p2: readReopenWake('p2')! })).toEqual(['p1']);
    clearReopenWake('p1');
    clearReopenWake('p2');
    expect(sessionStorage.getItem('termag.reopenWakes')).toBeNull();
  });

  it('says the wake by name, then the agent connecting, or why it failed', () => {
    expect(reopenWakeLine(wake, 'stopped')).toBe('Waking olive…');
    expect(reopenWakeLine(wake, 'starting')).toBe('Waking olive…');
    expect(reopenWakeLine(wake, 'awaiting-agent')).toBe('Connecting to olive…');
    expect(reopenWakeLine({ ...wake, error: 'No capacity' }, 'stopped')).toBe("Couldn't reopen this session: No capacity");
    expect(reopenWakeLine({ ...wake, opened: true }, 'starting')).toBe('Connecting to olive…');
    expect(pendingReopenIds({ p1: { ...wake, opened: true } })).toEqual([]);
  });
});

describe('ReopeningChatView', () => {
  const render = async (w: ReopenWake = wake) => {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={['/p/p1']}><Where /><ReopeningChatView chatId="p1" wake={w} /></MemoryRouter>);
    });
    await flush();
  };

  it('draws the stored transcript at once, read only, with the box waking by name', async () => {
    saveReopenWake('p1', wake);
    await render();
    expect(mocks.view).toHaveBeenCalledWith('p1');
    expect(host.querySelector('.chat-title-name')?.textContent).toBe('Fix the flaky test');
    expect([...host.querySelectorAll('.t-group')].map(g => g.getAttribute('data-kind'))).toEqual(['user', 'reply']);
    expect(text()).toContain('why does it flake?');
    expect(status()).toContain('Waking olive…');
    expect(status()).toContain('Read only until');
    // No composer: nothing here sends.
    expect(host.querySelector('textarea')).toBeNull();
    // The agent comes up.
    act(() => mocks.setBoxes([box('awaiting-agent')]));
    expect(status()).toContain('Connecting to olive…');
  });

  it("says so when nothing is saved, or the saved conversation won't load", async () => {
    mocks.view.mockResolvedValueOnce({ ...stored, entries: [], sessionId: null });
    await render();
    expect(text()).toContain('Nothing saved to show yet.');
    act(() => root.unmount());
    root = createRoot(host);
    mocks.view.mockRejectedValueOnce(new Error('offline'));
    await render();
    expect(text()).toContain("The saved conversation didn't load.");
    expect(status()).toContain('Waking olive…');
  });

  it("treats the reopen taking meanwhile as nothing failed, and asks again after a blip (Bugbot on #2397)", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.view.mockRejectedValueOnce({ response: { status: 409, data: { code: 'not_archived' } } }).mockResolvedValueOnce(stored);
    await render();
    expect(text()).not.toContain("didn't load");
    expect(mocks.view).toHaveBeenCalledTimes(1);
    // A relaunch that failed put the chat back in the archive: the next ask draws it (Devin on #2397).
    await act(async () => { vi.advanceTimersByTime(ARCHIVED_VIEW_RETRY_MS); });
    await flush();
    expect(mocks.view).toHaveBeenCalledTimes(2);
    expect(text()).toContain('why does it flake?');
    act(() => root.unmount());
    vi.useRealTimers();
    root = createRoot(host);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.view.mockReset().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(stored);
    await render();
    expect(text()).toContain("The saved conversation didn't load.");
    await act(async () => { vi.advanceTimersByTime(ARCHIVED_VIEW_RETRY_MS); });
    await flush();
    expect(mocks.view).toHaveBeenCalledTimes(2);
    expect(text()).toContain('why does it flake?');
    expect(text()).not.toContain("didn't load");
  });

  it('says why a refused reopen failed, with Back, which lets it go', async () => {
    saveReopenWake('p1', { ...wake, error: 'This box is being terminated automatically' });
    await render(readReopenWake('p1')!);
    expect(status()).toContain("Couldn't reopen this session: This box is being terminated automatically");
    const back = [...host.querySelectorAll('button')].find(b => b.textContent === 'Back')!;
    await act(async () => { back.click(); });
    expect(readReopenWake('p1')).toBeNull();
    expect(where).toBe('/');
  });
});

describe('useReopenWakes', () => {
  const Hook = () => { useReopenWakes(); return null; };
  const render = async (at = '/p/p1') => {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={[at]}><Where /><Routes><Route path="*" element={<Hook />} /></Routes></MemoryRouter>);
    });
    await flush();
  };

  it('asks the reopen at once and again until it takes, then goes live on the open chat', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    saveReopenWake('p1', wake);
    await render();
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
    expect(mocks.reopen).toHaveBeenCalledWith('p1');
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(mocks.reopen).toHaveBeenCalledTimes(2);
    expect(readReopenWake('p1')).not.toBeNull();
    // The agent connected and the parked turn is dropped: the row is live.
    mocks.reopen.mockResolvedValue({ reopened: true, box: { ...stored.box, status: 'starting' } });
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(mocks.reloadProjects).toHaveBeenCalledTimes(1);
    expect(readReopenWake('p1')).toBeNull();
    expect(where).toBe('/p/p1');
    expect(mocks.feed.reload).toHaveBeenCalled();
    // Nothing left to ask.
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS * 3); });
    expect(mocks.reopen).toHaveBeenCalledTimes(3);
  });

  it('keeps a reopen that took until the live list has the chat (Bugbot on #2397)', async () => {
    saveReopenWake('p1', wake);
    mocks.reopen.mockResolvedValue({ reopened: true, box: { ...stored.box, status: 'starting' } });
    // The list's read hasn't brought the chat in yet.
    mocks.reloadProjects.mockImplementation(async () => {});
    await render();
    expect(readReopenWake('p1')?.opened).toBe(true);
    // Not asked again meanwhile, and let go once the list has it.
    mocks.projects = [{ id: 'p1' }];
    await render();
    expect(readReopenWake('p1')).toBeNull();
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
  });

  it('asks again after a network blip, a 5xx or a failed list read, rather than calling it refused (Bugbot, Devin on #2397)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    saveReopenWake('p1', wake);
    mocks.reopen.mockRejectedValueOnce(new Error('Network Error')).mockRejectedValueOnce({ response: { status: 502 } });
    await render();
    expect(readReopenWake('p1')?.error).toBeUndefined();
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(readReopenWake('p1')?.error).toBeUndefined();
    expect(mocks.reopen).toHaveBeenCalledTimes(2);
    // The reopen takes, but reading the live list fails once: still waking, asked again, then live.
    mocks.reopen.mockResolvedValue({ reopened: true, box: { ...stored.box, status: 'starting' } });
    mocks.reloadProjects.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(readReopenWake('p1')).toEqual(wake);
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(readReopenWake('p1')).toBeNull();
    expect(mocks.reopen).toHaveBeenCalledTimes(4);
  });

  it("keeps EC2's own refusal of the start, coded, but asks again after a gateway's 502 (Devin on #2397)", async () => {
    expect(reopenAskAgain({ response: { status: 502, data: { error: 'Bad gateway' } } })).toBe(true);
    expect(reopenAskAgain({ response: { status: 502, data: { error: 'EC2 refused the start: InsufficientInstanceCapacity', code: 'box-power-refused' } } })).toBe(false);
    expect(reopenAskAgain({ response: { status: 409 } })).toBe(false);
    saveReopenWake('p1', wake);
    mocks.reopen.mockRejectedValueOnce({ response: { status: 502, data: { error: 'EC2 refused the start: InsufficientInstanceCapacity', code: 'box-power-refused' } } });
    await render();
    expect(readReopenWake('p1')?.error).toBe('EC2 refused the start: InsufficientInstanceCapacity');
  });

  it("moves the feed's box on from a pending reopen, so the line follows it up (Bugbot on #2397)", async () => {
    mocks.setBoxes([box('stopped')]);
    saveReopenWake('p1', wake);
    mocks.reopen.mockResolvedValue({ reopened: false, pending: true, box: { ...stored.box, status: 'awaiting-agent' } });
    await render();
    expect(mocks.feed.upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1', status: 'awaiting-agent' }));
    expect(mocks.feed.getSnapshot()[0].status).toBe('awaiting-agent');
  });

  it("reads the list again until it has a reopened chat, as a held read may not (Devin on #2397)", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    saveReopenWake('p1', wake);
    mocks.reopen.mockResolvedValue({ reopened: true, box: { ...stored.box, status: 'starting' } });
    mocks.reloadProjects.mockImplementation(async () => {});
    await render();
    expect(readReopenWake('p1')?.opened).toBe(true);
    expect(mocks.reloadProjects).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await flush();
    expect(mocks.reloadProjects).toHaveBeenCalledTimes(2);
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
    // One read at a time: a slow read isn't overtaken by the next poll's, which would hold it (Devin on #2397).
    let answer = () => {};
    mocks.reloadProjects.mockImplementation(() => new Promise<void>(r => { answer = r; }));
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    expect(mocks.reloadProjects).toHaveBeenCalledTimes(3);
    await act(async () => { answer(); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(REOPEN_WAKE_POLL_MS); });
    expect(mocks.reloadProjects).toHaveBeenCalledTimes(4);
  });

  it('carries on with the wake from another page, and keeps a refusal for the view', async () => {
    saveReopenWake('p1', wake);
    mocks.reopen.mockRejectedValueOnce({ response: { status: 409, data: { error: 'This box is being terminated automatically' } } });
    await render('/');
    expect(readReopenWake('p1')?.error).toBe('This box is being terminated automatically');
    expect(mocks.reloadProjects).not.toHaveBeenCalled();
    expect(where).toBe('/');
  });
});
