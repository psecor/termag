// Multiplayer chat in the transcript and composer (mock v3.2 screens 3, 5 and 6):
// each human message's name head ("You" for your own), the header's "on Jo's termag-12" pill with the box asleep
// or waking, the line under a held message while a member's send wakes the box or waits for its owner, and who's
// typing, on its own line above the agent's status. All of it reads the chat's one People poll
// (chat/useChatPeople.ts) and draws nothing in a chat with only its owner in it.
import React from 'react';
import { ProgressBar } from '@launchpad-ui/components';
import type { ChatContinuation } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';
import { BoxPill } from '../../components/BoxPill';
import { chatHasOthers, firstName, typingLine, typingOthers } from '../../chat/chatPeople';
import { useChatPeopleContext, type ChatSenders } from '../../chat/useChatPeople';
import { boxWords, PersonAv } from './ChatPeople';
import './multiplayer.css';

export interface SenderHead { userId: string; name: string; mine: boolean }

/**
 * Whom a message's head names: someone in People now, by id, with People's name for them. A sender line naming
 * anyone else draws no head (the contract: a name the line claims isn't drawn); `known` is a name the orchestrator
 * itself gave (a held message's `from`), used when People doesn't list them.
 */
export function senderHead(senders: ChatSenders | null, userId: string | null | undefined, known?: string): SenderHead | null {
  if (!senders || !userId) return null;
  const name = senders.names.get(userId) ?? known;
  return name ? { userId, name, mine: userId === senders.viewerId } : null;
}

/**
 * A user bubble's head. A pending bubble this view sent is the viewer's own, which has no sender line until the box
 * takes it; one the box's queue gave back could be anyone's, so it has none until it goes in. One that went in without
 * a line gets none either: it's older, from a box without chat-sender-v1, or a project share's, so no name is guessed.
 */
export function userHead(senders: ChatSenders | null, item: { from?: { id: string; name: string } | null; pending?: boolean; fromQueue?: boolean }): SenderHead | null {
  const own = item.pending === true && !item.fromQueue;
  return senderHead(senders, item.from?.id ?? (own ? senders?.viewerId : null), own ? 'You' : item.from?.name);
}

/**
 * Whether a bubble with no head is drawn as someone else's: one that went in without a sender line, seen by anyone
 * but the owner. A member's own messages always carry the line, so it isn't theirs, and it shouldn't look it.
 */
export function unnamedOthers(senders: ChatSenders | null, item: { from?: unknown; pending?: boolean }): boolean {
  return !!senders && senders.viewerId !== senders.ownerId && !item.from && !item.pending;
}

function clock(at: string): string | null {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The head over a human message: their avatar, their name or "You", a tag (People only), and when. */
export function MessageHead({ head, at, tag }: { head: SenderHead; at?: string | null; tag?: React.ReactNode }) {
  const time = at ? clock(at) : null;
  return (
    <div className="mpc-from">
      <PersonAv userId={head.userId} name={head.name} />
      <span className="mpc-from-name">{head.mine ? 'You' : head.name}</span>
      {tag}
      {time && <span className="mpc-from-time">{time}</span>}
    </div>
  );
}

export type BoxState = 'asleep' | 'waking' | null;

/**
 * Where the chat's box stands, as the pill says it: waking while a send starts it, asleep while it's down. Read from
 * the continuation (a member's view has no box of its own) and, for the owner, the box's status.
 */
export function chatBoxState(c: ChatContinuation | null | undefined, status: string | null | undefined): BoxState {
  if (c?.wake || c?.phase === 'starting' || c?.phase === 'starting-box' || status === 'starting' || status === 'pending') return 'waking';
  if (status === 'stopped' || status === 'stopping' || status === 'hibernated' || status === 'hibernating') return 'asleep';
  return null;
}

/** The header's pill in a chat with others in it: "on termag-12" for its owner, "on Jo's termag-12" for the rest. */
export function ChatOnBox({ instanceId, boxName, state }: { instanceId?: string | null; boxName?: string | null; state: BoxState }) {
  const ctx = useChatPeopleContext();
  const { user } = useAuth();
  const people = ctx?.people;
  if (!people || !chatHasOthers(people)) return null;
  const owner = people.owner.id === user?.id;
  return (
    <BoxPill instanceId={instanceId} className="mpc-on-box" label={`on ${boxWords(people, user?.id, boxName)}`}
      title="Every turn runs here, with the owner's Claude login and spend"
      lead={owner ? null : <PersonAv userId={people.owner.id} name={people.owner.name} />}
      after={state && <span className="mpc-box-state" data-state={state}> · {state}</span>} />
  );
}

/**
 * Whether the box line goes under the transcript: there are held messages to show, or this viewer's own send is on
 * screen as its pending bubble (heldToShow leaves out the held copy of it, so a sender would otherwise see none).
 */
export function boxLineShows(heldShown: readonly unknown[], items: readonly { kind: string; pending?: boolean }[]): boolean {
  return heldShown.length > 0 || items.some(it => it.kind === 'user' && it.pending === true);
}

/**
 * The line under a held message while a send wakes the box: a member's message always wakes it (no Can wake, #2706).
 * Nothing otherwise.
 */
export function ChatBoxLine({ continuation, boxName }: { continuation: ChatContinuation | null | undefined; boxName?: string | null }) {
  const ctx = useChatPeopleContext();
  const { user } = useAuth();
  const people = ctx?.people;
  if (!people || !chatHasOthers(people) || !continuation) return null;
  const box = boxWords(people, user?.id, boxName);
  const owner = firstName(people.owner.name);
  const { wake } = continuation;
  if (wake) {
    const byMe = wake.by.userId === user?.id;
    const text = byMe
      ? `Waking ${box} for your message · about a minute · ${owner} gets a note that you woke it`
      : `${firstName(wake.by.name)}'s message is waking ${box} · about a minute`;
    return (
      <div className="mpc-boxline" role="status">
        <ProgressBar variant="spinner" size="small" isIndeterminate aria-label="Waking the box" />
        <span>{text}</span>
      </div>
    );
  }
  return null;
}

/** A held message's note in a multiplayer chat, or null to keep the chat's own. `box` is the box's bare name. */
export function heldNote(continuation: ChatContinuation | null | undefined, box: string, sentBy: SenderHead | null, viewerOwns: boolean): string | null {
  if (continuation?.wake) return `goes in as soon as ${box} is up`;
  if (viewerOwns && sentBy && !sentBy.mine && !continuation?.phase) return `waiting for you to start ${box}`;
  return null;
}

/** Who else is typing, on its own line above the agent's status. Always mounted in a shared chat, so it's announced. */
export function TypingLine() {
  const ctx = useChatPeopleContext();
  const { user } = useAuth();
  const people = ctx?.people ?? null;
  if (!people || !chatHasOthers(people)) return null;
  const typing = typingOthers(people, user?.id);
  return (
    <div className="mpc-typing" aria-live="polite" data-on={typing.length > 0 || undefined}>
      {typing.length > 0 && (
        <>
          {typing.slice(0, 3).map(p => <PersonAv key={p.userId} userId={p.userId} name={p.name} />)}
          <span>{typingLine(typing)}</span>
          <span className="mpc-dots" aria-hidden="true"><i /><i /><i /></span>
        </>
      )}
    </div>
  );
}
