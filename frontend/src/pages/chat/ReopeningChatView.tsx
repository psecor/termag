// An archived chat being reopened while its box wakes (box-wake-on-action-enabled; RFC "Don't make people
// wait on a box", row 4). The chat opens at once on its stored transcript, read only, with the box's status in place
// of the composer; useReopenWakes asks the reopen meanwhile, and once it takes, ChatRoute draws the live chat here.
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@launchpad-ui/components';
import { archivedLoadRetries } from '../../chat/archive';
import { clearReopenWake, reopenWakeLine, type ReopenWake } from '../../chat/reopenWake';
import { fromHistory, groupTurns, chatGroupKey } from '../../chat/sdkChat';
import { LP_THEME } from '../../launchpad/theme';
import { chatsApi, type ArchivedChatView } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';
import { ChatOwnerContext } from './ApprovalCard';
import { TranscriptGroup } from './SdkChatView';
import { ChatHistoryButton } from './chatChrome';
import { PaneInboxBell } from './InboxBell';
import { ChatNavButtons } from './ChatNavButtons';

/** How soon a read of the saved conversation that failed in transit is asked again. */
export const ARCHIVED_VIEW_RETRY_MS = 5000;

export function ReopeningChatView({ chatId, wake }: { chatId: string; wake: ReopenWake }) {
  const navigate = useNavigate();
  const [view, setView] = useState<ArchivedChatView | 'failed' | null>(null);
  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setView(null);
    const read = () => {
      chatsApi.archivedView(chatId).then(v => { if (!gone) setView(v); }, err => {
        if (gone) return;
        // The chat isn't archived just now: either the reopen took (the live chat takes this page over and
        // unmounts this view), or a relaunch that failed is about to put it back. Nothing failed, so what's
        // drawn stays, and it's asked again (Bugbot and Devin on #2397).
        if ((err as { response?: { data?: { code?: string } } })?.response?.data?.code === 'not_archived') {
          timer = setTimeout(read, ARCHIVED_VIEW_RETRY_MS);
          return;
        }
        setView('failed');
        // A blip or a 5xx: asked again; a refusal stays failed.
        if (archivedLoadRetries(err)) timer = setTimeout(read, ARCHIVED_VIEW_RETRY_MS);
      });
    };
    read();
    return () => { gone = true; if (timer) clearTimeout(timer); };
  }, [chatId]);
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const listed = wake.boxId ? boxes.find(b => b.id === wake.boxId) : undefined;
  const status = listed?.status ?? (view && view !== 'failed' ? view.box?.status : null) ?? null;
  const line = reopenWakeLine(wake, status);
  const groups = useMemo(() => {
    if (!view || view === 'failed') return [];
    return groupTurns(fromHistory(view.entries, view.sessionId).items);
  }, [view]);
  const back = () => {
    clearReopenWake(chatId);
    navigate('/');
  };

  return (
    <div className="chat-view chat-reopening">
      <section className="chat-conv">
        <header className="chat-header">
          {/* A phone's sessions list is a drawer: its button, as on every chat page. */}
          <ChatHistoryButton />
          <ChatNavButtons />
          <div className="chat-title">
            <span className="chat-glyph" data-status="idle" aria-hidden="true">○</span>
            <span className="chat-title-name">{wake.name}</span>
          </div>
          <div className="chat-header-actions"><PaneInboxBell /></div>
        </header>
        <div className="chat-transcript">
          <div className="chat-transcript-inner sdk-transcript">
            {/* Read only: no approval or question card here answers (ApprovalCard reads this). */}
            <ChatOwnerContext.Provider value={false}>
              {groups.map(g => <TranscriptGroup key={chatGroupKey(g)} group={g} projectId={chatId} workstream="main" cost={undefined} />)}
            </ChatOwnerContext.Provider>
            {view === 'failed' && <div className="chat-reopening-empty">The saved conversation didn't load. It shows once the box is up.</div>}
            {view && view !== 'failed' && groups.length === 0 && <div className="chat-reopening-empty">Nothing saved to show yet. It opens here once the box is up.</div>}
          </div>
        </div>
        <div className={`chat-reopening-status ${LP_THEME}`} role="status" data-failed={wake.error ? '' : undefined}>
          <span>{line}</span>
          {wake.error
            ? <Button size="small" onPress={back}>Back</Button>
            : <span className="chat-reopening-hint">Read only until it's up; the chat goes live here on its own.</span>}
        </div>
      </section>
    </div>
  );
}
