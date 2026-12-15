// The chats other people invited this person into: the invites waiting on
// them (GET /api/chat-invites) and the chats they joined (GET /api/chat-memberships), read once for the
// sidebar's invite list and Shared with me, the invite's card, and the route that opens a member's chat.
// A member's chats never come from GET /api/projects, so this store is the only place the browser knows of
// them. Read on first use, every 30 s while the tab is visible, when it comes back into view, and on demand
// (after an accept). Behind chat-multiplayer-enabled: off, nothing is read.
import { useEffect, useSyncExternalStore } from 'react';
import { chatPeopleApi, type ChatInviteView, type ChatMembershipEnded, type ChatMembershipView } from '../services/api';
import { FLAGS, useFlag } from '../flags';
import type { AgentProvider, Project } from '../types';

export const MEMBERSHIPS_POLL_MS = 30_000;

export interface ChatMembershipsSnapshot {
  loaded: boolean;
  invites: ChatInviteView[];
  chats: ChatMembershipView[];
  ended: ChatMembershipEnded[];
}

const EMPTY: ChatMembershipsSnapshot = { loaded: false, invites: [], chats: [], ended: [] };
/** How soon a first read that failed tries again. */
export const MEMBERSHIPS_RETRY_MS = 5_000;

let snapshot: ChatMembershipsSnapshot = EMPTY;
const listeners = new Set<() => void>();
// Each chat's title as this person last had it, by membership: ended[] carries none, since a former member mustn't
// see a rename (#2690). A chat that only drops out of chats[] isn't an ending (its owner may have archived
// it): only an ended[] entry is.
const titles = new Map<string, string>();
const endedListeners = new Set<(e: ChatMembershipEnded) => void>();

/** Told once for each chat the person is removed from while this tab is open (the "Jo removed you" toast, the open chat's draft), before the lists change. */
export function onChatRemoved(l: (e: ChatMembershipEnded) => void): () => void {
  endedListeners.add(l);
  return () => { endedListeners.delete(l); };
}

/** The endings this read newly says, for chats the last read had the person in: each is told once (the toast). */
export function newlyEnded(before: readonly ChatMembershipView[], ended: readonly ChatMembershipEnded[]): ChatMembershipEnded[] {
  return ended.filter(e => before.some(c => c.memberId === e.memberId));
}
let reads = 0;
let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function emit(next: ChatMembershipsSnapshot) {
  snapshot = next;
  for (const l of listeners) l();
}

/** Read both lists again now; the newest read wins. */
export function reloadChatMemberships(): Promise<void> {
  const n = ++reads;
  return Promise.all([chatPeopleApi.invites(), chatPeopleApi.memberships()])
    .then(([invites, m]) => {
      if (n !== reads) return;
      for (const c of m.chats) titles.set(c.memberId, c.title);
      const ended = m.ended.map(e => ({ ...e, title: e.title ?? titles.get(e.memberId) }));
      const fresh = snapshot.loaded ? newlyEnded(snapshot.chats, ended) : [];
      // Told before the lists change: the new lists put the removed view up in place of the chat, and an open chat
      // keeps its draft for that view on this word (SdkChatView).
      for (const e of fresh) if (e.status === 'removed') for (const l of endedListeners) l(e);
      emit({ loaded: true, invites, chats: m.chats, ended });
    })
    .catch(() => {
      // Kept as it was. A first read that fails isn't an answer (a joined chat would open as someone else's), so it
      // tries again soon rather than at the next poll (Bugbot, #2680).
      if (n === reads && !snapshot.loaded && users > 0) setTimeout(() => { if (!snapshot.loaded && users > 0) void reloadChatMemberships(); }, MEMBERSHIPS_RETRY_MS);
    });
}

/** Take an invite off the list at once (answered here), before the next read. */
export function dropChatInvite(memberId: string): void {
  emit({ ...snapshot, invites: snapshot.invites.filter(i => i.memberId !== memberId) });
}

/** Take a chat off Shared with me at once (left, or removed), before the next read. */
export function dropChatMembership(projectId: string, workstream: string): void {
  emit({ ...snapshot, chats: snapshot.chats.filter(c => !(c.projectId === projectId && c.workstream === workstream)) });
}

const onVisible = () => { if (document.visibilityState === 'visible') void reloadChatMemberships(); };

function start() {
  if (users++ > 0) return;
  void reloadChatMemberships();
  timer = setInterval(() => { if (document.visibilityState !== 'hidden') void reloadChatMemberships(); }, MEMBERSHIPS_POLL_MS);
  document.addEventListener('visibilitychange', onVisible);
}

function stop() {
  if (--users > 0) return;
  if (timer) clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** The person's invites and joined chats; empty and not loaded with the flag off. */
export function useChatMemberships(): ChatMembershipsSnapshot & { on: boolean } {
  const on = useFlag(FLAGS.chatMultiplayer, false);
  useEffect(() => {
    if (!on) return undefined;
    start();
    return stop;
  }, [on]);
  const snap = useSyncExternalStore(subscribe, () => snapshot);
  return on ? { ...snap, on } : { ...EMPTY, on };
}

/** How the person's membership of this chat ended, if it did (the server's word, else this tab's inference). */
export function endedOf(snap: ChatMembershipsSnapshot, projectId: string, workstream: string): ChatMembershipEnded | null {
  const all = snap.ended.filter(e => e.projectId === projectId && e.workstream === workstream);
  return all.sort((a, b) => b.endedAt.localeCompare(a.endedAt))[0] ?? null;
}

/** The joined chat at this project and name, if the person is a member of it. */
export function membershipOf(snap: ChatMembershipsSnapshot, projectId: string, workstream: string): ChatMembershipView | null {
  return snap.chats.find(c => c.projectId === projectId && c.workstream === workstream) ?? null;
}

/** For tests. */
export function resetChatMemberships(): void {
  snapshot = EMPTY;
  titles.clear();
  endedListeners.clear();
  reads = 0;
  users = 0;
  if (timer) clearInterval(timer);
  timer = null;
  listeners.clear();
}

/**
 * The chat a member joined, as the chat view takes a project: just that one chat, on the owner's project id,
 * as a collaborator (so every owner-only control stays hidden), and marked `chatMember`. Its provider is the
 * membership's, else Claude's chat.
 */
export function memberChatProject(m: ChatMembershipView): Project {
  const wsId = `member:${m.memberId}`;
  return {
    id: m.projectId,
    name: m.projectName,
    archived: false,
    role: 'collaborator',
    workflows: [{ id: `member-agent:${m.memberId}`, type: 'agent', provider: (m.provider || 'claude-chat') as AgentProvider, server: '', projectId: m.projectId, workstreamId: wsId }],
    workstreams: [{
      id: wsId, projectId: m.projectId, name: m.workstream, branch: '', archived: false, sessionTitle: m.title,
      lastActiveAt: m.joinedAt ?? '', createdAt: m.joinedAt ?? '', updatedAt: m.joinedAt ?? '',
    }],
    chatMember: { memberId: m.memberId, ownerId: m.owner.id, ownerName: m.owner.name, canApprove: m.canApprove },
  };
}
