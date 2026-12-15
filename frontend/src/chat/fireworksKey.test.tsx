// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FIREWORKS_KEY_SETTINGS_HREF, FireworksKeyLink, namesFireworksKey } from './fireworksKey';

// The orchestrator's words (backend services/fireworksAuthz.ts), as a refused send carries them.
const NO_KEY = 'Add your Fireworks API key in termag Settings (Credentials on your boxes) to use Fireworks through the termag gateway.';
const REJECTED = 'Fireworks rejected your Fireworks API key. Add a new one in termag Settings (Credentials on your boxes).';
const EXPIRED = 'Your Fireworks API key expired on 2026-01-02. Add a new one in termag Settings (Credentials on your boxes).';

describe('namesFireworksKey', () => {
  it("matches each of the gateway's key refusals", () => {
    for (const text of [NO_KEY, REJECTED, EXPIRED]) expect(namesFireworksKey(text), text).toBe(true);
  });

  it('matches no other refusal', () => {
    for (const text of [null, undefined, '', 'Send failed', "Fireworks models are not on for this chat's owner and box. Switch the chat to a Claude model.",
      'This box cannot run chats on Fireworks yet. Update it (termag-box-update), or switch the chat to a Claude model.']) {
      expect(namesFireworksKey(text), String(text)).toBe(false);
    }
  });
});

describe('FireworksKeyLink', () => {
  let root: Root;
  let el: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });
  afterEach(() => { act(() => root.unmount()); el.remove(); });

  const render = (text: string | null) => act(() => root.render(<MemoryRouter><p>{text}<FireworksKeyLink text={text} /></p></MemoryRouter>));

  it('links a key refusal to Settings, where the key is added', () => {
    render(NO_KEY);
    const link = el.querySelector('a');
    expect(link?.textContent).toBe('Open Settings');
    expect(link?.getAttribute('href')).toBe(FIREWORKS_KEY_SETTINGS_HREF);
    expect(FIREWORKS_KEY_SETTINGS_HREF).toBe('/settings?from=chat#credentials');
    // A tab of its own, so the chat keeps the refused message's draft and attachments for Retry (Devin, #2822).
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('adds nothing to any other note', () => {
    render('Send failed');
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toBe('Send failed');
  });
});
