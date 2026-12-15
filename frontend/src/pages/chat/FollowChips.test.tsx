// @vitest-environment jsdom
// A session's Following chips.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionFollow } from '../../services/api';
import { splitFollowUpdate, FOLLOW_MARK } from '../../chat/followUpdate';
import { PRS_CHANGED_EVENT } from '../../utils/prPipeline';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  follow: vi.fn(),
  setInstruction: vi.fn(),
  unfollow: vi.fn(),
}));
vi.mock('../../services/api', () => ({ followsApi: api }));
const prRow = vi.hoisted(() => ({ value: null as null | { repo: string; number: number } }));
vi.mock('./useSessionPr', () => ({ useSessionPrRow: () => prRow.value }));

import { FollowChips, _resetFollowChips } from './FollowChips';

const follow = (o: Partial<SessionFollow> = {}): SessionFollow => ({
  repo: 'example-org/termag', number: 2030, instruction: 'act', source: 'opened', since: '2026-11-18T10:00:00Z',
  checkedAt: null, deliveredAt: null, waiting: 0, ...o,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  for (const f of Object.values(api)) f.mockReset();
  prRow.value = null;
  _resetFollowChips();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(props: { pr?: { repo: string; number: number } | null } = {}) {
  await act(async () => { root.render(<FollowChips projectId="p1" workstream="main" {...props} />); });
  await act(async () => { await Promise.resolve(); });
}

describe('FollowChips', () => {
  it('shows nothing while Follow is off for the person', async () => {
    api.list.mockRejectedValue({ response: { status: 404, data: { code: 'follow_disabled' } } });
    await show({ pr: { repo: 'example-org/termag', number: 2030 } });
    expect(host.textContent).toBe('');
  });

  it('shows nothing on someone else\'s session', async () => {
    api.list.mockResolvedValue({ canFollow: false, follows: [] });
    await show({ pr: { repo: 'example-org/termag', number: 2030 } });
    expect(host.textContent).toBe('');
  });

  it('shows Following #n for each followed PR, with its instruction', async () => {
    api.list.mockResolvedValue({ canFollow: true, follows: [follow(), follow({ number: 7, instruction: 'tell' })] });
    await show({ pr: null });
    const chips = [...host.querySelectorAll('.chat-follow-chip')];
    expect(chips.map(c => c.textContent)).toEqual(['Following #2030', 'Following #7']);
    expect(chips.map(c => c.getAttribute('data-instruction'))).toEqual(['act', 'tell']);
    expect(chips[1].getAttribute('aria-label')).toBe('Following example-org/termag#7: Just tell me');
  });

  it('offers Follow #n for the session\'s own PR, and follows it', async () => {
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [] });
    api.list.mockResolvedValue({ canFollow: true, follows: [follow({ source: 'manual' })] });
    api.follow.mockResolvedValue({ follows: [follow({ source: 'manual' })] });
    prRow.value = { repo: 'example-org/termag', number: 2030 };
    await show();
    const offer = host.querySelector('[data-follow="offer"]') as HTMLButtonElement;
    expect(offer.textContent).toBe('Follow #2030');
    await act(async () => { offer.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(api.follow).toHaveBeenCalledWith('p1', 'main', 'example-org/termag', 2030);
    expect(host.querySelector('[data-follow="offer"]')).toBeNull();
    expect(host.querySelector('.chat-follow-chip')?.textContent).toBe('Following #2030');
  });
});

describe('FollowChips across sessions', () => {
  it("never shows, or acts on, the last session's follows while the next one's read is on its way (Bugbot, #2041)", async () => {
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [follow({ number: 2030 })] });
    await show();
    expect(host.textContent).toContain('#2030');
    let answer: (v: unknown) => void = () => {};
    api.list.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await act(async () => { root.render(<FollowChips projectId="p1" workstream="other" />); });
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).not.toContain('#2030');
    await act(async () => { answer({ canFollow: true, follows: [follow({ number: 2043 })] }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).toContain('#2043');
    expect(host.textContent).not.toContain('#2030');
  });
});

describe('FollowChips busy', () => {
  it("never leaves the next session's chips disabled while the last one's change is in flight (Bugbot, #2041)", async () => {
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [] });
    await show({ pr: { repo: 'example-org/termag', number: 2030 } });
    let answer: (v: unknown) => void = () => {};
    api.follow.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await act(async () => { (host.querySelector('[data-follow="offer"]') as HTMLButtonElement).click(); });
    expect((host.querySelector('[data-follow="offer"]') as HTMLButtonElement).disabled).toBe(true);
    api.list.mockResolvedValue({ canFollow: true, follows: [] });
    await act(async () => { root.render(<FollowChips projectId="p1" workstream="other" pr={{ repo: 'example-org/termag', number: 7 }} />); });
    await act(async () => { await Promise.resolve(); });
    expect((host.querySelector('[data-follow="offer"]') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { answer({ follows: [follow()] }); await Promise.resolve(); });
  });
});

