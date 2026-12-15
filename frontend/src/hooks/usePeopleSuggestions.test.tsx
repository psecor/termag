// @vitest-environment jsdom
// usePeopleSuggestions with an audience: a chat's Invite dialog offers only the recent people the server
// says it may, none until it answers, and searches with the audience; without one, the recent people are as stored.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeopleAudience, PersonMatch } from '../services/api';

const s = vi.hoisted(() => ({ search: vi.fn(), known: vi.fn() }));
vi.mock('../services/api', async () => {
  const actual = await vi.importActual<typeof import('../services/api')>('../services/api');
  return { ...actual, usersApi: { ...actual.usersApi, search: s.search, known: s.known } };
});

import { usePeopleSuggestions } from './usePeopleSuggestions';

let seen: PersonMatch[] = [];
function Probe({ query, audience }: { query: string; audience?: PeopleAudience }) {
  seen = usePeopleSuggestions(query, audience).people;
  return null;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.search.mockReset().mockResolvedValue([]);
  s.known.mockReset();
  localStorage.clear();
  localStorage.setItem('termag-recent-people', JSON.stringify([
    { email: 'sammy@example.com', displayName: 'Sammy Lee', at: 2 },
    { email: 'off@example.com', displayName: 'Off Person', at: 1 },
  ]));
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

describe('usePeopleSuggestions', () => {
  it('offers every recent person without an audience, and never asks the server about them', async () => {
    await act(async () => { root.render(<Probe query="" />); });
    expect(seen.map(p => p.email)).toEqual(['sammy@example.com', 'off@example.com']);
    expect(s.known).not.toHaveBeenCalled();
  });

  it('offers a chat invite only the recent people the server keeps, none before it answers', async () => {
    let answer!: (p: PersonMatch[]) => void;
    s.known.mockReturnValue(new Promise<PersonMatch[]>(r => { answer = r; }));
    await act(async () => { root.render(<Probe query="" audience="chat-invite" />); });
    expect(s.known).toHaveBeenCalledWith(['sammy@example.com', 'off@example.com'], 'chat-invite');
    expect(seen).toEqual([]);
    await act(async () => { answer([{ email: 'sammy@example.com', displayName: 'Sammy Lee' }]); });
    expect(seen.map(p => p.email)).toEqual(['sammy@example.com']);
  });

  it('offers no recent people when the check fails', async () => {
    s.known.mockRejectedValue(new Error('down'));
    await act(async () => { root.render(<Probe query="" audience="chat-invite" />); });
    expect(seen).toEqual([]);
  });

  it('searches with the audience', async () => {
    s.known.mockResolvedValue([]);
    s.search.mockResolvedValue([{ email: 'sasha@example.com', displayName: 'Sasha' }]);
    await act(async () => { root.render(<Probe query="sa" audience="chat-invite" />); });
    await act(async () => { await new Promise(r => setTimeout(r, 200)); });
    expect(s.search).toHaveBeenCalledWith('sa', 'chat-invite');
    expect(seen.map(p => p.email)).toEqual(['sasha@example.com']);
  });
});
