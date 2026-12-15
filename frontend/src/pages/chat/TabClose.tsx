// Closing the simple UI's tabs, shared by the sidebar (OpenItems.tsx: a tab's
// X and menu, a space's Close all) and the back arrow at the left of a tab
// page's header (a space file, a space's explorer, the agents in no space):
// an X at its right, since the header's Back and Forward (ChatNavButtons.tsx) are its only back controls.
// A close only takes tabs off the list; when it takes the open one, the route
// goes to the tab openItems.tabAfterClose picks: the tab acted on when it
// stays, else the tab shown most recently that is still open
// (OpenItemsState.recent), else the next tab in the open tab's space.
// A file page Expand opened from a side panel's file tab has Back to panel too (useBackToPanel).
import React, { startTransition, useEffect, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { IconButton, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { rowKey as inboxRowKey, stateSince } from '../../mobile/inbox';
import { chatHomeSpace } from '../../chat/chatSpaces';
import { groupOpenItems, recentOpenItemGroups, itemHref, itemKey, tabAfterClose, type OpenItem, type OpenItemGroup } from '../../chat/openItems';
import { useProjects } from '../../contexts/ProjectContext';
import { FLAGS, useFlag } from '../../flags';
import { statusKey } from '../../utils/statusKey';
import { sessionName } from '../../utils/sessionName';
import { useSimpleData, useSimpleDataIfAny } from './simpleData';
import { useReviewsData } from './reviewsData';

/**
 * The sidebar's groups of tabs, by space (openItems.groupOpenItems). A review
 * session is in the sidebar's Reviews section (ReviewsSidebar.tsx), not its
 * space, so it is in no group. Nothing until the spaces load: every tab would
 * show under No space first.
 */
export function useTabGroups(): OpenItemGroup[] {
  const { items, rows, spaces } = useSimpleData();
  const recentOrder = useFlag(FLAGS.chatSidebarRecentOrder, false);
  const { projects, statusMap } = useProjects();
  const byId = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects]);
  const byKey = useMemo(() => new Map(rows.map(r => [inboxRowKey(r.projectId, r.workstream), r])), [rows]);
  const { sessionKeys: reviewSessions } = useReviewsData();
  const tabs = useMemo(
    () => (reviewSessions.size ? items.state.items.filter(i => i.kind !== 'chat' || !reviewSessions.has(inboxRowKey(i.projectId, i.workstream))) : items.state.items),
    [items.state.items, reviewSessions],
  );
  return useMemo(() => {
    if (!spaces.loaded) return [];
    const spaceOf = (c: Parameters<typeof itemKey>[0]) => {
      const row = c.kind === 'chat' ? byKey.get(inboxRowKey(c.projectId, c.workstream)) : undefined;
      return row ? chatHomeSpace(row, spaces.spaces, spaces.index) : undefined;
    };
    const groups = groupOpenItems(tabs, spaces.spaces.map(s => s.name), spaceOf);
    return recentOrder ? recentOpenItemGroups(groups, item => {
      const project = byId.get(item.projectId);
      const at = project?.workstreams.find(w => w.name === item.workstream)?.lastActiveAt;
      const row = byKey.get(inboxRowKey(item.projectId, item.workstream));
      const status = row && project ? statusMap[statusKey(project.instanceId, sessionName(row.owner, project.name, 'agent', item.workstream))] : undefined;
      const times = [at, status?.updatedAt && row ? stateSince(row) : null].map(value => value ? Date.parse(value) : NaN).filter(Number.isFinite);
      if (times.length) return Math.max(...times);
      const fallback = project?.lastActiveAt ? Date.parse(project.lastActiveAt) : NaN;
      return Number.isFinite(fallback) ? fallback : null;
    }) : groups;
  }, [tabs, spaces.loaded, spaces.spaces, spaces.index, byKey, recentOrder, byId, statusMap]);
}

