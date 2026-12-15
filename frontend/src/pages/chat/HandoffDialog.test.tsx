// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HandoffDialog } from './HandoffDialog';
import { HandedOffNote, HandoffCard, HandoffRequestLine, HandoffStartCard } from './HandoffTranscript';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name) as HTMLButtonElement | undefined;

describe('HandoffDialog', () => {
  it('says what will happen, and hands off with the note', async () => {
    const started: string[] = [];
    let closed = 0;
    act(() => root.render(<HandoffDialog agentName="Claude" busy={false} error={null} onStart={st => started.push(st.note)} onClose={() => { closed++; }} />));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Hand off this session');
    expect(dialog.textContent).toContain('Claude writes the handoff');
    expect(dialog.textContent).toContain("This chat's context is cleared.");
    const area = document.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(area, 'Focus on the phone layout');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { buttonNamed('Hand off')!.click(); });
    expect(started).toEqual(['Focus on the phone layout']);
    await act(async () => { buttonNamed('Cancel')!.click(); });
    expect(closed).toBe(1);
  });

  it('offers Restart with the composer\'s picker, waits for another model, and sends the pick (Restart)', async () => {
    const started: unknown[] = [];
    const options = [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }] as never;
    act(() => root.render(<HandoffDialog agentName="Claude" modes={['clear', 'restart']} picker={{ options, current: 'opus', effort: null }} busy={false} error={null} onStart={st => started.push(st)} onClose={() => {}} />));
    const restart = [...document.querySelectorAll('input[type="radio"]')].find(r => (r as HTMLInputElement).value === 'restart') as HTMLInputElement;
    await act(async () => { restart.click(); });
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('A new session opens now on the agent or model you picked');
    // Its first turn is the owner's to send (Security Agent, #2339).
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('starts from the handoff when you send it');
    expect(buttonNamed('Hand off')!.disabled).toBe(true);
    expect(document.querySelector('.chat-handoff-pick')).not.toBeNull();
  });

  it('sends a Restart with the model picked in the composer\'s picker (Devin, #2340)', async () => {
    const started: unknown[] = [];
    const options = [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }] as never;
    act(() => root.render(<HandoffDialog agentName="Claude" modes={['clear', 'restart']} picker={{ options, current: 'opus', effort: 'default' }} busy={false} error={null} onStart={st => started.push(st)} onClose={() => {}} />));
    await act(async () => { ([...document.querySelectorAll('input[type="radio"]')].find(r => (r as HTMLInputElement).value === 'restart') as HTMLInputElement).click(); });
    await act(async () => { (document.querySelector('.chat-handoff-pick button') as HTMLButtonElement).click(); });
    const sonnet = [...document.querySelectorAll('[role="option"]')].find(o => /Sonnet 5\.5/.test(o.textContent ?? '')) as HTMLElement;
    await act(async () => { sonnet.click(); });
    await act(async () => { buttonNamed('Hand off')!.click(); });
    expect(started).toEqual([{ mode: 'restart', note: '', model: 'sonnet', effort: null }]);
  });

  it('sends the source\'s effort only to a model that takes it (Bugbot, #2340)', async () => {
    const options = [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'haiku', label: 'Haiku 5.5', efforts: ['low'] }] as never;
    const pick = async (label: RegExp) => {
      const started: unknown[] = [];
      act(() => root.render(<HandoffDialog key={String(label)} agentName="Claude" modes={['clear', 'restart']} picker={{ options, current: 'opus', effort: 'high' }} busy={false} error={null} onStart={st => started.push(st)} onClose={() => {}} />));
      await act(async () => { ([...document.querySelectorAll('input[type="radio"]')].find(r => (r as HTMLInputElement).value === 'restart') as HTMLInputElement).click(); });
      await act(async () => { (document.querySelector('.chat-handoff-pick button') as HTMLButtonElement).click(); });
      await act(async () => { ([...document.querySelectorAll('[role="option"]')].find(o => label.test(o.textContent ?? '')) as HTMLElement).click(); });
      await act(async () => { buttonNamed('Hand off')!.click(); });
      return started;
    };
    expect(await pick(/Sonnet 5\.5/)).toEqual([{ mode: 'restart', note: '', model: 'sonnet', effort: 'high' }]);
    expect(await pick(/Haiku 5\.5/)).toEqual([{ mode: 'restart', note: '', model: 'haiku', effort: null }]);
  });

  it('is Restart alone where the chat can\'t Clear (pi)', () => {
    act(() => root.render(<HandoffDialog agentName="Pi" modes={['restart']} picker={{ options: [], current: null, effort: null }} busy={false} error={null} onStart={() => {}} onClose={() => {}} />));
    expect(document.querySelector('.chat-handoff-modes')).toBeNull();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('This session stays to read.');
  });

  it('shows why it could not start', () => {
    act(() => root.render(<HandoffDialog agentName="Codex" busy={false} error="Wait for Codex to finish, or stop it, first." onStart={() => {}} onClose={() => {}} />));
    expect(document.querySelector('.chat-handoff-error')?.textContent).toContain('Wait for Codex to finish');
  });
});