describe('FollowChips overlays', () => {
  it("a slow answer for a session left mid-request never wipes the change just made on the next one (Bugbot, #2041)", async () => {
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [] });
    await show({ pr: { repo: 'example-org/termag', number: 2030 } });
    let slow: (v: unknown) => void = () => {};
    api.follow.mockReturnValueOnce(new Promise(r => { slow = r; }));
    await act(async () => { (host.querySelector('[data-follow="offer"]') as HTMLButtonElement).click(); });
    // The next session: its reads are slow too, so only the change made here shows.
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [] });
    await act(async () => { root.render(<FollowChips projectId="p1" workstream="other" pr={{ repo: 'example-org/termag', number: 7 }} />); });
    await act(async () => { await Promise.resolve(); });
    api.list.mockImplementation(() => new Promise(() => {}));
    api.follow.mockResolvedValueOnce({ follows: [follow({ number: 7, source: 'manual' })] });
    await act(async () => { (host.querySelector('[data-follow="offer"]') as HTMLButtonElement).click(); });
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector('.chat-follow-chip')?.textContent).toBe('Following #7');
    // The first session's follow answers late: the chip just made stays.
    await act(async () => { slow({ follows: [follow({ number: 2030, source: 'manual' })] }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector('.chat-follow-chip')?.textContent).toBe('Following #7');
  });
});

describe('FollowChips, the rest', () => {
  it('offers nothing for a merged PR', async () => {
    api.list.mockResolvedValue({ canFollow: true, follows: [] });
    await show({ pr: { repo: 'example-org/termag', number: 2030, mergedAt: '2026-11-18T10:00:00Z' } as never });
    expect(host.querySelector('[data-follow="offer"]')).toBeNull();
  });

  it('keeps a change made here over a read that started before it', async () => {
    let answer: (v: unknown) => void = () => {};
    api.list.mockResolvedValueOnce({ canFollow: true, follows: [] });
    await show({ pr: { repo: 'example-org/termag', number: 2030 } });
    // A read starts (a PR change event) and is slow; every read after it has the follow.
    api.list.mockImplementationOnce(() => new Promise(r => { answer = r; }));
    api.list.mockResolvedValue({ canFollow: true, follows: [follow({ source: 'manual' })] });
    await act(async () => { window.dispatchEvent(new Event(PRS_CHANGED_EVENT)); });
    api.follow.mockResolvedValue({ follows: [follow({ source: 'manual' })] });
    await act(async () => { (host.querySelector('[data-follow="offer"]') as HTMLButtonElement).click(); });
    await act(async () => { await Promise.resolve(); });
    // The slow read answers with the list from before the follow: the chip stays.
    await act(async () => { answer({ canFollow: true, follows: [] }); await Promise.resolve(); });
    expect(host.querySelector('.chat-follow-chip')?.textContent).toBe('Following #2030');
  });
});

describe('splitFollowUpdate', () => {
  it('splits termag\'s line from what the agent was told, and passes other notes by', () => {
    expect(splitFollowUpdate(`Update on termag#2030: a conflict.${FOLLOW_MARK}This is an automatic update`)).toEqual({ headline: 'Update on termag#2030: a conflict.', body: 'This is an automatic update' });
    expect(splitFollowUpdate('ada pushed to termag#1 since your review.')).toBeNull();
  });
});
