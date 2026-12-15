// A pane Claude's earlier turns, read from its transcript on the box (chat/paneEarlier.ts says why the
// screen can't): the state behind "Show earlier messages" in the simple UI's pane chat (pages/chat/PaneEarlier.tsx)
// and "Load earlier" in the phone's conversation (pages/mobile/PaneTranscript.tsx). Read on a tap, never
// polled. First which session is the pane's (GET …/chat/pane-subagents, its `session`), then its transcript (GET
// …/chat/pane-sessions/:sessionId); see routes/chatPaneSubagents.ts. Shown a window at a time, and the reader keeps
// their place as it lands above them.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { chatApi } from '../services/api';
import { fromHistory, type ChatItem } from './sdkChat';
import { earlierThanScreen, type Earlier } from './paneEarlier';
import { groupToolRuns, type TranscriptEntry } from './toolRuns';

/** How many of its items show at first, and how many more each tap adds. */
export const EARLIER_WINDOW = 60;

const READ_FAILED: Record<string, string> = {
  'runner-update': "This box's agent needs an update before it can show earlier messages.",
  'box-away': "The box isn't connected, so earlier messages can't be read.",
  'session-missing': 'This session has nothing written down yet.',
  // The list's reasons (GET …/chat/pane-subagents).
  'outdated-agent': "This box's agent needs an update before it can show earlier messages.",
  offline: "The box isn't connected, so earlier messages can't be read.",
  'no-session': "Claude in this session hasn't written down a conversation termag can read.",
};

/** A failed read's words, by the answer's code or the list's reason. */
class ReadFailed extends Error { constructor(readonly code: string) { super(code); } }

export type PaneEarlierState =
  | { status: 'idle' }
  | { status: 'loading' }
  /** `code`: the box's answer code or the list's reason (`no-session`: no live Claude in the pane to read). */
  | { status: 'failed'; error: string; code: string }
  /** `all`: the transcript as read; cut each render where the screen's first prompt is now, so a turn that scrolls off after it was read still shows. */
  /** `refreshing`: read again, the new read not in yet; `error`: that read failed, and what was read stays shown. */
  | { status: 'done'; all: ChatItem[]; shown: number; refreshing?: boolean; error?: string };

export interface PaneEarlierView {
  state: PaneEarlierState;
  /** Read (or read again) the pane's session. */
  load: () => void;
  /** Show another window of what was read. */
  more: () => void;
  /** What was read, cut where the screen takes over; null until a read lands, or once it's no longer this screen's past. */
  earlier: Earlier | null;
  /** The windowed items, grouped into tool runs as an SDK chat draws them. */
  groups: TranscriptEntry[];
  /** How many of `earlier`'s items the window still hides. */
  hidden: number;
}

export function usePaneEarlier({ projectId, workstream, screenPrompts, scroller }: {
  projectId: string;
  workstream: string;
  /** The prompts the screen shows, in order: its first that isn't a slash command is where its turns take over. */
  screenPrompts: readonly string[];
  scroller: RefObject<HTMLElement | null>;
}): PaneEarlierView {
  const [state, setState] = useState<PaneEarlierState>({ status: 'idle' });
  // Another chat: start over.
  useEffect(() => { setState({ status: 'idle' }); }, [projectId, workstream]);
  const current = useRef('');
  current.current = `${projectId}|${workstream}`;
  const before = useRef<number | null>(null);
  const grow = () => { before.current = scroller.current?.scrollHeight ?? null; };

  const load = () => {
    // Read again over a read: what was read stays on screen until the new one lands, so the reader isn't moved.
    setState(s => (s.status === 'done' ? { ...s, refreshing: true, error: undefined } : { status: 'loading' }));
    const key = current.current;
    // Which session is the pane's now (a /clear moves it), then its transcript.
    chatApi.paneSubagents(projectId, workstream)
      .then(listed => {
        if (!listed.available) throw new ReadFailed(listed.reason);
        if (!listed.session) throw new ReadFailed('no-session');
        return chatApi.paneSession(projectId, workstream, listed.session.sessionId);
      })
      .then(r => {
        // An answer for a chat or session no longer shown is dropped.
        if (current.current !== key) return;
        grow();
        const all = fromHistory(r.entries).items;
        setState(s => ({ status: 'done', all, shown: s.status === 'done' ? s.shown : EARLIER_WINDOW }));
      })
      .catch((err: ReadFailed | { response?: { data?: { code?: string } } }) => {
        if (current.current !== key) return;
        const code = err instanceof ReadFailed ? err.code : err?.response?.data?.code ?? '';
        const error = READ_FAILED[code] ?? "Couldn't read earlier messages from the box.";
        // A read again that fails keeps what was read, and its window, on screen (Bugbot, #2372).
        setState(s => (s.status === 'done' ? { ...s, refreshing: false, error } : { status: 'failed', code, error }));
      });
  };
  const more = () => {
    if (state.status !== 'done') return;
    grow();
    setState({ ...state, shown: state.shown + EARLIER_WINDOW });
  };

  const cut = state.status === 'done' ? earlierThanScreen(state.all, screenPrompts) : null;
  // Once the screen shows a prompt the read doesn't have, the read is never this screen's past again (Bugbot, #2052):
  // it goes for good, not only while that prompt is on screen, so it can't come back as the start of a later turn.
  const behind = cut?.behind === true;
  useEffect(() => { if (behind) setState({ status: 'idle' }); }, [behind]);
  const earlier = cut && !cut.behind ? cut : null;
  const shown = earlier && state.status === 'done' ? earlier.items.slice(Math.max(0, earlier.items.length - state.shown)) : [];
  const hidden = earlier ? earlier.items.length - shown.length : 0;
  const groups = useMemo(() => groupToolRuns(shown), [shown]);

  // What landed above the reader moves them by its height, so they stay on what they were reading.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || before.current == null) return;
    el.scrollTop += el.scrollHeight - before.current;
    before.current = null;
  });

  return { state, load, more, earlier, groups, hidden };
}
