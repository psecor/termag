// Who is in a chat, read from GET …/chat/members while the chat is open.
// Behind chat-multiplayer-enabled: off, nothing is asked. Every 2 s while anyone but the owner is in it or
// invited (the contract's rate, so here and typing stay current), else every 15 s, so the owner sees someone
// join. Nothing while the tab is hidden. A 404 is `gone`: the chat isn't the caller's to reach, which a member
// who was removed sees (pages/chat/ChatRemoved.tsx). The answer is shared through ChatPeopleContext, so the
// header, the transcript and the composer read the one poll.
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { chatPeopleApi, type ChatPeopleAnswer } from '../services/api';
import { FLAGS, useFlag } from '../flags';
import { chatHasOthers, chatPeopleIn, isNotFound, senderPairs } from './chatPeople';

export const PEOPLE_FAST_MS = 2_000;
export const PEOPLE_SLOW_MS = 15_000;

export interface ChatPeopleState {
  projectId: string;
  workstream: string;
  /** The last answer; null until the first, and when the chat has no people route (an ask's, an automation's). */
  people: ChatPeopleAnswer | null;
  /** The route answered 404 after answering before: the caller lost the chat (removed, or the owner's flag went off). */
  gone: boolean;
  /** Read again now (after an invite, a switch, a removal). */
  reload: () => void;
  /** Put an answer in place at once, before the next read confirms it. */
  patch: (f: (a: ChatPeopleAnswer) => ChatPeopleAnswer) => void;
}

export const ChatPeopleContext = createContext<ChatPeopleState | null>(null);

/** The open chat's people, or null outside a chat or with the flag off. */
export function useChatPeopleContext(): ChatPeopleState | null {
  return useContext(ChatPeopleContext);
}

export function useChatPeople(projectId: string, workstream: string): ChatPeopleState | null {
  const on = useFlag(FLAGS.chatMultiplayer, false);
  const [people, setPeople] = useState<ChatPeopleAnswer | null>(null);
  const [gone, setGone] = useState(false);
  const [tick, setTick] = useState(0);
  const seen = useRef(false);
  const reads = useRef(0);
  useEffect(() => { setPeople(null); setGone(false); seen.current = false; }, [projectId, workstream]);

  const fast = chatHasOthers(people);
  useEffect(() => {
    if (!on) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    let stopped = false;
    const read = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { schedule(); return; }
      const n = ++reads.current;
      chatPeopleApi.list(projectId, workstream)
        .then(a => {
          if (!live || n !== reads.current) return;
          seen.current = true;
          setGone(false);
          setPeople(a);
        })
        .catch(err => {
          if (!live || n !== reads.current) return;
          if (isNotFound(err)) {
            // A chat that never had a people route (an ask's, an automation's, the owner's flag off) isn't asked again.
            if (!seen.current) stopped = true;
            else setGone(true);
            setPeople(null);
          }
        })
        .finally(() => { if (live && !stopped) schedule(); });
    };
    const schedule = () => {
      if (!live) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(read, fast ? PEOPLE_FAST_MS : PEOPLE_SLOW_MS);
    };
    read();
    const back = () => { if (document.visibilityState === 'visible' && !stopped) read(); };
    document.addEventListener('visibilitychange', back);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
    };
  }, [on, projectId, workstream, fast, tick]);

  const reload = useCallback(() => setTick(t => t + 1), []);
  const patch = useCallback((f: (a: ChatPeopleAnswer) => ChatPeopleAnswer) => setPeople(p => (p ? f(p) : p)), []);
  return React.useMemo(() => (on ? { projectId, workstream, people, gone, reload, patch } : null), [on, projectId, workstream, people, gone, reload, patch]);
}

export const TYPING_BEAT_MS = 3_000;

/**
 * The composer's typing heartbeat (POST …/chat/presence): `true` every 3 s while it has text, and `false` once when
 * it stops, whatever stops it: the text emptying (a send does), the chat changing or closing, or the others leaving
 * (Bugbot, #2687). Posted in order, so a slow heartbeat never lands after the stop. Only in a chat with someone else
 * in it; an orchestrator without the route (404) isn't asked again.
 */
export function useTypingPresence(state: ChatPeopleState | null, text: string): void {
  const typing = text.trim().length > 0;
  const others = chatHasOthers(state?.people ?? null);
  const projectId = state?.projectId;
  const workstream = state?.workstream;
  const dead = useRef(false);
  const chain = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!projectId || !workstream || !others || !typing || dead.current) return undefined;
    const post = (t: boolean) => {
      chain.current = chain.current
        .then(() => (dead.current ? undefined : chatPeopleApi.presence(projectId, workstream, t)))
        .catch(err => { if (isNotFound(err)) dead.current = true; });
    };
    post(true);
    const id = setInterval(() => post(true), TYPING_BEAT_MS);
    return () => { clearInterval(id); post(false); };
  }, [projectId, workstream, others, typing]);
}

/** Who may be named on a message: everyone in People now, by id, the viewer and the owner. Stable while they don't change. */
export interface ChatSenders {
  viewerId: string | null;
  /** The chat's owner: a message without a sender line, seen by anyone else, isn't drawn as theirs (unnamedOthers). */
  ownerId: string | null;
  names: ReadonlyMap<string, string>;
}

export const ChatSendersContext = createContext<ChatSenders | null>(null);

/**
 * The senders' directory from People's answer: null until it says the chat has anyone but its owner, or `othersSent`
 * (the transcript holds someone else's message: a chat whose members have all been removed or left keeps their heads).
 */
export function useChatSenders(state: ChatPeopleState | null, viewerId: string | null | undefined, othersSent = false): ChatSenders | null {
  const people = state?.people ?? null;
  const pairs = senderPairs(people, othersSent);
  const key = pairs ? JSON.stringify([viewerId ?? null, people?.owner.id ?? null, pairs]) : '';
  return React.useMemo(() => {
    if (!key) return null;
    const [viewer, owner, list] = JSON.parse(key) as [string | null, string | null, Array<[string, string]>];
    return { viewerId: viewer, ownerId: owner, names: new Map(list) };
  }, [key]);
}
