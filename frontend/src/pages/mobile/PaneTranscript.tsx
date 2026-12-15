// "Load earlier" in the phone's conversation for a pane Claude (behind mobile-pane-transcript-enabled): the
// session's own transcript, read from the box on a tap, as the simple UI's pane chat reads it (chat/usePaneEarlier.ts,
// #2052), not the pane's output log. Claude Code repaints only the cells that changed, so that log strips into run-on
// words (chat/paneEarlier.ts). The turns draw as the desktop draws them (ItemView, ToolRun), above the ones the screen
// shows; with one long reply filling the screen, the read carries its start, so the whole reply shows. Loaded lazily
// from Conversation.tsx, so the phone fetches the chat's renderers and styles only when this is on.
import React, { useEffect, type RefObject } from 'react';
import { usePaneEarlier } from '../../chat/usePaneEarlier';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import { ItemView } from '../chat/SdkChatView';
import { ToolRun } from '../chat/ToolCards';
// The chat's own rules (.sdk-*, .md, .chat-pane-earlier): all class-scoped, so the phone's .m-* views keep their look.
import '../chat/chat.css';

export default function PaneTranscript({ projectId, workstream, screenPrompts, scroller, onNoSession, readNow = false }: {
  projectId: string;
  workstream: string;
  /** The prompts the screen shows, in order: where its turns take over. */
  screenPrompts: readonly string[];
  scroller: RefObject<HTMLElement | null>;
  /** The box found no live Claude in the pane (it exited to its shell): the pane's output log is all there is to read. */
  onNoSession: () => void;
  /** Read at once, without waiting for a tap: a tap on the pane log's Load earlier found a live Claude again. */
  readNow?: boolean;
}) {
  const { state, load, more, earlier, groups, hidden } = usePaneEarlier({ projectId, workstream, screenPrompts, scroller });
  const noSession = state.status === 'failed' && state.code === 'no-session';
  useEffect(() => { if (noSession) onNoSession(); }, [noSession, onNoSession]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it mounts
  useEffect(() => { if (readNow) load(); }, []);

  if (state.status === 'done' && earlier) {
    return (
      // A pane can show anything, credentials included, so its transcript is never recorded in a session replay,
      // as the screen's own .m-block turns aren't (observability.ts REPLAY_BLOCK_SELECTOR).
      <section className={`chat-pane-earlier m-pane-earlier ${REPLAY_BLOCK_CLASS}`} aria-label="Earlier in this session">
        {hidden > 0 && <button type="button" className="m-history-load" onClick={more}>↑ Load earlier</button>}
        {earlier.items.length === 0 && <div className="m-notice" role="status">Nothing earlier in this session.</div>}
        {groups.map(e => (e.kind === 'tools'
          ? <ToolRun key={e.key} runKey={e.key} tools={e.tools} leadIn={e.leadIn} settled />
          : <ItemView key={e.item.key} item={e.item} projectId={projectId} workstream={workstream} />))}
        {/* Where the screen's turns take over. With no prompt on screen to cut at, its turn's end shows on both sides. */}
        {earlier.items.length > 0 && <div className="chat-pane-earlier-seam" role="separator" data-overlaps={earlier.overlaps || undefined}>On screen now</div>}
        {/* No prompt on screen: the screen's turn is the read's last, which may have gone on since it was read (a reply
            that then filled the screen, Devin on #2372). Read again, on a tap; nothing is polled. */}
        {earlier.overlaps && (
          <button type="button" className="m-history-load" onClick={load} disabled={state.refreshing}>
            {state.refreshing ? 'Loading…' : 'Read this reply again'}
          </button>
        )}
        {state.error && <div className="m-notice" role="status">{state.error}</div>}
      </section>
    );
  }
  return (
    <>
      <button type="button" className="m-history-load" onClick={load} disabled={state.status === 'loading'}>
        {state.status === 'loading' ? 'Loading…' : state.status === 'failed' ? 'Try again' : '↑ Load earlier'}
      </button>
      {state.status === 'failed' && <div className="m-notice" role="status">{state.error}</div>}
    </>
  );
}
