// Lab's nudge toward the chat view

import type { UiMode } from '../chat/uiMode';

export const CHAT_NUDGE_COPY = {
  title: "Try the chat view",
  description: "It's the easiest way to work with your agents: one chat per session, with a terminal, files or a browser beside it when you need one. Switching makes it your default.",
  switch: 'Switch to chat',
  dismiss: 'Not now',
  spotlight: "You can switch to the chat view from here anytime.",
  spotlightDone: 'Got it',
} as const;

/**
 * Whether Lab shows the toast: the server says it hasn't been answered (the
 * field is absent from an older orchestrator, so nothing shows), and the
 * person's kept choice is Lab. Someone whose choice is the
 * chat and who came to Lab on a deep link isn't asked again. Someone who
 * turned on Start in Lab has chosen Lab already, and for them the toast's
 * promise (switching makes the chat the default) would not hold.
 */
export function shouldShowChatNudge(i: { dismissed: boolean | undefined; mode: UiMode; startInLab: boolean | undefined }): boolean {
  return i.dismissed === false && i.mode === 'full' && !i.startInLab;
}
