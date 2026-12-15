// People-only messages in a shared chat (mock
// ~/.atrium/hq/.termy/mocks/people-only-send/). The composer's chip says who a message goes to: the agent (as today)
// or People only, which posts to the people in the chat and never wakes the box. The pick is the person's, per chat,
// kept in this browser until they change it. The messages come from their own list (GET …/chat/people-messages), read
// again whenever the members poll's `peopleOnlyLatest` moves, and are drawn among the transcript by when they were sent.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { chatPeopleApi, type ChatPeopleAnswer, type PeopleOnlyMessage } from '../services/api';
import type { ChatItem } from './sdkChat';
import type { ChatSender } from './chatSender';
import { chatHasOthers, isNotFound } from './chatPeople';
import type { ChatPeopleState } from './useChatPeople';

/** How soon a failed read of the people-only list tries again. */
export const PEOPLE_RETRY_MS = 5_000;
/** The longest people-only message the orchestrator takes (backend services/chatPeopleMessages.ts PEOPLE_TEXT_MAX). */
export const PEOPLE_TEXT_MAX = 20_000;

export type Recipient = 'agent' | 'people';

const PICK_PREFIX = 'termag:chat-to:';

/** Where the person's pick for one chat is kept: theirs, per chat. */
export function recipientKey(viewerId: string, projectId: string, workstream: string): string {
  return `${PICK_PREFIX}${viewerId}:${projectId}/${workstream}`;
}