describe('the handoff in the transcript', () => {
  const request = { id: 'ho_abcdefgh12', note: 'Focus on the phone layout' };
  const turn = { request, written: true, failed: false };
  it('is a line while it writes, then a card with the handoff\'s first lines and the note', () => {
    act(() => root.render(<HandoffRequestLine writing />));
    expect(host.textContent).toBe('Writing a handoff for the next turn…');
    const items = [{ kind: 'text' as const, key: 't1', text: '## Goal\nShip the ring.\n## State\nBoth PRs built.\n## Next steps\n- Phone layout', streaming: false }];
    act(() => root.render(<HandoffCard items={items} turn={turn} streaming={false} />));
    expect([...host.querySelectorAll('.chat-handoff-card-rows dd')].map(d => d.textContent)).toEqual(['Ship the ring.', 'Both PRs built.', 'Phone layout']);
    expect(host.querySelector('.chat-handoff-card-note')?.textContent).toBe('Your note: Focus on the phone layout');
  });

  it('opens the whole handoff', async () => {
    const items = [{ kind: 'text' as const, key: 't1', text: '## Goal\nShip the ring.\n## Gotchas\nThe popover portals.', streaming: false }];
    act(() => root.render(<HandoffCard items={items} turn={turn} streaming={false} />));
    await act(async () => { buttonNamed('Open')!.click(); });
    expect(document.querySelector('.chat-handoff-full-body')?.textContent).toContain('The popover portals.');
  });

  it('says so when the turn wrote nothing', () => {
    act(() => root.render(<HandoffCard items={[]} turn={turn} streaming={false} />));
    expect(host.textContent).toContain("The handoff didn't finish");
  });
});

describe('a Restart\'s two sessions', () => {
  it('opens the continuation on the handoff it started from, linking back; before it, says it waits', async () => {
    let opened = 0;
    act(() => root.render(<HandoffStartCard continues={{ workstream: 'fix', title: 'Fix login' }} handoff={null} onOpenSource={() => { opened++; }} />));
    expect(host.textContent).toBe('Continues Fix login · waiting for its handoff…');
    act(() => root.render(<HandoffStartCard continues={{ workstream: 'fix', title: 'Fix login' }} handoff={{ id: 'ho_abcdefgh12', body: '## Goal\nShip it.\n## Next steps\n- Phone', from: { workstream: 'fix' } }} onOpenSource={() => { opened++; }} />));
    expect([...host.querySelectorAll('.chat-handoff-card-rows dd')].map(d => d.textContent)).toEqual(['Ship it.', 'Phone']);
    await act(async () => { (host.querySelector('.chat-handoff-from-link') as HTMLButtonElement).click(); });
    expect(opened).toBe(1);
  });

  it('waits for nothing once the session has turns (Devin, #2340)', () => {
    act(() => root.render(<HandoffStartCard continues={{ workstream: 'fix', title: 'Fix login' }} handoff={null} waiting={false} onOpenSource={null} />));
    expect(host.textContent).toBe('Continues Fix login');
  });

  it('says the handoff didn\'t finish when its write turn wrote none (Bugbot, #2339)', () => {
    act(() => root.render(<HandoffStartCard continues={{ workstream: 'fix', title: 'Fix login' }} handoff={{ id: 'ho_abcdefgh12', failed: true, from: { workstream: 'fix' } }} onOpenSource={null} />));
    expect(host.textContent).toContain("its handoff didn't finish");
    expect(host.querySelector('.chat-handoff-card')).toBeNull();
  });

  it('replaces the source\'s composer with where the work went, Send here anyway a click away', async () => {
    let opened = 0, anyway = 0;
    act(() => root.render(<HandedOffNote to={{ workstream: 'fix-2', title: 'Phone layout' }} onOpen={() => { opened++; }} onSendAnyway={() => { anyway++; }} />));
    expect(host.textContent).toContain('This session continues in Phone layout.');
    await act(async () => { buttonNamed('Open the continuation')!.click(); });
    await act(async () => { buttonNamed('Send here anyway')!.click(); });
    expect([opened, anyway]).toEqual([1, 1]);
  });
});

