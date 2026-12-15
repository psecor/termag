// The model an open chat's composer shows: what the chat runs on now (its
// history's `model`), or a pick that has not been sent yet. A pick rides on
// the next message (backend routes/chat.ts), which makes it the chat's model
// from that turn on; until then it is kept in this browser, so a reload
// still shows it.
//
// Until history reports, the control is not ready: the display is a
// placeholder, not a guess at the tier (a Sonnet/Opus/Haiku session must not
// look like it is running on a different one), and a choice is not stored.
// A message sent in that window omits `model`, so the backend keeps the
// project's tier.
import { useCallback, useEffect, useRef, useState } from 'react';
import { chatModelFromWire, parseChatModelId, type ChatModelId, type VercelHarness } from './composer';

const key = (chatId: string) => `termag.chatModel.${chatId}`;

export function readModelPick(chatId: string, vercelHarness?: VercelHarness): ChatModelId | null {
  try {
    return parseChatModelId(localStorage.getItem(key(chatId)), vercelHarness);
  } catch { return null; }
}

/** Also New session's, for a worktree chat: its first message runs on the model picked there. */
export function writeModelPick(chatId: string, id: ChatModelId | null) {
  try {
    if (id) localStorage.setItem(key(chatId), id);
    else localStorage.removeItem(key(chatId));
  } catch { /* the pick still holds for this page */ }
}

/**
 * What the composer shows for the model control. A pending pick wins; else
 * the known tier; else null (history has not reported yet).
 */
export function chatModelView(pick: ChatModelId | null, current: ChatModelId | null): ChatModelId | null {
  return pick ?? current;
}

/**
 * Whether the control may store a choice. Until history has reported, a
 * click must not create a pick (the wrong tier would look selected and
 * switch the session on the next send).
 */
export function chatModelCanChoose(known: boolean): boolean {
  return known;
}

/**
 * The pick a choice of `id` leaves. Another model is a pick. The model the chat runs on now cancels a pending pick,
 * so nothing rides on the next message, as in any chat. With none pending, where that model is only an ask thread's
 * default (history's `modelDefaulted`, backend services/askDefault.ts), choosing it pins it: the composer then says
 * "From your next message", and choosing it again goes back to following the default (Devin, #2308).
 */
export function chatModelChoice(id: ChatModelId, current: ChatModelId, defaulted: boolean, pending: ChatModelId | null): ChatModelId | null {
  if (id !== current) return id;
  if (pending !== null) return null;
  return defaulted ? id : null;
}

export function useChatModel(chatId: string, vercelHarness?: VercelHarness, initialCurrent: ChatModelId | null = null) {
  // `current` starts at what the chat was remembered on when this view mounted (initialCurrent,
  // kept in a ref: a later rememberChrome write must not reset it), so a notice about its turns
  // names the session's model from the first paint, before the history reports again.
  const seed = useRef(initialCurrent);
  const [current, setCurrent] = useState<ChatModelId | null>(seed.current);
  const [known, setKnown] = useState(false);
  // The current model is an ask thread's default, not a choice (history's `modelDefaulted`).
  const [defaulted, setDefaulted] = useState(false);
  const [pick, setPick] = useState<ChatModelId | null>(() => readModelPick(chatId, vercelHarness));
  useEffect(() => {
    setCurrent(seed.current);
    setKnown(false);
    setDefaulted(false);
    setPick(readModelPick(chatId, vercelHarness));
  }, [chatId, vercelHarness]);

  const choose = useCallback((id: ChatModelId) => {
    if (!chatModelCanChoose(known) || current == null) return;
    const next = chatModelChoice(id, current, defaulted, pick);
    setPick(next);
    writeModelPick(chatId, next);
  }, [chatId, current, known, defaulted, pick]);

  /** The history said what the chat runs on (its `model` and `backend`, and whether that is only a default). Absent model → Sonnet. */
  const reported = useCallback((wire: unknown, backend?: unknown, isDefault = false) => {
    setCurrent(chatModelFromWire(wire, backend, vercelHarness) ?? 'sonnet');
    setDefaulted(isDefault);
    setKnown(true);
  }, [vercelHarness]);

  /** A message carrying `id` went in: it is the chat's model now. */
  const sent = useCallback((id: ChatModelId) => {
    setCurrent(id);
    setDefaulted(false);
    setKnown(true);
    setPick(p => (p === id ? null : p));
    if (readModelPick(chatId, vercelHarness) === id) writeModelPick(chatId, null);
  }, [chatId, vercelHarness]);

  /** Forget a pending pick (one the picker no longer offers); the chat's own model stays. */
  const drop = useCallback(() => {
    setPick(null);
    writeModelPick(chatId, null);
  }, [chatId]);

  return {
    model: chatModelView(pick, current),
    /** The model the session runs on (the history's, or a pick already sent): what a notice about its turns names, never an unsent pick (Cursor Bugbot, #2522). */
    current,
    pick,
    drop,
    /** History has reported; the control may change the model. */
    ready: known,
    choose,
    reported,
    sent,
  };
}
