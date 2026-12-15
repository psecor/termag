// Back and Forward at the left of a chat page's header: the
// browser's own history, inside termag only (chat/routeHistory.ts), so they
// walk sessions, files and pages, and are disabled where there's nowhere to
// go in the app. The chrome refresh's, on a desktop or a narrow window; a
// phone has its own back gesture, and its one-row header no room.
//
// No shortcut: ⌘[ / ⌘] (Ctrl elsewhere) is the editor's outdent and indent in a
// file view, and the browser's own Back and Forward on a Mac already, which
// walk this same history; Alt+← / Alt+→ do too. The tooltips name none.
import React, { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { IconButton, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { MOBILE_MEDIA_QUERY } from '../../mobile/redirect';
import { useRouteHistory } from '../../chat/routeHistory';
import { useChatChrome } from './chatChrome';

function usePhone(): boolean {
  return useSyncExternalStore(
    notify => {
      const mq = window.matchMedia?.(MOBILE_MEDIA_QUERY);
      mq?.addEventListener?.('change', notify);
      return () => mq?.removeEventListener?.('change', notify);
    },
    () => window.matchMedia?.(MOBILE_MEDIA_QUERY).matches ?? false,
  );
}

/**
 * `guard`: a page that would lose something on leaving (a draft it keeps only in state) gets the move and may ask
 * first, as its own way out does; it calls `go` to leave.
 */
export function ChatNavButtons({ guard }: { guard?: (go: () => void) => void } = {}) {
  const { refresh } = useChatChrome();
  const phone = usePhone();
  if (!refresh || phone) return null;
  return <NavButtons guard={guard} />;
}

function NavButtons({ guard }: { guard?: (go: () => void) => void }) {
  const navigate = useNavigate();
  const { canGoBack, canGoForward } = useRouteHistory();
  const move = (delta: number) => { const go = () => { void navigate(delta); }; if (guard) guard(go); else go(); };
  return (
    <div className="chat-nav" role="group" aria-label="History">
      <TooltipTrigger delay={300}>
        <IconButton icon="chevron-left" size="small" variant="minimal" className="chat-nav-btn" aria-label="Back"
          isDisabled={!canGoBack} onPress={() => move(-1)} />
        <Tooltip placement="bottom" className={LP_THEME}>Back</Tooltip>
      </TooltipTrigger>
      <TooltipTrigger delay={300}>
        <IconButton icon="chevron-right" size="small" variant="minimal" className="chat-nav-btn" aria-label="Forward"
          isDisabled={!canGoForward} onPress={() => move(1)} />
        <Tooltip placement="bottom" className={LP_THEME}>Forward</Tooltip>
      </TooltipTrigger>
    </div>
  );
}
