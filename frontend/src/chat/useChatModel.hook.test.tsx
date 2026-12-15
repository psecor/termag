// @vitest-environment jsdom
// The model control of a defaulted ask thread's chat (history's `modelDefaulted`, backend services/askDefault.ts):
// choosing the model it shows pins it, and a pending pick can always be taken back to following the default.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it } from 'vitest';
import { useChatModel } from './useChatModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KIMI = 'accounts/fireworks/models/kimi-k3';
type Hook = ReturnType<typeof useChatModel>;

function mount(chatId: string, initialCurrent?: Parameters<typeof useChatModel>[2]): { now: () => Hook } {
  let hook: Hook | null = null;
  function Probe() { hook = useChatModel(chatId, undefined, initialCurrent); return null; }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
  return { now: () => hook! };
}

beforeEach(() => localStorage.clear());

it("a defaulted chat: its model pins, another pick and back follows the default again, and nothing is stored for that", () => {
  const h = mount('chat-1');
  act(() => h.now().reported(KIMI, 'fireworks', true));
  const shown = h.now().model!;
  expect(shown).toContain(KIMI);
  expect(h.now().pick).toBeNull();
  // Choosing the default's own model pins it: a pick that rides on the next message.
  act(() => h.now().choose(shown));
  expect(h.now().pick).toBe(shown);
  expect(localStorage.getItem('termag.chatModel.chat-1')).toBe(shown);
  // Choosing it again takes the pin back: the thread follows its default.
  act(() => h.now().choose(shown));
  expect(h.now().pick).toBeNull();
  // Another model, then back to the default's: the pick is canceled, never turned into a pin.
  act(() => h.now().choose('opus'));
  expect(h.now().pick).toBe('opus');
  act(() => h.now().choose(shown));
  expect(h.now().pick).toBeNull();
  expect(localStorage.getItem('termag.chatModel.chat-1')).toBeNull();
});

it("starts on the remembered model, and an unsent pick never becomes the session's (Cursor Bugbot, #2522)", () => {
  const h = mount('chat-3', `fireworks:${KIMI}`);
  expect(h.now().current).toBe(`fireworks:${KIMI}`);
  expect(h.now().model).toBe(`fireworks:${KIMI}`);
  act(() => h.now().reported(KIMI, 'fireworks'));
  // A pick rides on the composer's view, never on the session's model.
  act(() => h.now().choose('sonnet'));
  expect(h.now().model).toBe('sonnet');
  expect(h.now().current).toBe(`fireworks:${KIMI}`);
  // Sending it makes it the session's.
  act(() => h.now().sent('sonnet'));
  expect(h.now().current).toBe('sonnet');
  expect(h.now().model).toBe('sonnet');
});

it('a chat whose model is its own: choosing it is no pick, as before', () => {
  const h = mount('chat-2');
  act(() => h.now().reported('opus'));
  act(() => h.now().choose('opus'));
  expect(h.now().pick).toBeNull();
  act(() => h.now().choose('haiku'));
  act(() => h.now().choose('opus'));
  expect(h.now().pick).toBeNull();
});
