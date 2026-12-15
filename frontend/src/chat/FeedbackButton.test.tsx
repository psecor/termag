// @vitest-environment jsdom
// The chat composer's Send feedback (FeedbackButton.tsx): the
// button opens a popover; Send posts the text with the chat, thanks the person
// and closes; an error shows inline and keeps the text.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../services/api', () => ({ feedbackApi: api }));
vi.mock('../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

import { FEEDBACK_MAX, FEEDBACK_TOOLTIP, FeedbackButton, THANKS_MS, feedbackError } from './FeedbackButton';

let root: Root;
let el: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  api.send.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  el.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); });
const popover = () => document.querySelector<HTMLElement>('.chat-feedback-pop');
const textarea = () => popover()?.querySelector<HTMLTextAreaElement>('textarea') ?? null;
const button = (label: string) => [...popover()!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)!;

async function mount() {
  await act(async () => root.render(<FeedbackButton projectId="p1" workstream="fix-x" />));
}

async function open() {
  const trigger = el.querySelector<HTMLButtonElement>(`button[aria-label="${FEEDBACK_TOOLTIP}"]`)!;
  await act(async () => { trigger.click(); });
  await settle();
}

async function type(text: string) {
  const box = textarea()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('FeedbackButton', () => {
  it('opens a popover with an empty box, Send disabled until there is text', async () => {
    await mount();
    expect(popover()).toBeNull();
    await open();
    expect(popover()).not.toBeNull();
    expect(popover()!.classList.contains('lp-theme')).toBe(true);
    expect(textarea()!.placeholder).toBe('What should the termag team know?');
    expect(textarea()!.maxLength).toBe(FEEDBACK_MAX);
    expect(button('Send').disabled).toBe(true);
    await type('   ');
    expect(button('Send').disabled).toBe(true);
    await type('Asks should show progress');
    expect(button('Send').disabled).toBe(false);
  });

  it('sends the text with the chat, thanks them, then closes', async () => {
    api.send.mockResolvedValue({ id: 'fb1' });
    await mount();
    await open();
    await type('  Asks should show progress  ');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { button('Send').click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(api.send).toHaveBeenCalledWith('Asks should show progress', 'p1', 'fix-x');
    expect(popover()!.querySelector('[role="status"]')!.textContent).toBe('Thanks: the team will read it.');
    await act(async () => { vi.advanceTimersByTime(THANKS_MS); });
    vi.useRealTimers();
    await settle();
    expect(popover()).toBeNull();
    // Opened again, the box is empty: it was sent.
    await open();
    expect(textarea()!.value).toBe('');
  });

  it('keeps the text and says why when the send fails', async () => {
    api.send.mockRejectedValue({ response: { status: 429, data: { code: 'rate_limited' } } });
    await mount();
    await open();
    await type('The sidebar is confusing');
    await act(async () => { button('Send').click(); });
    await settle();
    expect(popover()!.querySelector('[role="alert"]')!.textContent).toBe("That's a lot of feedback this hour. Try again later.");
    expect(textarea()!.value).toBe('The sidebar is confusing');
    expect(button('Send').disabled).toBe(false);
  });

  it('keeps a draft across Cancel', async () => {
    await mount();
    await open();
    await type('Half a thought');
    await act(async () => { button('Cancel').click(); });
    await settle();
    expect(popover()).toBeNull();
    expect(api.send).not.toHaveBeenCalled();
    await open();
    expect(textarea()!.value).toBe('Half a thought');
  });

  it('says what went wrong: offline, the limit, the server\'s reason, anything else', () => {
    expect(feedbackError(new Error('Network Error'))).toBe("Couldn't reach termag. Check your connection and try again.");
    expect(feedbackError({ response: { status: 429 } })).toMatch(/a lot of feedback this hour/);
    expect(feedbackError({ response: { status: 400, data: { error: 'body is at most 5000 characters' } } })).toBe("Couldn't send it: body is at most 5000 characters.");
    expect(feedbackError({ response: { status: 500 } })).toBe("Couldn't send it. Try again in a moment.");
  });
});
