// @vitest-environment jsdom
// The phone's Load earlier from a pane Claude's transcript (PaneTranscript.tsx): the read the desktop pane
// chat makes (chat/usePaneEarlier.ts), drawn above the screen's turns with the phone's own buttons.
import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paneSession = vi.hoisted(() => vi.fn());
const paneSubagents = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ chatApi: { paneSession, paneSubagents } }));
vi.mock('../chat/SdkChatView', () => ({
  ItemView: ({ item }: { item: { kind: string; text?: string } }) => <div className="item" data-kind={item.kind}>{item.text}</div>,
}));
vi.mock('../chat/ToolCards', () => ({ ToolRun: () => <div className="tools" /> }));
vi.mock('../chat/chat.css', () => ({}));

import PaneTranscript from './PaneTranscript';
import { EARLIER_WINDOW } from '../../chat/usePaneEarlier';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const assistant = (id: string, text: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });

describe('PaneTranscript', () => {
  let host: HTMLDivElement;
  let root: Root;
  const scroller = createRef<HTMLDivElement>();

  const onNoSession = vi.fn();
  const show = (prompts: string[]) => act(() => {
    root.render(<div ref={scroller}><PaneTranscript projectId="p1" workstream="main" screenPrompts={prompts} scroller={scroller} onNoSession={onNoSession} /></div>);
  });
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name);
  const press = async (name: string) => { await act(async () => { button(name)!.click(); }); };
  const items = () => [...host.querySelectorAll('.item')].map(e => e.textContent);

  beforeEach(() => {
    paneSession.mockReset();
    paneSubagents.mockReset();
    onNoSession.mockReset();
    paneSubagents.mockResolvedValue({ available: true, running: true, session: { sessionId: 's-1', startedAt: 1 }, subagents: [], alongside: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("reads nothing until tapped, then the session's turns before the screen's first prompt", async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [
      user('u1', 'Write the design doc'), assistant('m1', 'Here it is.'),
      user('u2', 'List the open questions'), assistant('m2', '1. The tenant id'),
    ] });
    show(['List the open questions']);
    expect(paneSubagents).not.toHaveBeenCalled();
    await press('↑ Load earlier');
    expect(paneSession).toHaveBeenCalledWith('p1', 'main', 's-1');
    expect(items()).toEqual(['Write the design doc', 'Here it is.']);
    expect(host.querySelector('[role="separator"]')?.textContent).toBe('On screen now');
    // A pane can show anything: the read is kept out of session replay, as the screen's turns are.
    expect(host.querySelector('section')?.classList.contains('replay-block')).toBe(true);
    // Cut at a prompt on screen, the read can't go stale, so there's nothing to read again.
    expect(button('Read this reply again')).toBeUndefined();
  });

  // tarq's report (#2052): one long reply fills the screen, so its start is only in the transcript.
  it('with one long reply filling the screen, the whole reply shows, its start included', async () => {
    const long = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the answer.`).join('\n');
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [user('u1', 'Explain the tenant model'), assistant('m1', long)] });
    show([]);
    await press('↑ Load earlier');
    expect(items()).toEqual(['Explain the tenant model', long]);
    expect(host.querySelector('[role="separator"]')?.hasAttribute('data-overlaps')).toBe(true);
  });

  // Devin, #2372: read while the reply was still being written, then it filled the screen.
  it('reads the reply again on a tap when it went on after the read, keeping the window', async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [user('u1', 'Explain the tenant model'), assistant('m1', 'It starts')] });
    show([]);
    await press('↑ Load earlier');
    expect(items()).toEqual(['Explain the tenant model', 'It starts']);
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [user('u1', 'Explain the tenant model'), assistant('m1', 'It starts, and goes on.')] });
    await press('Read this reply again');
    expect(items()).toEqual(['Explain the tenant model', 'It starts, and goes on.']);
    expect(paneSession).toHaveBeenCalledTimes(2);
  });

  // Devin and Bugbot, #2372: a read again keeps a window grown past EARLIER_WINDOW, shows the old read while it's out,
  // and a failed one keeps it.
  it('a read again keeps the window and the turns on screen while it reads, and when it fails', async () => {
    const many = (last: string) => [...Array.from({ length: EARLIER_WINDOW + 5 }, (_, i) => user(`u${i}`, `prompt ${i}`)), assistant('m1', last)];
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: many('It starts') });
    show([]);
    await press('↑ Load earlier');
    await press('↑ Load earlier');
    expect(items()).toHaveLength(EARLIER_WINDOW + 6);
    let answer!: (v: unknown) => void;
    paneSession.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await press('Read this reply again');
    expect(items()).toHaveLength(EARLIER_WINDOW + 6);
    expect(button('Loading…')?.disabled).toBe(true);
    await act(async () => { answer({ sessionId: 's-1', entries: many('It starts, and goes on.') }); });
    expect(items()).toHaveLength(EARLIER_WINDOW + 6);
    expect(items().at(-1)).toBe('It starts, and goes on.');
    paneSession.mockRejectedValueOnce({ response: { data: { code: 'box-away' } } });
    await press('Read this reply again');
    expect(items()).toHaveLength(EARLIER_WINDOW + 6);
    expect(host.textContent).toContain("The box isn't connected, so earlier messages can't be read.");
    // A read again that finds no Claude keeps the turns too, rather than handing back to the log.
    paneSubagents.mockResolvedValueOnce({ available: true, running: true, session: null, subagents: [], alongside: [] });
    await press('Read this reply again');
    expect(items()).toHaveLength(EARLIER_WINDOW + 6);
    expect(onNoSession).not.toHaveBeenCalled();
  });

  it('reads at once when asked to (Claude found again from the pane log)', async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [user('u1', 'Back again'), assistant('m1', 'Hello.')] });
    await act(async () => {
      root.render(<div ref={scroller}><PaneTranscript projectId="p1" workstream="main" screenPrompts={[]} scroller={scroller} onNoSession={onNoSession} readNow /></div>);
    });
    expect(items()).toEqual(['Back again', 'Hello.']);
  });

  // Devin, #2372: after /exit the pane is at its shell; the log is what's left to read.
  it('hands back to the pane log when the box finds no live Claude in the pane', async () => {
    paneSubagents.mockResolvedValueOnce({ available: true, running: true, session: null, subagents: [], alongside: [] });
    show([]);
    await press('↑ Load earlier');
    expect(onNoSession).toHaveBeenCalledTimes(1);
    expect(paneSession).not.toHaveBeenCalled();
  });

  it('pages older turns a window at a time', async () => {
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: Array.from({ length: EARLIER_WINDOW + 5 }, (_, i) => user(`u${i}`, `prompt ${i}`)) });
    show([]);
    await press('↑ Load earlier');
    expect(items()).toHaveLength(EARLIER_WINDOW);
    await press('↑ Load earlier');
    expect(items()).toHaveLength(EARLIER_WINDOW + 5);
    expect(button('↑ Load earlier')).toBeUndefined();
  });

  it('says why when the box can’t, and offers to try again', async () => {
    paneSubagents.mockResolvedValueOnce({ available: false, reason: 'offline' });
    show([]);
    await press('↑ Load earlier');
    expect(host.textContent).toContain("The box isn't connected, so earlier messages can't be read.");
    paneSession.mockResolvedValue({ sessionId: 's-1', entries: [] });
    await press('Try again');
    expect(host.textContent).toContain('Nothing earlier in this session.');
  });
});
