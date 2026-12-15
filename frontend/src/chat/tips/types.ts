// Composer tips: what a tip is. A tip is data in registry.ts; the card, its slot, Snooze,
// Dismiss, the confirm and the rules (pickTip.ts) are shared.
import type { ReactNode } from 'react';
import type { ChatTrust, PreferencesPatch } from '../../services/api';
import type { Project, User } from '../../types';
import type { ChatState } from '../sdkChat';

/** What a tip's `when` may read: what the chat and /auth/me already hold. */
export interface TipContext {
  user: User;
  project: Project;
  chat: ChatState;
  /** The session's permission tier, as GET …/chat/trust says it (its `mode`); null until it answers. */
  trust: ChatTrust | null;
  /** The chat's agent is Claude Code (chat/simpleChat.ts chatAgentOf). */
  claudeCode: boolean;
  now: number;
  /** Saves the person's preferences and updates /auth/me's user (AuthContext.updatePreferences); throws when refused. */
  savePreferences: (patch: PreferencesPatch) => Promise<unknown>;
}

/** A tip applies now. `at` is when the thing it's about happened (ms): a tip snoozed past `at` waits for the next one. */
export interface TipMoment {
  at: number;
}

export interface TipCopy {
  title: string;
  body: ReactNode;
  /** The primary button's words. */
  action: string;
}

export interface Tip<M extends TipMoment = TipMoment> {
  /** The key its state is kept under on the server (lower-case words and dashes). Never reuse one. */
  id: string;
  /** Higher wins when two apply at once. */
  priority: number;
  /** Pure: whether it applies in this chat now, and the numbers its copy uses. */
  when(ctx: TipContext): M | null;
  /** The card's words; the phone's are shorter. */
  copy(moment: M, phone: boolean): TipCopy;
  /** The primary button. A throw keeps the card and says it didn't go. */
  act(ctx: TipContext): Promise<void>;
  /** The confirm's Undo: put back what `act` changed. */
  undo(ctx: TipContext): Promise<void>;
  /** The confirm after `act`, and the setting it links to (a path under the app, e.g. /settings/chat). */
  done: { title: string; body: string; settings: { label: string; href: string } };
}
