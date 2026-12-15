/**
 * One Mac-only desktop thread in the simple UI:
 * its transcript as the Mac last copied it, and a reply that waits in the
 * session until the Mac pulls it and starts it as the thread's next turn.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Button, Label, TextArea, TextField } from '@launchpad-ui/components';
import { isAxiosError } from 'axios';
import { desktopThreadsApi, type MacThreadRead } from '../../services/api';
import { fromHistory, type ChatItem } from '../../chat/sdkChat';
import { replyLine } from '../../chat/macThreads';
import { ItemView } from './SdkChatView';
import { ChatHistoryButton } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { LP_THEME } from '../../launchpad/theme';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import './macThreads.css';
import { PaneInboxBell } from './InboxBell';

/** Read again this often while a reply waits or the thread works, else at the list's pace. */
const BUSY_POLL_MS = 5_000;
const IDLE_POLL_MS = 20_000;
/** The kinds a Mac's copy carries: its messages, replies and tool calls, nothing tied to a box. */
const SHOWN: ReadonlySet<ChatItem['kind']> = new Set(['user', 'text', 'tool', 'skill', 'note', 'command']);

/** termag's reason for a failed call, else the fallback. */
function errText(err: unknown, fallback: string): string {
  return isAxiosError(err) ? (err.response?.data as { error?: string } | undefined)?.error ?? err.message : fallback;
}

/** The route: one view per thread, so nothing of one thread (a draft, a read still out) reaches the next. */
export function MacThreadRoute() {
  const { id = '' } = useParams();
  return <MacThreadView key={id} id={id} />;
}

export function MacThreadView({ id }: { id: string }) {
  const [read, setRead] = useState<MacThreadRead | null>(null);
  const [gone, setGone] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  /** Replies whose Take back is under way: one press each, as Send is (Bugbot). */
  const [takingBack, setTakingBack] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  /** Why the last read failed (not a 404, which is `gone`): said with a retry, and read again on the next poll. */
  const [readError, setReadError] = useState<string | null>(null);

  // Set in the effect, not only at first render: StrictMode runs the cleanup and the effect again (Devin).
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // Only the newest read lands: one that left before a Take back can't bring the reply back (Bugbot).
  const generation = useRef(0);
  const load = useCallback(() => {
    const mine = ++generation.current;
    const current = () => live.current && mine === generation.current;
    return desktopThreadsApi.read(id).then(
      r => { if (current()) { setRead(r); setGone(false); setReadError(null); } },
      (err: unknown) => {
        if (!current()) return;
        if (isAxiosError(err) && err.response?.status === 404) { setGone(true); setRead(null); return; }
        setReadError(errText(err, 'termag did not answer'));
      },
    );
  }, [id]);
  const busy = !!read && (read.thread.status === 'working' || read.replies.some(r => r.state !== 'failed'));
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    // Gone (removed on its Mac, or the feature off): there's nothing more to ask for (Bugbot).
    if (gone) return;
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [load, busy, gone]);

  const items = useMemo(() => (read ? fromHistory(read.entries).items.filter(i => SHOWN.has(i.kind)) : []), [read]);
  // Opens at the newest messages, and follows new ones (a turn, a waiting reply) while it's at the bottom (Bugbot).
  const scroller = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  // The newest message's size counts too, so a turn that grows in place is followed (Bugbot).
  const last = items.at(-1);
  const shown = `${items.length}:${read?.replies.length ?? 0}:${last ? JSON.stringify(last).length : 0}`;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown, read !== null]);

  if (gone) return <div className="mt-view mt-empty"><ChatHistoryButton />This thread isn't here any more: its Mac removed it, or stopped sharing its threads.</div>;
  if (!read && readError) {
    return (
      <div className={`mt-view mt-empty ${LP_THEME}`} role="alert">
        <ChatHistoryButton />
        <span>Couldn't read this thread: {readError}</span>
        <Button variant="minimal" size="small" onPress={() => { void load(); }}>Try again</Button>
      </div>
    );
  }
  if (!read) return <div className="mt-view mt-empty" aria-busy="true"><ChatHistoryButton />Loading…</div>;
  const mac = read.thread.device;

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    try {
      const reply = await desktopThreadsApi.reply(id, text);
      setDraft('');
      // On screen at once, whatever the refresh after it does: a failed read must not hide a sent reply (Bugbot).
      setRead(r => (r && !r.replies.some(x => x.id === reply.id) ? { ...r, replies: [...r.replies, reply] } : r));
      void load();
    } catch (err) {
      setError(errText(err, 'Could not send'));
    } finally {
      setSending(false);
    }
  };

  const takeBack = async (replyId: string) => {
    if (takingBack.has(replyId)) return;
    setTakingBack(ids => new Set(ids).add(replyId));
    setError(null);
    try {
      await desktopThreadsApi.takeBack(id, replyId);
      // Off the screen at once, whatever the refresh after it does, as a sent reply shows at once (Bugbot).
      setRead(r => (r ? { ...r, replies: r.replies.filter(x => x.id !== replyId) } : r));
    } catch (err) {
      // Too late (the Mac took it), or termag didn't answer: said, and the refresh shows where it is.
      setError(errText(err, 'Could not take it back'));
    } finally {
      setTakingBack(ids => { const next = new Set(ids); next.delete(replyId); return next; });
    }
    void load();
  };

  return (
    // LaunchPad's theme for its controls whatever the chrome; the transcript and composer stay out of session replays.
    <div className={`mt-view ${LP_THEME}`}>
      <header className="mt-view-head">
        <ChatHistoryButton />
        <ChatNavButtons />
        <h2 className="mt-view-title">{read.thread.title}</h2>
        <span className="mt-view-where">On {mac.name}{read.thread.projectName ? ` · ${read.thread.projectName}` : ''}</span>
        <PaneInboxBell />
      </header>
      <div
        ref={scroller}
        className={`sdk-transcript mt-transcript ${REPLAY_BLOCK_CLASS}`}
        onScroll={e => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
      >
        {read.truncated && <div className="sdk-note">Older messages stayed on {mac.name}.</div>}
        {/* No hover stamps here: the PR left the desktop (Mac) thread view alone. */}
        {items.map(item => <ItemView key={item.key} item={item} projectId="" workstream="" showStamp={false} />)}
        {read.replies.map(r => (
          <div key={r.id} className="sdk-user" data-pending="">
            <div className="sdk-user-bubble">{r.text}</div>
            <div className="sdk-user-note mt-reply-line" data-state={r.state} data-awake={mac.awake || undefined}>
              {replyLine(r, mac)}
              {r.state === 'waiting' && (
                <Button variant="minimal" size="small" isDisabled={takingBack.has(r.id)} onPress={() => { void takeBack(r.id); }}>Take back</Button>
              )}
            </div>
          </div>
        ))}
      </div>
      <form className={`mt-composer ${REPLAY_BLOCK_CLASS}`} onSubmit={e => { e.preventDefault(); void send(); }}>
        <TextField value={draft} onChange={setDraft} isDisabled={sending} aria-label={`Reply to this thread on ${mac.name}`}>
          <Label className="mt-sr">Reply</Label>
          <TextArea rows={3} placeholder={`Reply. ${mac.name} runs it when it's next awake.`} />
        </TextField>
        <div className="mt-composer-row">
          {error && <span className="mt-error" role="alert">{error}</span>}
          {!error && readError && <span className="mt-error" role="status">Couldn't refresh this thread: {readError}</span>}
          <Button type="submit" variant="primary" isDisabled={sending || !draft.trim()}>Send to {mac.name}</Button>
        </div>
      </form>
    </div>
  );
}