function store(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function readRecipient(key: string | null): Recipient {
  if (!key) return 'agent';
  try { return store()?.getItem(key) === 'people' ? 'people' : 'agent'; } catch { return 'agent'; }
}

function writeRecipient(key: string, r: Recipient): void {
  try {
    if (r === 'people') store()?.setItem(key, 'people');
    else store()?.removeItem(key);
  } catch { /* private mode: the pick lasts this view */ }
}

/** Each person's role, as the transcript's heads read it. */
function roleOf(people: ChatPeopleAnswer | null, userId: string): ChatSender['role'] {
  if (!people || people.owner.id === userId) return 'owner';
  return people.shares.some(s => s.userId === userId) ? 'share' : 'member';
}

/** A people-only message as a transcript item: a user bubble with its sender, marked people-only. */
export function peopleOnlyItem(m: PeopleOnlyMessage, people: ChatPeopleAnswer | null): Extract<ChatItem, { kind: 'user' }> {
  return { kind: 'user', key: `people:${m.id}`, text: m.text, at: m.at, peopleOnly: true, from: { id: m.from.userId, name: m.from.name, role: roleOf(people, m.from.userId) } };
}

function timeOf(at: string | undefined): number | null {
  if (!at) return null;
  const t = Date.parse(at);
  return Number.isNaN(t) ? null : t;
}

/**
 * The transcript's items with the people-only messages among them, each just before the first message to the agent
 * sent after it (by `at`; one still pending counts as now), else at the end. Nothing changes with none.
 */
export function withPeopleOnly(items: ChatItem[], messages: readonly PeopleOnlyMessage[], people: ChatPeopleAnswer | null): ChatItem[] {
  if (!messages.length) return items;
  const out: ChatItem[] = [];
  let m = 0;
  const sorted = [...messages].sort((a, b) => (timeOf(a.at) ?? 0) - (timeOf(b.at) ?? 0));
  for (const it of items) {
    // A message still on its way (pending, no time yet) is newer than every people-only message already posted.
    const t = it.kind !== 'user' ? null : it.pending && !it.at ? Number.POSITIVE_INFINITY : timeOf(it.at);
    while (t != null && m < sorted.length && (timeOf(sorted[m].at) ?? 0) <= t) out.push(peopleOnlyItem(sorted[m++], people));
    out.push(it);
  }
  while (m < sorted.length) out.push(peopleOnlyItem(sorted[m++], people));
  return out;
}

export interface PeopleOnlyState {
  /** The chip shows: the chat has someone besides its owner (a member, an invitee or a share). */
  shown: boolean;
  /** Where the next message goes: always the agent where the chip doesn't show. */
  recipient: Recipient;
  setRecipient: (r: Recipient) => void;
  messages: PeopleOnlyMessage[];
  /** Posts one; true when it went. */
  post: (text: string) => Promise<boolean>;
  /** Why the last post didn't go, or null. */
  error: string | null;
  /** The chat's agent, as the transcript's "also read" line names it. */
  agentName: string;
  /** The others in the chat by first name, for the placeholder. */
  others: string[];
}

export const PeopleOnlyContext = createContext<PeopleOnlyState | null>(null);

export function usePeopleOnlyContext(): PeopleOnlyState | null {
  return useContext(PeopleOnlyContext);
}

function newSendId(): string {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  return c?.randomUUID ? c.randomUUID() : `po-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The open chat's people-only state, or null with the flag off (useChatPeople's null). */
export function usePeopleOnly(state: ChatPeopleState | null, viewerId: string | null | undefined, agentName: string): PeopleOnlyState | null {
  const people = state?.people ?? null;
  const projectId = state?.projectId ?? '';
  const workstream = state?.workstream ?? '';
  const shown = chatHasOthers(people);
  const key = viewerId && projectId ? recipientKey(viewerId, projectId, workstream) : null;
  const [pick, setPick] = useState<Recipient>(() => readRecipient(key));
  useEffect(() => { setPick(readRecipient(key)); }, [key]);
  const setRecipient = useCallback((r: Recipient) => { setPick(r); if (key) writeRecipient(key, r); }, [key]);

  const [messages, setMessages] = useState<PeopleOnlyMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  // This viewer's posts since the chat opened: a read that left one out (it began before the post) still shows it.
  const posted = useRef<PeopleOnlyMessage[]>([]);
  useEffect(() => { setMessages([]); setError(null); posted.current = []; }, [projectId, workstream]);
  const latest = people?.peopleOnlyLatest ?? null;
  const reads = useRef(0);
  // A failed read tries again on its own: the members poll's marker stays the same until someone posts (Bugbot, #2800).
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!state || !latest) return undefined;
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const n = ++reads.current;
    chatPeopleApi.peopleMessages(projectId, workstream)
      .then(list => { if (live && n === reads.current) setMessages(withPosted(list, posted.current)); })
      .catch(() => { if (live) again = setTimeout(() => setRetry(r => r + 1), PEOPLE_RETRY_MS); });
    return () => { live = false; if (again) clearTimeout(again); };
  }, [state != null, projectId, workstream, latest, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  // The chat the hook is on now, so a post that finishes after a switch lands nowhere (Bugbot, #2800).
  const chatNow = useRef(`${projectId}/${workstream}`);
  chatNow.current = `${projectId}/${workstream}`;
  // A retry of the same words in the same chat goes with the failed try's send id, so a post the server stored but
  // whose answer was lost is taken once (Bugbot, #2800).
  const unsent = useRef<{ chat: string; text: string; sendId: string } | null>(null);
  const post = useCallback(async (text: string) => {
    if (!projectId) return false;
    const chat = `${projectId}/${workstream}`;
    setError(null);
    const again = unsent.current;
    const sendId = again && again.chat === chat && again.text === text ? again.sendId : newSendId();
    unsent.current = { chat, text, sendId };
    try {
      const m = await chatPeopleApi.postPeopleMessage(projectId, workstream, text, sendId);
      if (unsent.current?.sendId === sendId) unsent.current = null;
      if (chatNow.current !== chat) return true;
      // Kept beside the list, so a read on its way that began before this post (and leaves it out) still shows it;
      // a read that began after keeps its own list (Bugbot, #2800).
      posted.current = [...posted.current.filter(x => x.id !== m.id), m];
      setMessages(list => withPosted(list, [m]));
      return true;
    } catch (err) {
      setError(isNotFound(err) ? "This chat isn't reachable any more." : 'Not sent. Try again.');
      return false;
    }
  }, [projectId, workstream]);

  const others = useMemo(() => {
    if (!people) return [];
    const all = [{ id: people.owner.id, name: people.owner.name }, ...people.members.filter(m => m.status === 'joined').map(m => ({ id: m.userId, name: m.name })), ...people.shares.map(s => ({ id: s.userId, name: s.name }))];
    return all.filter(p => p.id !== viewerId).map(p => p.name.split(/\s+/)[0] || p.name);
  }, [people, viewerId]);

  return useMemo(() => (state ? {
    shown, recipient: shown ? pick : 'agent', setRecipient, messages, post, error, agentName, others,
  } : null), [state, shown, pick, setRecipient, messages, post, error, agentName, others]);
}

/** A read's list with this viewer's own posts it doesn't have yet, in time order. */
export function withPosted(list: readonly PeopleOnlyMessage[], mine: readonly PeopleOnlyMessage[]): PeopleOnlyMessage[] {
  const missing = mine.filter(m => !list.some(x => x.id === m.id));
  if (!missing.length) return [...list];
  return [...list, ...missing].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** "Jo and Priya", "Jo, Priya and Sam", or "the people here". */
export function namesList(names: readonly string[]): string {
  if (!names.length) return 'the people here';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The composer's placeholder on People only. */
export function peopleOnlyPlaceholder(s: Pick<PeopleOnlyState, 'others' | 'agentName'>): string {
  return `Message ${namesList(s.others)}. ${s.agentName} won't answer.`;
}

/** The line under a message that went to the agent with people-only messages ahead of it. */
export function alsoReadLine(agentName: string, n: number): string {
  return n === 1 ? `${agentName} also read the people-only message above` : `${agentName} also read the ${n} people-only messages above`;
}

