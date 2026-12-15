// @vitest-environment jsdom
// "Show earlier messages" in a pane chat (PaneEarlier.tsx): on a tap, which session is the pane's, then its
// transcript, drawn above the screen's turns, cut where they take over; what the box can't do is said plainly.
import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paneSession = vi.hoisted(() => vi.fn());
const paneSubagents = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ chatApi: { paneSession, paneSubagents } }));
vi.mock('./SdkChatView', () => ({
  ItemView: ({ item }: { item: { kind: string; text?: string } }) => <div className="item" data-kind={item.kind}>{item.text}</div>,
}));
vi.mock('./ToolCards', () => ({ ToolRun: () => <div className="tools" /> }));

import { EARLIER_WINDOW, PaneEarlier } from './PaneEarlier';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const assistant = (id: string, text: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });

describe('PaneEarlier', () => {
  let host: HTMLDivElement;
  let root: Root;
  const scroller = createRef<HTMLDivElement>();

  const show = (firstPrompt: string | null, projectId = 'p1') => act(() => {
    root.render(<div ref={scroller}><PaneEarlier projectId={projectId} workstream="main" screenPrompts={firstPrompt ? [firstPrompt] : []} scroller={scroller} /></div>);
  });
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name);
  const press = async (name: string) => { await act(async () => { button(name)!.click(); }); };
  const items = () => [...host.querySelectorAll('.item')].map(e => e.textContent);

  beforeEach(() => {
    paneSession.mockReset();
    paneSubagents.mockReset();
    paneSubagents.mockResolvedValue({ available: true, running: true, session: { sessionId: 's-1', startedAt: 1 }, subagents: [], alongside: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('reads nothing until asked, then shows the turns before the screen’s first prompt', async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [
      user('u1', 'Write the design doc'), assistant('m1', 'Here it is.'),
      user('u2', 'List the open questions'), assistant('m2', '1. The tenant id'),
    ] });
    show('List the open questions');
    expect(paneSubagents).not.toHaveBeenCalled();
    expect(paneSession).not.toHaveBeenCalled();
    await press('Show earlier messages');
    expect(paneSubagents).toHaveBeenCalledWith('p1', 'main');
    expect(paneSession).toHaveBeenCalledWith('p1', 'main', 's-1');
    expect(items()).toEqual(['Write the design doc', 'Here it is.']);
    expect(host.querySelector('[role="separator"]')?.textContent).toBe('On screen now');
    expect(button('Show earlier messages')).toBeUndefined();
  });

  // Devin, #2052: the cut follows the screen, so a turn that scrolls off after the read still shows.
  it("re-cuts as the screen moves: a turn that scrolled off since the read shows; past a prompt it doesn't have, reads again", async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [
      user('u1', 'Write the design doc'), assistant('m1', 'Here it is.'),
      user('u2', 'List the open questions'), assistant('m2', '1. The tenant id'),
    ] });
    show('Write the design doc');
    await press('Show earlier messages');
    expect(items()).toEqual([]);
    show('List the open questions');
    expect(items()).toEqual(['Write the design doc', 'Here it is.']);
    // A /clear, or turns since: what was read isn't this screen's past any more, and stays gone once that prompt scrolls off.
    show('A prompt sent since');
    expect(items()).toEqual([]);
    show(null);
    expect(items()).toEqual([]);
    show('A prompt sent since');
    paneSubagents.mockResolvedValue({ available: true, running: true, session: { sessionId: 's-2', startedAt: 2 }, subagents: [], alongside: [] });
    paneSession.mockResolvedValue({ sessionId: 's-2', entries: [user('u9', 'After the clear'), assistant('m9', 'Fresh.'), user('u10', 'A prompt sent since')] });
    await press('Show earlier messages');
    expect(paneSession).toHaveBeenLastCalledWith('p1', 'main', 's-2');
    expect(items()).toEqual(['After the clear', 'Fresh.']);
  });

  it('with no prompt on screen (a reply longer than it), shows the whole turn, its start included', async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [user('u1', 'Write the design doc'), assistant('m1', 'A very long answer…')] });
    show(null);
    await press('Show earlier messages');
    expect(items()).toEqual(['Write the design doc', 'A very long answer…']);
    expect(host.querySelector('[role="separator"]')?.hasAttribute('data-overlaps')).toBe(true);
  });

  it('shows a window at a time; the rest comes a window at a time', async () => {
    const many = Array.from({ length: EARLIER_WINDOW + 10 }, (_, i) => user(`u${i}`, `prompt ${i}`));
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: many });
    show(null);
    await press('Show earlier messages');
    expect(items()).toHaveLength(EARLIER_WINDOW);
    expect(items()[0]).toBe('prompt 10');
    await press('Show earlier messages');
    expect(items()).toHaveLength(EARLIER_WINDOW + 10);
    expect(button('Show earlier messages')).toBeUndefined();
  });

  it('says why when the box can’t, and offers to try again', async () => {
    paneSession.mockRejectedValue({ response: { data: { code: 'runner-update' } } });
    show(null);
    await press('Show earlier messages');
    expect(host.textContent).toContain("This box's agent needs an update before it can show earlier messages.");
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [] });
    await press('Try again');
    expect(host.textContent).toContain('Nothing earlier in this session.');
  });

  it("says so when the box can't name the pane's session, or its agent is too old to", async () => {
    paneSubagents.mockResolvedValueOnce({ available: true, running: true, session: null, subagents: [], alongside: [] });
    show(null);
    await press('Show earlier messages');
    expect(host.textContent).toContain("Claude in this session hasn't written down a conversation termag can read.");
    expect(paneSession).not.toHaveBeenCalled();
    paneSubagents.mockResolvedValueOnce({ available: false, reason: 'outdated-agent' });
    await press('Try again');
    expect(host.textContent).toContain("This box's agent needs an update before it can show earlier messages.");
  });

  it('starts over for another chat, and drops an answer for the one before', async () => {
    let answer!: (v: unknown) => void;
    paneSession.mockReturnValue(new Promise(r => { answer = r; }));
    show(null, 'p1');
    await press('Show earlier messages');
    show(null, 'p2');
    await act(async () => { answer({ sessionId: 's-1', entries: [user('u1', 'old session')] }); });
    expect(items()).toEqual([]);
    expect(button('Show earlier messages')).toBeTruthy();
  });
});
