// Phone chrome for the simple UI: the conversation list opens over a chat
// instead of sitting beside it, and a chat's header is one row with its
// actions under ⋮. Desktop (mode docked) renders none of this. Also the side
// panel's toggle (chat/sidePanel.ts), on every width.
import { reviewCallKind } from '../../chat/reviews';
import { useYourCallReviews } from './reviewsData';
import React, { createContext, useContext, useMemo } from 'react';
import { IconButton, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { menuButtonKeys, useContextMenu, type MenuAction } from './ContextMenu';
import type { ChatHistoryMode } from '../../chat/chatLayout';
import type { SidePanelTab } from '../../chat/sidePanel';
import type { AgentTabRef } from '../../chat/panelTabs';
import { chatLiveKey } from '../../chat/chatLiveStatus';
import { chatRowState, sidebarLive } from '../../chat/rowState';
import { useRowBox } from '../../chat/useRowBox';
import { FLAGS, useFlag } from '../../flags';
import { needsYouCount } from '../../chat/sidebarGroups';
import { asAgent, foldAgentsOut, withAgents } from '../../chat/agentsOutOfSidebar';
import { useSessionPins } from '../../chat/sessionPins';
import { boxIsDown } from '../../chat/storedOpen';
import { useSidebarView } from '../../chat/sidebarView';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { itemForRoute } from '../../chat/openItems';
import { rowKey as inboxRowKey } from '../../mobile/inbox';
import { useSimpleDataIfAny } from './simpleData';

export interface ChatChrome {
  mode: ChatHistoryMode;
  historyOpen: boolean;
  openHistory: () => void;
  closeHistory: () => void;
  /** The side panel, where it is mounted; else absent. `show` opens it on a tool (the refresh's context card). */
  /** `revealDir`, where Files can show a space: opens the panel on Files with that folder (a tree prefix, '' for the space) open and focused. */
  /** `showAgent`, under the chrome refresh on a desktop width: opens the panel on a subagent's agent tab. */
  /**
   * `place` and `showFile`, under project-files-enabled where the panel is: files open in the panel, as file tabs beside
   * the place (chat/openItems.ts openInPanel); `showFile` opens the panel on tab `id`, one of the place's; `openInMain`
   * goes to a file's page in the main panel.
   */
  sidePanel?: {
    open: boolean; toggle: () => void; show?: (tab: SidePanelTab) => void; revealDir?: (dir: string) => void; showAgent?: (agent: AgentTabRef) => void;
    place?: string | null; showFile?: (id: string) => void; openInMain?: (file: { space: string; path: string }, opts?: { reusesTab?: boolean }) => void;
  };
  /** The chrome refresh (simple-ui-chrome-refresh-enabled); off or absent, the chrome is as it was. */
  refresh?: boolean;
}

const Ctx = createContext<ChatChrome>({
  mode: 'docked',
  historyOpen: false,
  openHistory: () => {},
  closeHistory: () => {},
});

export function ChatChromeProvider({ value, children }: { value: ChatChrome; children: React.ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useChatChrome(): ChatChrome {
  return useContext(Ctx);
}

/**
 * How many sessions need you (chat/sidebarGroups.ts needsYouCount): the
 * sidebar's Needs you group, in either view. 0 without the page's data.
 */
export function useNeedsYouCount(): number {
  const data = useSimpleDataIfAny();
  // The redesign's review sessions that are your call sit in Needs you too (reviewsData.tsx useYourCallReviews).
  const yourCall = useYourCallReviews();
  // Under the redesign, as its list reads a session (ProjectsList.tsx): a session whose box is down is Not running, so
  // what its open chat says of the box being down ("the box's agent is offline") doesn't count here either.
  const redesign = useFlag(FLAGS.userProjects, false);
  const boxOf = useRowBox(redesign);
  // Read loosely: a page's tests hand it only the parts of the data they use.
  // Under chat-agents-panel-enabled, as the list draws them (chat/agentsOutOfSidebar.ts): a session's agents are on its
  // card, so an ask that needs you counts its session once.
  const agentsOut = useFlag(FLAGS.chatAgentsPanel, false);
  const keep = useAgentsKeptListed();
  return useMemo(() => {
    if (!data?.rows) return 0;
    const own = (r: (typeof data.rows)[number]) => {
      const live = data.live?.get(chatLiveKey(r.projectId, r.workstream));
      const box = boxOf(r);
      const st = chatRowState(r, redesign ? sidebarLive(r, live, box) : live, data.setupOf?.get(r.projectId), data.unseen?.has(r.key) ?? false, box);
      return { ...st, kind: reviewCallKind(st.kind, yourCall.has(r.key)) };
    };
    // What keeps a quiet automation ask listed here: a row this count reads as working, needing you or setting up.
    const needsKeys = new Set(data.rows.filter(r => {
      const k = own(r).kind;
      return k !== 'done' && k !== 'off';
    }).map(r => r.key));
    const fold = agentsOut ? foldAgentsOut(data.rows, data.links ?? [], keep, data.rows, needsKeys) : null;
    return needsYouCount(fold ? fold.rows : data.rows, r => {
      const agents = fold?.agentsOf.get(r.key);
      return agents ? withAgents(own(r), agents.map(a => asAgent(own(a), a, boxIsDown(boxOf(a))))).kind : own(r).kind;
    });
  }, [data, yourCall, redesign, boxOf, agentsOut, keep]);
}

/**
 * Under chat-agents-panel-enabled, which agents the list keeps as rows of their own, under their session
 * (agentsOutOfSidebar.ts foldAgentsOut's `keep`): the open chat, and in the Projects view a pinned one, as the list keeps them. The
 * rail and the phone's Sessions count fold with it, so they count what the list draws: an open or pinned ask that
 * failed still needs you. The route is read from the router's context, which a page's tests may not have: no chat is
 * open there.
 */
export function useAgentsKeptListed(): (r: { key: string; workstreamId?: string | null }) => boolean {
  const location = useContext(UNSAFE_LocationContext)?.location;
  const route = location ? itemForRoute(location.pathname, location.search) : null;
  const openKey = route?.kind === 'chat' ? inboxRowKey(route.projectId, route.workstream) : null;
  // Pins are the Projects view's (ChatSidebar.tsx showProjects); the tabs view keeps the open tab alone (OpenItems.tsx).
  const { show } = useSidebarView();
  const { refresh } = useChatChrome();
  const projectsView = show === 'projects' && refresh === true;
  // They count only with the agents out of the sidebar, in the Projects view: read them only then.
  const agentsOut = useFlag(FLAGS.chatAgentsPanel, false);
  const { pins } = useSessionPins(undefined, projectsView && agentsOut);
  return useMemo(() => {
    const pinned = new Set(projectsView ? (pins ?? []).map(p => p.workstreamId) : []);
    return r => r.key === openKey || (r.workstreamId != null && pinned.has(r.workstreamId));
  }, [openKey, pins, projectsView]);
}

/** "2 sessions need you", "1 session needs you". */
export function needsYouWords(n: number): string {
  return `${n} ${n === 1 ? 'session needs' : 'sessions need'} you`;
}

/**
 * Opens the conversation list. Rendered only while that list is a drawer (a
 * phone). With sessions that need you, it says how many.
 */
export function ChatHistoryButton() {
  const { mode, historyOpen, openHistory } = useChatChrome();
  const needYou = useNeedsYouCount();
  if (mode !== 'drawer') return null;
  return (
    <button
      type="button"
      className="btn-ghost chat-history-btn"
      aria-expanded={historyOpen}
      aria-controls="chat-conversations"
      aria-label={needYou > 0 ? `Sessions, ${needsYouWords(needYou)}` : undefined}
      onClick={openHistory}
    >
      Sessions
      {/* LaunchPad has no badge, so this is termag's: a count on the button, a label and
          not a control, in the theme's colours and the UI font (chat.css). */}
      {needYou > 0 && <span className="chat-history-count" aria-hidden="true">{needYou}</span>}
    </button>
  );
}

/** Opens and shuts the side panel (files, terminal, browser). Rendered only where the panel is on. */
export function SidePanelButton() {
  const { sidePanel, refresh } = useChatChrome();
  if (!sidePanel) return null;
  // The chrome refresh's: an icon that steps aside while the panel is open, where the
  // panel's own collapse button (SidePanel.tsx) takes its place at the window's corner.
  if (refresh) {
    if (sidePanel.open) return null;
    return (
      <TooltipTrigger delay={300}>
        <IconButton icon="sidebar-right-expand" variant="minimal" className="chat-side-toggle" aria-label="Show tools"
          aria-expanded={false} aria-controls="chat-side-panel" aria-keyshortcuts="Control+Alt+B" onPress={sidePanel.toggle} />
        <Tooltip placement="bottom" className={LP_THEME}>Show tools ⌃⌥B</Tooltip>
      </TooltipTrigger>
    );
  }
  return (
    <button
      type="button"
      className={`btn-ghost chat-side-toggle ${sidePanel.open ? 'active' : ''}`}
      aria-expanded={sidePanel.open}
      aria-controls="chat-side-panel"
      onClick={sidePanel.toggle}
      title={`${sidePanel.open ? 'Hide' : 'Show'} tools (Ctrl+Alt+B)`}
    >
      Tools
    </button>
  );
}

/** A phone's ⋮ for a chat header's actions. */
export function ChatMoreButton({ label, actions }: { label: string; actions: MenuAction[] }) {
  const more = useContextMenu();
  return (
    <>
      <button type="button" className="btn-ghost chat-more-btn" aria-label="More actions" aria-haspopup="menu" aria-expanded={more.openKey === 'more'}
        onPointerDown={e => { e.currentTarget.dataset.pointer = e.pointerType; }}
        onClick={e => more.open(e, label, actions, 'more')} onKeyDown={menuButtonKeys(e => more.open(e, label, actions, 'more'))}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <circle cx="8" cy="3.5" r="1.4" fill="currentColor" /><circle cx="8" cy="8" r="1.4" fill="currentColor" /><circle cx="8" cy="12.5" r="1.4" fill="currentColor" />
        </svg>
      </button>
      {more.menu}
    </>
  );
}
