// Write to an ask from its tab (behind
// chat-agents-panel-enabled): the message goes to the ask's own chat (its
// `ask-<thread>` workstream on the target project), as if you'd opened that
// session and typed it there. It is no `termag ask` follow-up, so the chat that
// asked isn't told (as asked); what the ask replies to the asking agent
// still reaches it as before. LaunchPad's TextArea and Button.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Label, TextArea, TextField } from '@launchpad-ui/components';
import { chatApi } from '../../services/api';
import { errorOf } from './useSdkChat';
import { capitalized } from '../../chat/asks';
import { draftAfterSend } from '../../chat/compose';
import { readDraft, storage, writeDraft } from '../../chat/useHandedDraft';

/** How long the tab reads the ask's chat after a send whose turn hasn't started yet. */
export const ASK_SENT_WAKE_MS = 20_000;

/** Where an ask's chat's unsent tab draft is kept: its own key, apart from that session's composer's draft. */
export const askDraftKey = (chat: { projectId: string; workstream: string }) => `ask-tab:${chat.projectId}|${chat.workstream}`;

/** What a composer here writes to: an ask's chat, or a session an agent started (the Needs-you strip's). */
export type AskComposerTo = 'ask' | 'session';

/** A composer's draft and sends key (askSends): an ask's is its tab's; a started session's is its own, apart from it. */
export const composerKey = (chat: { projectId: string; workstream: string }, to: AskComposerTo = 'ask') =>
  (to === 'ask' ? askDraftKey(chat) : `agent-reply:${chat.projectId}|${chat.workstream}`);

/**
 * A message the box holds behind a turn: its text, when its send was answered (the browser's clock), and the send id
 * it went with, which the history's `queuedSendIds` names while the box still holds it.
 */
export type AskHeld = { text: string; at: number; sendId?: string };
/** `error`: why the last send failed, until the next: a composer opened again after it shows it too. */
type AskSends = { sending: boolean; held: readonly AskHeld[]; error: string | null };
const IDLE: AskSends = { sending: false, held: [], error: null };

/**
 * What the tab has sent to each ask chat (by askDraftKey), kept past the tab
 * (the side panel draws only the tab on screen): whether a send is on its way,
 * and the messages queued behind a turn. The box's history leaves a person's
 * message to an ask chat out of `waiting` (agent chat-runner.js
 * waitingMessages drops any job with ask metadata), so the tab shows these
 * itself, as queued bubbles, until the history says the box took them in
 * (settle): by send id, or by its `queued` count from an older agent. A failed
 * send's error is kept the same way.
 */
export const askSends = (() => {
  const by = new Map<string, AskSends>();
  const listeners = new Set<() => void>();
  const sentListeners = new Set<(key: string, sent: string) => void>();
  // When each key's last send was answered, kept past the tab too: a tab opened again reads on after it. Each send
  // drops the ones whose wake has passed.
  const sentAt = new Map<string, number>();
  const of = (key: string): AskSends => by.get(key) ?? IDLE;
  const set = (key: string, next: AskSends) => {
    if (!next.sending && !next.held.length && !next.error) by.delete(key); else by.set(key, next);
    for (const l of listeners) l();
  };
  return {
    of,
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    /** Each composer on the key takes the sent text out of its draft, so one opened while the send was on its way does too. */
    onSent(l: (key: string, sent: string) => void) { sentListeners.add(l); return () => { sentListeners.delete(l); }; },
    start(key: string) { set(key, { ...of(key), sending: true, error: null }); },
    /** `sent`: the draft as it was sent, the message (trimmed) and its send id; null for a send that failed, with its `error`. */
    finish(key: string, sent: { draft: string; text: string; sendId?: string } | null, queued: boolean, now = Date.now(), error: string | null = null) {
      const s = of(key);
      for (const [k, at] of sentAt) if (at + ASK_SENT_WAKE_MS <= now) sentAt.delete(k);
      if (sent) sentAt.set(key, now);
      const held = sent && queued ? [...s.held, { text: sent.text, at: now, ...(sent.sendId ? { sendId: sent.sendId } : {}) }] : s.held;
      set(key, { sending: false, held, error: sent ? null : error });
      if (sent) for (const l of sentListeners) l(key, sent.draft);
    },
    /** Until when a tab on the key reads the ask's chat after its last send (ASK_SENT_WAKE_MS), however often it was opened since. */
    wakeUntil(key: string): number {
      const at = sentAt.get(key);
      return at == null ? 0 : at + ASK_SENT_WAKE_MS;
    },
    /**
     * A history read begun at `since` says `queued` messages wait on the box,
     * and `queuedSendIds` names the ones that carry a send id. Of the
     * ones held before it began, one sent with an id waits while the box names
     * it. One without (a browser that couldn't make an id) or a reply from an
     * older agent that names none goes by the count: oldest first, the box
     * started all but the newest of those, so a job sent from elsewhere (a
     * `termag ask --thread` follow-up) keeps it shown as queued until that job
     * starts too. Ones sent since are left to the next read.
     */
    settle(key: string, queued: number, since: number, queuedSendIds?: readonly string[]) {
      const s = of(key);
      if (!s.held.length) return;
      const before = s.held.filter(h => h.at < since);
      const after = s.held.filter(h => h.at >= since);
      const ids = Array.isArray(queuedSendIds) ? new Set(queuedSendIds) : null;
      // By count, what an id can't settle: the jobs that carry none, the newest of the held ones without an id.
      const counted = ids ? before.filter(h => !h.sendId) : before;
      const unnamed = Math.max(0, queued - (ids ? ids.size : 0));
      const byCount = new Set(counted.slice(Math.max(0, counted.length - unnamed)));
      const kept = [...before.filter(h => (ids && h.sendId ? ids.has(h.sendId) : byCount.has(h))), ...after];
      if (kept.length !== s.held.length) set(key, { ...s, held: kept });
    },
  };
})();