export type CloseTabs = (ids: readonly string[], opts?: { stay?: OpenItem }) => OpenItem | undefined;

/**
 * Closes tabs `ids`. When that closes the open tab, the route goes to the tab
 * tabAfterClose picks (`stay`, the tab acted on, then the tabs shown most
 * recently, a review session's among them, and any of `hidden`, tabs open but in no group), else Home. Returns the
 * tab it goes to, if it goes to one.
 */
export function useCloseTabs(groups: readonly OpenItemGroup[], hidden?: readonly OpenItem[]): CloseTabs {
  const { items, activeTab } = useSimpleData();
  const navigate = useNavigate();
  // Review sessions' tabs, in the sidebar's Reviews rather than a group: still open, so a close can go back to one.
  const { sessionKeys: reviewSessions } = useReviewsData();
  const reviewTabs = useMemo(
    () => (reviewSessions.size ? items.state.items.filter(i => i.kind === 'chat' && reviewSessions.has(inboxRowKey(i.projectId, i.workstream))) : []),
    [items.state.items, reviewSessions],
  );
  return (ids, opts = {}) => {
    if (ids.length === 0) return undefined;
    const next = tabAfterClose(groups, ids, activeTab, { stay: opts.stay, recent: items.state.recent, also: hidden?.length ? [...reviewTabs, ...hidden] : reviewTabs });
    if (next === null) { items.dismiss(ids); return undefined; }
    startTransition(() => {
      items.dismiss(ids);
      navigate(next ? itemHref(next, next.id) : '/');
    });
    return next;
  };
}

/**
 * The X at the right of a tab page's header: closes that tab and goes back to the one shown before it
 * (useCloseTabs), else Home.
 */
export function CloseTabButton() {
  const simple = useSimpleDataIfAny();
  // A page outside the simple UI's tabs (no data, or a route no tab shows) has nothing to close.
  if (!simple?.activeTab) return null;
  return <CloseTab tab={simple.activeTab} />;
}

function CloseTab({ tab }: { tab: string }) {
  const close = useCloseTabs(useTabGroups());
  // LaunchPad's icons need its sprite, which ChatApp loads under the chrome refresh only.
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  // No key closes a tab, so the tooltip names none; Escape stays the page's own.
  return (
    <TooltipTrigger delay={300}>
      <IconButton icon="cancel" variant="minimal" className={`chat-page-close ${LP_THEME}`} aria-label="Close"
        onPress={() => { close([tab]); }} />
      <Tooltip placement="bottom" className={LP_THEME}>Close</Tooltip>
    </TooltipTrigger>
  );
}

/**
 * The route state a panel file tab's Expand leaves on the file's page: where Expand was pressed, and whether the page's
 * tab is Expand's own (none showed the file before), so Back to panel closes it.
 */
interface ExpandedFrom { expandedFrom: string; closesTab: boolean }

export function expandedFrom(href: string, closesTab = true): ExpandedFrom {
  return { expandedFrom: href, closesTab };
}

/**
 * Expand's other face, on the page Expand opened: Back to panel goes back to where Expand was pressed, whose
 * panel still shows the file's tab (SidePanel.tsx openInMain keeps it) and opens again if it was shut (ChatApp's
 * reopenPanel), and closes this page's tab if Expand made it. Null on any other page, a file opened some other way or
 * reloaded from its link, where the header's Close is the way out.
 */
export function useBackToPanel(): (() => void) | null {
  const simple = useSimpleDataIfAny();
  const navigate = useNavigate();
  const state = useLocation().state as Partial<ExpandedFrom> | null;
  const from = typeof state?.expandedFrom === 'string' ? state.expandedFrom : null;
  const tab = simple?.activeTab ?? null;
  if (!simple || !from || !tab) return null;
  const closes = state?.closesTab !== false;
  return () => startTransition(() => {
    if (closes) simple.items.dismiss([tab]);
    navigate(from, { state: { reopenPanel: true } });
  });
}
