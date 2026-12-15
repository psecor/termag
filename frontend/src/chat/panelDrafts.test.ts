// @vitest-environment jsdom
// A side panel composer's drafts (panelDrafts.ts): the person's own, and gone at sign-out (Devin, #2807).
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { forgetPanelDrafts, panelDraftKey, usePanelDraft } from './panelDrafts';
import { readDraft, writeDraft } from './useHandedDraft';

describe('panel drafts', () => {
  it('names the person, so another account in this browser reads none of them', () => {
    const mine = panelDraftKey('u1', 'p1', 'main', 'docs', 'plan.md');
    writeDraft(localStorage, mine, 'my note');
    expect(readDraft(localStorage, panelDraftKey('u2', 'p1', 'main', 'docs', 'plan.md'))).toBe('');
    expect(readDraft(localStorage, mine)).toBe('my note');
  });

  it('forgets every panel draft at sign-out, and leaves the conversation drafts alone', () => {
    writeDraft(localStorage, panelDraftKey('u1', 'p1', 'main', 'docs', 'a.md'), 'one');
    writeDraft(localStorage, panelDraftKey('u1', 'p2', 'main', 'docs', 'b.md'), 'two');
    writeDraft(localStorage, 'p1|main', 'a chat draft');
    // The page quotes kept with a panel draft (PanelComposer.tsx) go too.
    localStorage.setItem(`termag.chat.quotes.${panelDraftKey('u1', 'p1', 'main', 'docs', 'a.md')}`, '[]');
    forgetPanelDrafts();
    expect(Object.keys(localStorage).filter(k => k.startsWith('termag.chat.draft.panel') || k.startsWith('termag.chat.quotes.panel'))).toEqual([]);
    expect(readDraft(localStorage, 'p1|main')).toBe('a chat draft');
  });

  it('shows a sign-out in another tab at once: the box it forgot is empty here too', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const key = panelDraftKey('u1', 'p1', 'main', 'docs', 'c.md');
    let shown = '';
    let set: (t: string) => void = () => {};
    function Probe() { [shown, set] = usePanelDraft(key, 100); return null; }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(React.createElement(Probe)));
    act(() => set('private note'));
    expect(shown).toBe('private note');
    // The other tab's sign-out: the browser's copy goes, and this tab hears of it.
    act(() => {
      localStorage.removeItem(`termag.chat.draft.${key}`);
      window.dispatchEvent(new StorageEvent('storage', { key: `termag.chat.draft.${key}` }));
    });
    expect(shown).toBe('');
    act(() => root.unmount());
  });
});