/** A send id (agent/chat-send-ids.js: 8 to 64 letters, digits and dashes), or none where the browser can't make one. */
function newSendId(): string | undefined {
  try { return crypto.randomUUID(); } catch { return undefined; }
}

/** The tab's sends to an ask chat (askSends). */
export function useAskSends(key: string | null): AskSends {
  return useSyncExternalStore(askSends.subscribe, () => (key ? askSends.of(key) : IDLE));
}

/**
 * Each composer on a key takes what another one on it types: the Needs-you strip's reply box and the ask's tab share
 * an ask chat's draft (composerKey), and both can be on screen at once. Each keeps the draft in its own state, so
 * without this one would send the other's older text.
 */
const typed = (() => {
  const listeners = new Set<(key: string, text: string) => void>();
  return {
    on(l: (key: string, text: string) => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    say(key: string, text: string) { for (const l of listeners) l(key, text); },
  };
})();

export function AskComposer({ chat, agent, busy, onSent, to = 'ask' }: {
  chat: { projectId: string; workstream: string };
  /** An ask's chat, or a session an agent started: the words, and the draft's key (composerKey). */
  to?: AskComposerTo;
  /** What the words call the asking chat's agent ("Codex", "the agent"). */
  agent: string;
  /**
   * Its chat is in a turn: the composer says a send waits behind it, and sends it to queue. An ask chat's send is
   * never live input (backend routes/chat.ts sends it with liveInput false), so the box queues it behind a running
   * turn whatever this says; a started session's (`to` 'session') would go into the turn without it. The send's
   * answer (`queued`) is what the tab shows as held.
   */
  busy: boolean;
  onSent?: (queued: boolean) => void;
}) {
  // The draft outlives the tab (the side panel draws only the tab on screen): kept per ask chat, like a chat's own.
  const key = composerKey(chat, to);
  const [draft, setDraft] = useState(() => ({ key, text: readDraft(storage(), key) }));
  const text = draft.key === key ? draft.text : readDraft(storage(), key);
  const setText = useCallback((next: string) => {
    writeDraft(storage(), key, next);
    setDraft({ key, text: next });
    typed.say(key, next);
  }, [key]);
  useEffect(() => typed.on((k, t) => {
    setDraft(d => (d.key === k && d.text !== t ? { key: k, text: t } : d));
  }), []);
  const { sending, held, error } = useAskSends(key);
  // A send's text leaves this composer's draft, whichever composer sent it: one remounted meanwhile holds it too.
  useEffect(() => askSends.onSent((k, sent) => {
    setDraft(d => (d.key === k ? { key: k, text: draftAfterSend(d.text, sent) } : d));
  }), []);
  const send = () => {
    const body = text.trim();
    if (!body || sending) return;
    askSends.start(key);
    // The text as sent, and the draft it was: what was typed into the box meanwhile is kept (compose.ts draftAfterSend).
    const sent = text;
    const sentKey = key;
    // Its own id, so the history says while the box still holds it (settle), whatever else waits on that chat.
    const sendId = newSendId();
    chatApi.send(chat.projectId, chat.workstream, body, [], null, null, sendId, busy ? { delivery: 'queue' } : {})
      .then(r => {
        writeDraft(storage(), sentKey, draftAfterSend(readDraft(storage(), sentKey), sent));
        askSends.finish(sentKey, { draft: sent, text: body, ...(sendId ? { sendId } : {}) }, r.queued === true);
        onSent?.(r.queued === true);
      })
      .catch(err => {
        // Kept in the store: a composer on the key opened since (the tab shut and opened again) says so too.
        askSends.finish(sentKey, null, false, Date.now(), errorOf(err, 'Couldn’t send it').text);
      });
  };
  return (
    <div className="ask-composer">
      <TextField value={text} onChange={setText} className="ask-composer-field" aria-label={to === 'ask' ? 'Message the ask' : 'Message the session'}>
        <Label className="ask-composer-label">{to === 'ask' ? 'Message this ask' : 'Message this session'}</Label>
        <TextArea rows={2} placeholder={busy ? 'It’s working; this waits for its turn to end' : 'Ask it something, or tell it what to change'}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
      </TextField>
      <div className="ask-composer-foot">
        <span className="ask-composer-note">
          {error ?? (held.length ? 'Queued: it runs once the turn ends.' : `${to === 'ask' ? 'Goes to the ask’s own session.' : 'Goes to that session.'} ${capitalized(agent)} isn’t told.`)}
        </span>
        <Button variant="primary" size="small" onPress={send} isDisabled={!text.trim() || sending}>{sending ? 'Sending…' : 'Send'}</Button>
      </div>
    </div>
  );
}
