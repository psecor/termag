// "Show earlier messages" in a pane chat (chat/paneEarlier.ts says
// why the screen can't): the pane Claude's own transcript, read from the box
// on a tap (chat/usePaneEarlier.ts, which the phone's conversation shares).
// Drawn as an SDK chat draws its turns, above the turns the screen shows, a
// window at a time.
import React, { type RefObject } from 'react';
import { Button } from '@launchpad-ui/components';
import { usePaneEarlier } from '../../chat/usePaneEarlier';
import { ItemView } from './SdkChatView';
import { ToolRun } from './ToolCards';
import { LP_THEME } from '../../launchpad/theme';

export { EARLIER_WINDOW } from '../../chat/usePaneEarlier';

export function PaneEarlier({ projectId, workstream, screenPrompts, scroller }: {
  projectId: string;
  workstream: string;
  /** The prompts the screen shows, in order: its first that isn't a slash command is where its turns take over. */
  screenPrompts: readonly string[];
  scroller: RefObject<HTMLElement | null>;
}) {
  const { state, load, more, earlier, groups, hidden } = usePaneEarlier({ projectId, workstream, screenPrompts, scroller });

  // The screen shows a prompt the read doesn't have (a /clear started another session, or turns since pushed it on):
  // what was read is no longer this screen's past, so it goes, and a tap reads the pane's session as it is now.
  if (state.status === 'done' && earlier) {
    return (
      <section className="chat-pane-earlier" aria-label="Earlier in this session">
        {hidden > 0 && (
          <Button variant="minimal" size="small" className={`${LP_THEME} chat-earlier`} onPress={more}>
            Show earlier messages
          </Button>
        )}
        {earlier.items.length === 0 && <p className="chat-earlier-error" role="status">Nothing earlier in this session.</p>}
        {groups.map(e => (e.kind === 'tools'
          ? <ToolRun key={e.key} runKey={e.key} tools={e.tools} leadIn={e.leadIn} settled />
          : <ItemView key={e.item.key} item={e.item} projectId={projectId} workstream={workstream} />))}
        {/* Where the screen's turns take over. With no prompt on screen to cut at, its turn's end shows on both sides. */}
        {earlier.items.length > 0 && <div className="chat-pane-earlier-seam" role="separator" data-overlaps={earlier.overlaps || undefined}>On screen now</div>}
      </section>
    );
  }
  return (
    <>
      {state.status === 'failed' && <p className="chat-earlier-error" role="status">{state.error}</p>}
      <Button variant="minimal" size="small" className={`${LP_THEME} chat-earlier`} onPress={load} isDisabled={state.status === 'loading'}>
        {state.status === 'loading' ? 'Loading earlier messages…' : state.status === 'failed' ? 'Try again' : 'Show earlier messages'}
      </Button>
    </>
  );
}
