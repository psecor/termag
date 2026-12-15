// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AskChatNote } from './AskChatNote';

describe('AskChatNote', () => {
  it('says there is no terminal and links the conversation in the chat view', () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    act(() => root.render(<MemoryRouter><AskChatNote projectId="p1" workstream="ask-abcdefgh12" /></MemoryRouter>));
    expect(el.textContent).toContain('This is a chat conversation, so it has no terminal.');
    const link = el.querySelector('a')!;
    expect(link.textContent).toBe('Open it in the chat view');
    expect(link.getAttribute('href')).toBe('/p/p1?ws=ask-abcdefgh12');
    act(() => root.unmount());
  });
});
