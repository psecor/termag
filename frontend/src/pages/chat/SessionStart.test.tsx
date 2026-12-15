// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginSessionStart, resetSessionStartsForTests, sessionStartFor, StartError } from '../../chat/sessionStart';
import { SessionStart } from './SessionStart';

// Back and Forward read the chrome this file mocks without useChatChrome; they have tests of their own.
vi.mock('./ChatNavButtons', () => ({ ChatNavButtons: () => null }));
vi.mock('./chatChrome', () => ({ ChatHistoryButton: () => null }));
const auth = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));

let root: Root;
let host: HTMLDivElement;
let seen: { pathname: string; search?: string; state: unknown } = { pathname: '', state: null };

function Where() {
  const l = useLocation();
  seen = { pathname: l.pathname, ...(l.search ? { search: l.search } : {}), state: l.state };
  return null;
}

async function flush() { await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); }); }

async function show(id: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/new', `/starting/${id}`]} initialIndex={1}>
        <Routes>
          <Route path="/starting/:id" element={<SessionStart />} />
          <Route path="*" element={null} />
        </Routes>
        <Where />
      </MemoryRouter>,
    );
  });
  await flush();
}

const meta = { owner: 'u1', title: 'web', message: 'fix the login', newBox: true, backTo: '/new?environment=full-stack', restore: { environment: { id: 'e1', name: 'full-stack' } } };
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text) as HTMLButtonElement | undefined;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  auth.user = { id: 'u1' };
  resetSessionStartsForTests();
  sessionStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('SessionStart', () => {
  it('shows the message and the steps while it starts, then becomes the session', async () => {
    let finish: () => void = () => {};
    const id = beginSessionStart(meta, async step => {
      step('box');
      await new Promise<void>(r => { finish = r; });
      return { projectId: 'p1', workstream: 'main', state: { draft: 'fix the login' } };
    });
    await show(id);
    expect(host.querySelector('.chat-title-name')?.textContent).toBe('web');
    expect(host.querySelector('.m-block-you .m-block-text')?.textContent).toBe('fix the login');
    const steps = [...host.querySelectorAll('.chat-step')].map(s => `${s.getAttribute('data-state')} ${s.textContent?.slice(1)}`);
    expect(steps).toEqual(['done Getting ready', 'active Launching a box', 'pending Starting the session']);
    expect(host.textContent).not.toContain('Starting…');
    await act(async () => { finish(); });
    await flush();
    expect(seen).toEqual({ pathname: '/p/p1', state: { draft: 'fix the login' } });
    // Gone to its session: forgotten.
    expect(sessionStartFor(id)).toBeNull();
  });

  it('offers Retry for a start that can be asked again, and Back to New session with the message', async () => {
    const run = vi.fn().mockRejectedValue(new StartError('EC2 is busy', { retry: true }));
    const id = beginSessionStart({ ...meta, newBox: false }, run);
    await show(id);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('EC2 is busy');
    expect([...host.querySelectorAll('.chat-step')].map(s => s.getAttribute('data-state'))).toEqual(['failed', 'pending']);
    await act(async () => { button('Retry')!.click(); });
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => { button('Back to New session')!.click(); });
    await flush();
    expect(seen.pathname).toBe('/new');
    expect(seen.search).toBe('?environment=full-stack');
    expect(seen.state).toEqual({ environment: { id: 'e1', name: 'full-stack' }, draft: 'fix the login', startFailure: { message: 'EC2 is busy', effect: undefined, launched: undefined, project: undefined } });
    expect(sessionStartFor(id)).toBeNull();
  });

  it('after a reload mid-start, never starts again: it says so and offers the way back with the message', async () => {
    const id = beginSessionStart(meta, () => new Promise(() => {}));
    resetSessionStartsForTests();
    await show(id);
    expect(host.textContent).toContain("can't tell whether it started");
    expect(button('Retry')).toBeUndefined();
    expect(host.querySelector('.m-block-you .m-block-text')?.textContent).toBe('fix the login');
    await act(async () => { button('Back to New session')!.click(); });
    await flush();
    expect(seen).toEqual({ pathname: '/new', search: '?environment=full-stack', state: { environment: { id: 'e1', name: 'full-stack' }, draft: 'fix the login' } });
  });

  it("shows another account's start to nobody (a sign-in switch in this tab)", async () => {
    const id = beginSessionStart(meta, () => new Promise(() => {}));
    auth.user = { id: 'u2' };
    await show(id);
    expect(host.textContent).toContain('Nothing is starting here now.');
    expect(host.textContent).not.toContain('fix the login');
  });

  it('says nothing is starting for an id it never had', async () => {
    await show('nope');
    expect(host.textContent).toContain('Nothing is starting here now.');
  });
});
