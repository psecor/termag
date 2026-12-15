import React, { useState, useRef, useCallback, useEffect } from 'react';
import { Suspense } from 'react';
import { lazyChunk } from './utils/staleChunk';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { contextLevel } from './utils/thresholds';
import { SIDEBAR_WIDTH_DEFAULT, clampSidebarWidth, effectiveSidebarWidth, readSidebarWidth, writeSidebarWidth } from './utils/sidebarWidth';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ProjectProvider } from './contexts/ProjectContext';
import { ConnectionProvider, useConnection } from './contexts/ConnectionContext';
import { formatSince } from './utils/connection';
import { FeatureFlagsProvider } from './contexts/FeatureFlagsProvider';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { PrsOverlay } from './components/PrsOverlay';
import { FLAGS, useFlag } from './flags';
import { projectKindTraits } from './utils/projectKind';
import { ProjectControl } from './components/ProjectControl';
import { Terminal } from './components/terminalChunk';
import { Hyperspace } from './components/Hyperspace';
import { DailyThemeLayer } from './theme/daily/DailyThemeLayer';
import { ConnectionOverlay } from './components/ConnectionOverlay';
import { PrContextPrompt } from './components/PrContextPrompt';
import { HandoffStrip } from './components/HandoffStrip';
import { canHandOff } from './utils/handoff';
import { useSetupOff } from './hooks/useSetupOff';
import { ReviewButton } from './components/ReviewButton';
import { ReviewDock } from './components/ReviewDock';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ShareDialog } from './components/ShareDialog';
import Preview from './pages/Preview';
import { useBrowserShareHandoff } from './hooks/useBrowserShareHandoff';
import { BrowserDock } from './components/BrowserDock';
import { ThemeProvider, useTheme } from './theme/ThemeProvider';
import { showStarfield } from './theme/apply';
import { useEasedWarp } from './hooks/useEasedWarp';
import { useFlowSample, useTypingBoost } from './hooks/useFlowSample';
import { useStatusFavicon } from './hooks/useStatusFavicon';
import { UsageMini } from './components/UsageMini';
import { LabChatSpend } from './pages/chat/SessionSpend';
import { SpendChip } from './usage/SpendSummary';
import { useProjects } from './contexts/ProjectContext';
import { useAuth as useAuthHook } from './contexts/AuthContext';
import { computeWarpWithFallback, workstreamStatuses } from './utils/warp';
import { sessionName as buildSessionName } from './utils/sessionName';
import { cloneHoldCopy, cloneTile } from './utils/cloneTile';
import { useSetupContext } from './hooks/useSetupContext';
import { statusKey } from './utils/statusKey';
import { rateLimitLabel } from './utils/rateLimit';
import { FOCUS_PANE_EVENT, retryUntil, type FocusPaneDetail } from './utils/workspaceTarget';
import { activityApi, authApi, AuthMode } from './services/api';
import { useReviewPanes } from './hooks/useReviewPanes';
import { useTerminalTabs } from './hooks/useTerminalTabs';
import { terminalSessionName } from './utils/sessionName';
import { boxFeed } from './services/boxFeed';
import { useStartParkedBoxOnOpen } from './hooks/useStartParkedBoxOnOpen';
import { BriefingCard } from './components/BriefingCard';
import { APP_START_LANDING, APP_START_PATH, isAppStartLanding, useLaunchQueue } from './mobile/launch';
import { INITIAL_LOCATION_KEY, notePageLocation, recordUiMode } from './chat/uiMode';
import { useAutomationCheckout } from './chat/useAutomationCheckout';
import { sessionHasChat } from './chat/simpleChat';
import { isAskChatWorkstream, isAskChatWorkstreamWs } from './utils/askChatVisibility';
import { AskChatNote } from './components/AskChatNote';
import { currentOptOut, installedAppMode, MOBILE_MEDIA_QUERY, phoneChatSession, phoneLandingHref, shouldRedirectToMobile } from './mobile/redirect';
import { START_IN_LAB_TARGET, startsInLab } from './chat/startInLab';
import { recordLabOpened } from './chat/labOpened';
import { readRefreshHint } from './onboarding/refreshHint';
import { NoticeBanner } from './notice/NoticeBanner';
import { isLegacyRouteLanding, LEGACY_ROUTE_LANDING, legacyRouteTarget } from './routeRedirects';

const BROWSER_EXPANDED_KEY = 'termag.browserPane.expanded';
function readBrowserExpanded(): Record<string, boolean> {
  try {
    const raw = window.sessionStorage.getItem(BROWSER_EXPANDED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch { return {}; }
}
function writeBrowserExpanded(state: Record<string, boolean>): void {
  try { window.sessionStorage.setItem(BROWSER_EXPANDED_KEY, JSON.stringify(state)); } catch { /* storage unavailable: the state is just not kept */ }
}

function Login() {
  // The backend decides the sign-in mechanism (AUTH_MODE); fetch it so the
  // button label matches reality instead of hardcoding a provider. The entry
  // point is mode-agnostic — the backend routes /auth/login accordingly.
  const [mode, setMode] = useState<AuthMode | null>(null);
  useEffect(() => {
    authApi.config().then(c => setMode(c.mode)).catch(() => {});
  }, []);
  const label = mode === 'okta' ? 'Sign in with Okta'
    : mode === 'oidc' ? 'Sign in with SSO'
    : mode === 'google' ? 'Sign in with Google'
    : 'Sign in';

  // onboarding-refresh-enabled, as this browser last saw it for a signed-in
  // user: the sign-in page has no user to evaluate it for (onboarding/refreshHint.ts).
  const [refresh] = useState(readRefreshHint);
  if (refresh) return <Suspense fallback={null}><SignIn label={label} /></Suspense>;

  return (
    <div className="login-page">
      <div className="login-card">
        <h1>termag</h1>
        <p>Workspace manager</p>
        <a href="/termag/auth/login" className="btn-primary">{label}</a>
      </div>
    </div>
  );
}

// ?narrow=N in the URL overrides the default breakpoint. Lets users on
// lower-resolution screens keep the side-by-side layout at widths where
// it would otherwise collapse. Read once at mount; bookmark the URL with
// the param to persist across visits.
function useIsNarrow(defaultBreakpoint = 1600) {
  const breakpoint = (() => {
    const raw = new URLSearchParams(window.location.search).get('narrow');
    const n = raw ? parseInt(raw, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : defaultBreakpoint;
  })();
  const [narrow, setNarrow] = useState(window.innerWidth < breakpoint);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const handler = (e: MediaQueryListEvent) => setNarrow(e.matches);
    mq.addEventListener('change', handler);
    setNarrow(mq.matches);
    return () => mq.removeEventListener('change', handler);
  }, [breakpoint]);
  return narrow;
}

function MainLayout() {
  const { user } = useAuthHook();
  const { projects, activeProjectId, statusMap, getActiveWorkstream, setActiveWorkstream } = useProjects();
  const connection = useConnection();
  useStatusFavicon();

  useEffect(() => {
    if (!user) return;
    boxFeed.start();
    // The feed polls only while a box is changing, so a tab left in the
    // background keeps a list from before a box started elsewhere. Coming
    // back to it refetches, unless a list landed in the last 30 s.
    const onVisible = () => { if (document.visibilityState === 'visible') void boxFeed.reloadIfOlderThan(30_000); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      boxFeed.stop();
    };
  }, [user]);

  // The starfield shows when the user's theme asks for it in the dark palette
  // (its white stars on a dark fade don't belong in light). Otherwise
  // .app-layout paints --bg-backdrop, which the theme sets
  // (theme/ThemeProvider.tsx): the palette's base colour, or the user's solid
  // colour.
  const { theme } = useTheme();
  const showHyperspace = showStarfield(theme);
  // Thanksgiving: the user's turkeys, while the flag offers them.
  const turkeysAllowed = useFlag(FLAGS.thanksgivingTurkeys, false);
  const starfieldTurkeys = turkeysAllowed && theme.starfieldTurkeys === true;

  const activeWorkstream = activeProjectId ? getActiveWorkstream(activeProjectId) : 'main';
  const activeProject = useAutomationCheckout(activeProjectId, activeWorkstream, projects.find(p => p.id === activeProjectId));
  useStartParkedBoxOnOpen(activeProject, activeWorkstream);

  const hasAgent = activeProject?.workflows.some(w => w.type === 'agent');
  const setupCtx = useSetupContext(activeProject);
  const cloneHeld = cloneTile(activeProject?.setupStatus, setupCtx).holdTerminal;
  const cloneHold = cloneHeld
    ? cloneHoldCopy(activeProject?.setupStatus, activeProject?.setupError, setupCtx)
    : '';
  const username = user?.unixUsername ?? '';
  const sessionOwner = activeProject?.ownerUsername ?? username;
  // An ask thread's chat has no pane: Lab shows a note that points to the chat view, not two terminals the socket refuses.
  const askChatShown = Boolean(activeProject) && (isAskChatWorkstream(activeWorkstream) || Boolean(activeProject?.workstreams?.some(w => w.name === activeWorkstream && isAskChatWorkstreamWs(w))));
  // Hand off from the context card: owner only, behind agent-handoff-enabled.
  // The route takes the workstream's id.
  const handoffOn = useFlag(FLAGS.agentHandoff, false);
  // Browser pane: a headless Chromium on the project's
  // box, docked under the ctrl terminal. Expanded per project + workstream;
  // collapsing closes the browser on the box.
  // Preview shares: the default lifetime the owner's
  // "Share…" on the dock preselects.
  const previewShareTtl = useFlag(FLAGS.previewShareTtlHours, 24);
  // The share dialog, open with the page the owner's pane shows (its links open there).
  const [sharing, setSharing] = useState<{ atPath: string | null } | null>(null);
  // Kept in sessionStorage for this tab: Settings and the dashboard unmount
  // the workspace, and a pane that was open should be open on the way back
  // (the box keeps its browser parked for a minute for the same reason).
  const [browserExpanded, setBrowserExpanded] = useState<Record<string, boolean>>(() => readBrowserExpanded());
  const browserKey = activeProject ? `${activeProject.id}/${activeWorkstream}` : '';
  const toggleBrowser = useCallback(() => {
    setBrowserExpanded(prev => {
      const next = { ...prev, [browserKey]: !prev[browserKey] };
      writeBrowserExpanded(next);
      return next;
    });
  }, [browserKey]);
  const handoffWs = activeProject?.workstreams.find(w => w.name === activeWorkstream);
  // A box with termag setup off has no termag-handoff skill.
  const activeOnSetupOff = useSetupOff(activeProject?.instanceId);
  // The workstream's stored agent, as the menus read it: only one that can write a handoff gets the button.
  const handoffProvider = handoffWs
    ? activeProject?.workflows.find(w => w.type === 'agent' && w.workstreamId === handoffWs.id)?.provider ?? user?.defaultAgentProvider ?? 'claude'
    : null;
  const handoffWorkstreamId = handoffOn && activeProject && handoffWs && activeProject.role !== 'collaborator'
    && projectKindTraits(activeProject.kind).canHandOff && canHandOff(handoffProvider) && !activeOnSetupOff
    ? handoffWs.id
    : null;
  const agentSession = activeProject
    ? buildSessionName(sessionOwner, activeProject.name, 'agent', activeWorkstream)
    : '';
  // The agent, backend and model the row records for this workstream (Switch
  // agent and a handoff restart rewrite them, a backend- or model-only switch
  // included). Only these, never the live status source, feed the agent
  // Terminal's key below: the source also flips when the agent exits to a
  // shell, which must not remount the pane.
  const wsAgentRow = activeProject
    ? activeProject.workflows.find(w => w.type === 'agent' && w.workstreamId === activeProject.workstreams.find(ws => ws.name === activeWorkstream)?.id) ?? null
    : null;
  const ctrlSession = activeProject
    ? buildSessionName(sessionOwner, activeProject.name, 'ctrl', activeWorkstream)
    : '';
  // Review panes (Review button → a ReviewDock each under the ctrl terminal),
  // per project+workstream: up to 8 with parallel-reviews-enabled
  // (hooks/useReviewPanes.ts).
  const parallelReviewsOn = useFlag(FLAGS.parallelReviews, false);
  const reviews = useReviewPanes({
    projectId: activeProject?.id ?? null,
    workstream: activeWorkstream,
    owner: sessionOwner,
    projectName: activeProject?.name ?? null,
    status: statusMap[statusKey(activeProject?.instanceId, agentSession)],
  });
  const { expandFor: expandReviewFor } = reviews;

  // Terminal slots: the ctrl pane is the first tab;
  // + adds another shell in the workstream, ✕ closes one. The tab list is
  // what tmux says (hooks/useTerminalTabs.ts), fetched per project+workstream
  // and updated optimistically. Confirm state for the ✕, which kills any
  // program running in the pane.
  const terminalTabsOn = useFlag(FLAGS.terminalTabs, false);
  const terminalTabs = useTerminalTabs({ projectId: activeProject?.id ?? null, workstream: activeWorkstream, enabled: terminalTabsOn });
  // Latest tabs hook for the focus handler, whose listener registers once (a
  // changed setActiveSlot is stable, but the hook object is not).
  const terminalTabsRef = useRef(terminalTabs);
  terminalTabsRef.current = terminalTabs;
  const [confirmCloseSlot, setConfirmCloseSlot] = useState<number | null>(null);
  // The active slot's session name; null activeSlot is the ctrl pane itself.
  // The active slot's session name derives from the slot number alone — not
  // from the fetched tab list, which lags behind the switch (a focus retry
  // must not attach the ctrl pane while the list is still in flight).
  const activeSlot = terminalTabs.activeSlot;
  const activeTerminalSession = activeProject && activeSlot !== null && activeSlot >= 2
    ? terminalSessionName(sessionOwner, activeProject.name, activeWorkstream, activeSlot)
    : ctrlSession;

  const typingBoost = useTypingBoost();
  const { typing, onActivity } = typingBoost;

  // Heartbeat for human activity tracking — send every 30s while typing
  useEffect(() => {
    if (!typing || !activeProject) return;
    activityApi.heartbeat(activeProject.name, activeProject.instanceId ?? null).catch(() => {});
    const interval = setInterval(() => {
      if (activeProject) {
        activityApi.heartbeat(activeProject.name, activeProject.instanceId ?? null).catch(() => {});
      }
    }, 30_000);
    return () => clearInterval(interval);
  }, [typing, activeProject]);

  const warpModel = computeWarpWithFallback(workstreamStatuses(projects, statusMap, username), typing);
  const activeCount = warpModel.workingCount + warpModel.waitingCount;
  // Sidebar speed readout, eased toward the target by a timer rather than by
  // the canvas, so it keeps moving when the starfield is off or frozen.
  const warpSpeed = useEasedWarp(warpModel.targetWarp);

  useFlowSample(warpModel.targetWarp, Boolean(user), typingBoost);

  const isActive = warpModel.isActive;
  const warpStr = warpSpeed < 10 ? warpSpeed.toFixed(1) : Math.floor(warpSpeed).toString();

  useEffect(() => {
    if (!('BroadcastChannel' in window)) return;

    const channel = new BroadcastChannel('termag-warp-speed');
    channel.postMessage({ warpSpeed });
    return () => channel.close();
  }, [warpSpeed]);

  // Responsive layout
  const isNarrow = useIsNarrow();
  const [activePane, setActivePane] = useState<'agent' | 'ctrl'>('agent');
  // A share link's handoff to the owner's own pane: the dock opened (in the
  // ctrl column, brought forward on a narrow viewport), and the share for
  // its first dial only.
  const expandDock = useCallback((key: string) => {
    setBrowserExpanded(prev => {
      const next = { ...prev, [key]: true };
      writeBrowserExpanded(next);
      return next;
    });
  }, []);
  const showCtrl = useCallback(() => setActivePane('ctrl'), []);
  const { openShare: browserOpenShare, consumeOpenShare } = useBrowserShareHandoff({ browserKey, isNarrow, expandDock, showCtrl });

  // A status-strip row or search hit switched here and names a pane:
  // open the review dock, or bring the ctrl pane
  // forward. The dock lives in the ctrl column, which narrow mode only
  // mounts on the ctrl tab. The terminals remount on the switch, so focus
  // retries until the pane is there.
  useEffect(() => {
    let cancel: (() => void) | null = null;
    const onFocusPane = (e: Event) => {
      const { projectId, workstream, pane, session, slot } = (e as CustomEvent<FocusPaneDetail>).detail;
      if (isNarrow) setActivePane(pane === 'agent' ? 'agent' : 'ctrl');
      if (pane === 'review') {
        // The pane it names, else the first one.
        expandReviewFor(projectId, workstream, session);
        return;
      }
      // A terminal tab the hit is about: activate the
      // slot inside the retry — the tab list resets when the switch's fetch
      // lands, so the first attempts may be clobbered — and only call the
      // attempt won when the focused textarea belongs to THAT tab's terminal
      // (the holder is tagged with the active slot), never the outgoing one's.
      const wanted = pane === 'ctrl' ? (slot !== undefined && slot >= 2 ? slot : null) : undefined;
      const setSlot = wanted !== undefined ? () => terminalTabsRef.current.setActiveSlot(wanted) : null;
      cancel?.();
      cancel = retryUntil(() => {
        setSlot?.();
        const holder = wanted !== undefined
          ? document.querySelector(`#terminal-ctrl [data-active-slot="${wanted === null ? 1 : wanted}"]`)
          : document.querySelector(`#terminal-${pane}`);
        const el = holder?.querySelector('textarea');
        el?.focus();
        return !!el && document.activeElement === el;
      });
    };
    window.addEventListener(FOCUS_PANE_EVENT, onFocusPane);
    return () => { window.removeEventListener(FOCUS_PANE_EVENT, onFocusPane); cancel?.(); };
  }, [isNarrow, expandReviewFor]);

  // Adjustable agent/ctrl split (wide mode only). Agent pane gets `agentPct`%
  // of the width; the divider drags it (clamped 15–85), double-click resets to
  // 50. Persisted to localStorage. The terminals' own ResizeObserver refits
  // them as the panes resize, so nothing else to wire.
  const [agentPct, setAgentPct] = useState<number>(() => {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('termag-pane-split') : null;
    const n = raw ? parseFloat(raw) : NaN;
    return Number.isFinite(n) && n >= 15 && n <= 85 ? n : 50;
  });
  const panesRef = useRef<HTMLDivElement>(null);
  const draggingDivider = useRef(false);
  useEffect(() => {
    try { localStorage.setItem('termag-pane-split', String(agentPct)); } catch { /* private mode */ }
  }, [agentPct]);
  const onDividerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingDivider.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);
  const onDividerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingDivider.current || !panesRef.current) return;
    const rect = panesRef.current.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    setAgentPct(Math.max(15, Math.min(85, pct)));
  }, []);
  const onDividerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    draggingDivider.current = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  }, []);

  // Adjustable sidebar width: a handle on its right edge drags it (clamped
  // 180–480), double-click resets, remembered per browser. The project list
  // reflows on its own; nothing else measures the sidebar.
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readSidebarWidth(typeof localStorage !== 'undefined' ? localStorage : null));
  const sidebarRef = useRef<HTMLDivElement>(null);
  const draggingSidebar = useRef(false);
  useEffect(() => { writeSidebarWidth(typeof localStorage !== 'undefined' ? localStorage : null, sidebarWidth); }, [sidebarWidth]);
  // The saved width is capped against the live viewport so the terminals and
  // the handle stay visible when a width saved on a desktop meets a phone.
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : SIDEBAR_WIDTH_DEFAULT * 4));
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const sidebarPx = effectiveSidebarWidth(sidebarWidth, viewportWidth);
  const onSidebarHandleDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingSidebar.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);
  const onSidebarHandleMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingSidebar.current || !sidebarRef.current) return;
    setSidebarWidth(clampSidebarWidth(e.clientX - sidebarRef.current.getBoundingClientRect().left));
  }, []);
  const onSidebarHandleUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    draggingSidebar.current = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  }, []);

  return (
    <div className="app-layout">
      {/* Sustained-offline takeover: dims everything below (fixed, z 200). */}
      <ConnectionOverlay />
      {/* Theme of the day; the turkeys win over its sprite. */}
      <DailyThemeLayer suppressSprite={showHyperspace && starfieldTurkeys} />
      {showHyperspace && (
        <div className="app-hyperspace-bg">
          <Hyperspace
            activeCount={activeCount}
            typingBoost={typing}
            targetWarp={warpModel.targetWarp}
            connection={connection.state}
            turkeys={starfieldTurkeys}
          />
        </div>
      )}
      <div className="app-sidebar" ref={sidebarRef} style={{ ['--control-width' as string]: `${sidebarPx}px` } as React.CSSProperties}>
        <div className="app-control">
          <ProjectControl />
        </div>
        <div
          className="app-sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          title="Drag to resize the sidebar; double-click to reset"
          onPointerDown={onSidebarHandleDown}
          onPointerMove={onSidebarHandleMove}
          onPointerUp={onSidebarHandleUp}
          onPointerCancel={onSidebarHandleUp}
          onDoubleClick={() => setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
        />
        {/* Indicators own the sidebar's bottom edge: the project list above
            scrolls to a hard stop here instead of sliding underneath them.
            The thermometer and warp readout are opt-in (Settings →
            Appearance). The readout is meaningless without live statuses, so
            it is hidden while the connection banner over the terminals says
            why. */}
        {theme.sidebarActivity && (
          <div className="app-sidebar-footer">
            <UsageMini />
            {connection.state === 'online' && (
              <div className="warp-indicator" data-active={isActive || undefined}>
                {warpStr}<em>c</em>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="app-terminals">
        <NoticeBanner className="app-notice" />
        {connection.state !== 'online' && (
          <div
            className="connection-banner"
            data-connection={connection.state}
            role="status"
            aria-live="polite"
            title={connection.lastContactAt
              ? `Last contact with termag: ${new Date(connection.lastContactAt).toLocaleTimeString()}`
              : 'No contact with termag yet'}
          >
            {connection.state === 'offline'
              ? <>Connection to termag lost{connection.lastContactAt != null && <> · last contact {formatSince(connection.now - connection.lastContactAt)} ago</>} · statuses below are stale · retrying</>
              : <>Reconnecting to termag…</>}
          </div>
        )}
        <div className="app-project-bar">
          {/* A person's own spend, behind usage-spend-enabled: the month's headline, to Settings › Usage. */}
          <SpendChip />
          {activeProject ? (
            activeWorkstream === 'main'
              ? activeProject.name
              : <>{activeProject.name} <span className="workstream-bar-badge">{activeWorkstream}</span></>
          ) : '—'}
          {/* This chat's own spend (Per chat), behind session-spend-enabled: the chat header's
              figure and tip (pages/chat/SessionSpend.tsx, T11a), beside its name; the person's month is the chip's. */}
          {activeProject && <LabChatSpend workstreams={activeProject.workstreams} name={activeWorkstream} />}
          {activeProject && (() => {
            const st = statusMap[statusKey(activeProject.instanceId, agentSession)];
            if (st?.rateLimited) {
              return (
                <span className="rate-limit-bar-badge" title={st.rateLimited}>
                  {rateLimitLabel(st.rateLimited)}
                </span>
              );
            }
            const ctx = st?.contextTokens;
            if (ctx == null) return null;
            const level = contextLevel(ctx);
            const label = ctx >= 1_000_000 ? `${(ctx / 1_000_000).toFixed(1)}M` : `${Math.round(ctx / 1000)}K`;
            const title = level === 'ok' ? 'Context tokens' : 'Context tokens: consider /clear';
            return (
              <span className={`ctx-bar-badge ctx-bar-${level}`} title={title}>
                {label}
              </span>
            );
          })()}
          {isNarrow && activeProject && hasAgent && !askChatShown && (
            <div className="pane-tabs">
              <button
                className={`pane-tab ${activePane === 'agent' ? 'active' : ''}`}
                onClick={() => setActivePane('agent')}
              >agent</button>
              <button
                className={`pane-tab ${activePane === 'ctrl' ? 'active' : ''}`}
                onClick={() => setActivePane('ctrl')}
              >ctrl</button>
            </div>
          )}
        </div>
        <div className="app-panes" ref={panesRef}>
          {/* Home view: with no project selected, the latest briefing stands
              where the two empty panes would be. Reading it is not activity. */}
          {!activeProject && (
            <div className="app-home-briefing">
              <BriefingCard variant="compact" />
            </div>
          )}
          {activeProject && (!isNarrow || activePane === 'agent' || askChatShown) && (
            <div
              className="app-agent"
              id="terminal-agent"
              style={(!isNarrow && activeProject && hasAgent && !askChatShown) ? { flex: `0 0 ${agentPct}%` } : undefined}
            >
              {askChatShown && activeProject ? (
                <AskChatNote projectId={activeProject.id} workstream={activeWorkstream} />
              ) : activeProject && hasAgent && !cloneHeld ? (
                <>
                  <Terminal
                    sessionName={agentSession}
                    projectId={activeProject.id}
                    workstream={activeWorkstream}
                    instanceId={activeProject.instanceId}
                    boxOwner={activeProject.ownerUsername}
                    collaborator={activeProject.role === 'collaborator'}
                    active={true}
                    autoFocus={!isNarrow || activePane === 'agent'}
                    onActivity={onActivity}
                    // The row's agent, backend and model in the key remount the
                    // pane on any switch (a backend- or model-only one included),
                    // so the new agent starts on a fresh buffer instead of
                    // appending under the old agent's transcript.
                    key={`${activeProject.id}-${activeWorkstream}-${wsAgentRow?.provider ?? ''}-${wsAgentRow?.backend ?? ''}-${wsAgentRow?.model ?? ''}-agent${isNarrow ? `-${activePane}` : ''}`}
                  />
                  {/* Overlay strip across the top of THIS pane (.app-agent is
                      position: relative): "PR opened" with Compact / Clear / Keep. */}
                  <PrContextPrompt
                    projectId={activeProject.id}
                    instanceId={activeProject.instanceId}
                    workstream={activeWorkstream}
                    session={agentSession}
                    status={statusMap[statusKey(activeProject.instanceId, agentSession)]}
                    handoffWorkstreamId={handoffWorkstreamId}
                  />
                  {/* A handoff of this pane in progress. */}
                  <HandoffStrip
                    status={statusMap[statusKey(activeProject.instanceId, agentSession)]}
                    canAbort={activeProject.role !== 'collaborator'}
                    instanceId={activeProject.instanceId}
                  />
                  {/* Lower-right overlay: start a Devin review of the PR being worked on. */}
                  <ReviewButton
                    projectId={activeProject.id}
                    workstream={activeWorkstream}
                    panes={reviews.panes}
                    parallel={parallelReviewsOn}
                    onStarted={reviews.onStarted}
                    key={`${activeProject.id}-${activeWorkstream}-review-btn`}
                  />
                </>
              ) : (
                <div className="empty-pane">
                  {cloneHeld ? cloneHold : activeProject ? 'Add an agent workflow →' : 'Select a project'}
                </div>
              )}
            </div>
          )}
          {!isNarrow && activeProject && hasAgent && !askChatShown && (
            <div
              className="pane-divider"
              onPointerDown={onDividerDown}
              onPointerMove={onDividerMove}
              onPointerUp={onDividerUp}
              onDoubleClick={() => setAgentPct(50)}
              title="Drag to resize · double-click to reset"
            />
          )}
          {activeProject && !askChatShown && (!isNarrow || activePane === 'ctrl') && (
            <div className={`app-ctrl ${isNarrow ? 'app-ctrl-full' : ''}`} id="terminal-ctrl">
              {activeProject && hasAgent && !cloneHeld ? (
                <>
                  {/* Terminal tabs: ctrl plus the workstream's
                      shell slots; the active one's Terminal fills .app-ctrl-term. */}
                  {terminalTabsOn && (
                    <div className="terminal-tabs" role="tablist" aria-label="Terminals">
                      <button
                        role="tab"
                        aria-selected={terminalTabs.activeSlot === null}
                        className={`terminal-tab ${terminalTabs.activeSlot === null ? 'active' : ''}`}
                        onClick={() => terminalTabs.setActiveSlot(null)}
                      >ctrl</button>
                      {terminalTabs.tabs.map(t => (
                        <span key={t.slot} className="terminal-tab-holder">
                          <button
                            role="tab"
                            aria-selected={terminalTabs.activeSlot === t.slot}
                            className={`terminal-tab ${terminalTabs.activeSlot === t.slot ? 'active' : ''}`}
                            onClick={() => terminalTabs.setActiveSlot(t.slot)}
                          >{t.label}</button>
                          <button
                            className="terminal-tab-close"
                            title={`Close ${t.label} (kills anything running in it)`}
                            aria-label={`Close ${t.label}`}
                            onClick={() => setConfirmCloseSlot(t.slot)}
                          >✕</button>
                        </span>
                      ))}
                      <button
                        className="terminal-tab-add"
                        title={terminalTabs.tabs.length >= 7 ? 'All 8 terminals in this workstream are in use' : 'Add a terminal'}
                        disabled={terminalTabs.adding || terminalTabs.tabs.length >= 7}
                        onClick={() => { void terminalTabs.add(); }}
                      >+</button>
                      {terminalTabs.error && (
                        <span className="terminal-tab-error" role="alert">
                          {terminalTabs.error}
                          <button className="terminal-tab-error-close" aria-label="Dismiss" onClick={terminalTabs.clearError}>✕</button>
                        </span>
                      )}
                    </div>
                  )}
                  <div className="app-ctrl-term" data-active-slot={activeSlot !== null && activeSlot >= 2 ? activeSlot : 1}>
                    <Terminal
                      sessionName={activeTerminalSession}
                      projectId={activeProject.id}
                      workstream={activeWorkstream}
                      instanceId={activeProject.instanceId}
                      boxOwner={activeProject.ownerUsername}
                      collaborator={activeProject.role === 'collaborator'}
                      active={true}
                      autoFocus={isNarrow && activePane === 'ctrl'}
                      onActivity={onActivity}
                      key={`${activeProject.id}-${activeWorkstream}-${activeSlot !== null && activeSlot >= 2 ? `slot${activeSlot}` : 'ctrl'}${isNarrow ? `-${activePane}` : ''}`}
                    />
                  </div>
                  {/* The review panes dock under the ctrl terminal, slot order:
                      a one-line bar each collapsed; the open ones share the column. */}
                  {reviews.panes.map((p, i) => (
                    <ReviewDock
                      key={p.session}
                      projectId={activeProject.id}
                      instanceId={activeProject.instanceId}
                      boxOwner={activeProject.ownerUsername}
                      collaborator={activeProject.role === 'collaborator'}
                      workstream={activeWorkstream}
                      sessionName={p.session}
                      // The sweep owns the truth; a lost connection greys the status glyph
                      // client-side (`.stale`) instead of an offline poller answer.
                      status={{ alive: true, state: p.state, pr: p.pr, url: p.url, reviewer: p.reviewer ?? null }}
                      review={p}
                      expanded={reviews.isExpanded(p, i)}
                      onToggle={() => reviews.toggle(p, i)}
                      onStop={() => reviews.stop(p.session)}
                      onCollapseAll={i === 0 && reviews.openCount > 1 ? reviews.collapseAll : undefined}
                    />
                  ))}
                  {/* The browser pane docks under the review pane: a one-line
                      bar collapsed, most of the column expanded. */}
                  <BrowserDock
                    projectId={activeProject.id}
                    workstream={activeWorkstream}
                    expanded={browserExpanded[browserKey] ?? false}
                    onToggle={toggleBrowser}
                    openShare={browserOpenShare}
                    onOpenShareUsed={consumeOpenShare}
                    showReset
                    onShare={activeProject.role !== 'collaborator' ? (atPath) => setSharing({ atPath }) : undefined}
                  />
                  {sharing && (
                    <ShareDialog
                      projectId={activeProject.id}
                      workstream={activeWorkstream}
                      defaultTtlHours={previewShareTtl}
                      atPath={sharing.atPath}
                      onClose={() => setSharing(null)}
                      // The dev stack running is another workstream's: the dialog follows the workspace there.
                      onSwitchWorkstream={(ws) => setActiveWorkstream(activeProject.id, ws)}
                    />
                  )}
                  {confirmCloseSlot !== null && (
                    <ConfirmDialog
                      message={`Close ${terminalTabs.tabs.find(t => t.slot === confirmCloseSlot)?.label ?? `term ${confirmCloseSlot}`}? Anything running in it stops with it.`}
                      confirmLabel="Close terminal"
                      onConfirm={() => { void terminalTabs.close(confirmCloseSlot); setConfirmCloseSlot(null); }}
                      onCancel={() => setConfirmCloseSlot(null)}
                    />
                )}
                </>
              ) : (
                <div className="empty-pane">
                  {cloneHeld ? cloneHold : activeProject ? 'Add an agent workflow →' : 'Select a project'}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {/* ?prs=<view>: the PR overlay, over the workspace (opened from the status strip's PRs tile). */}
      <PrsOverlay />
    </div>
  );
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="loading-screen">Loading…</div>;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}


const Dashboard = lazyChunk(() => import('./pages/Dashboard'));
const Settings = lazyChunk(() => import('./pages/Settings'));
const Admin = lazyChunk(() => import('./pages/Admin'));
const SpawnNetwork = lazyChunk(() => import('./pages/SpawnNetwork'));
const Automations = lazyChunk(() => import('./pages/Automations'));
const Environments = lazyChunk(() => import('./pages/Environments'));
const Welcome = lazyChunk(() => import('./pages/Welcome'));
const SignIn = lazyChunk(() => import('./pages/welcome/SignIn'));
const MobileApp = lazyChunk(() => import('./pages/mobile/MobileApp'));
const ChatApp = lazyChunk(() => import('./pages/chat/ChatApp'));

/** Whether Lab sends this browser on to the phone client or the chat (MobileRedirectGate). */
function labSendsToPhone(): boolean {
  const phoneLike = typeof window !== 'undefined' && window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  const installed = typeof window !== 'undefined' && installedAppMode(window);
  return shouldRedirectToMobile({ phoneLike, optedOut: currentOptOut(installed), installed });
}

/** Sends phones opening Lab to the phone client, or a chat-capable landing to chat. */
function MobileRedirectGate({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const { projects, projectsLoaded, projectsLoadFailed } = useProjects();
  const toPhone = labSendsToPhone();
  // Keep the landing even if ProjectContext seeds the remembered project while the list loads.
  const [landing] = useState(() => {
    const loaded = location.key === INITIAL_LOCATION_KEY || isAppStartLanding(location.state);
    return { search: location.search, loaded, session: toPhone && loaded ? phoneChatSession(location.search) : null };
  });
  const [hasChat, setHasChat] = useState<boolean | undefined>(landing.session ? undefined : false);
  useEffect(() => {
    const session = landing.session;
    if (hasChat !== undefined || !session) return;
    if (projectsLoaded) setHasChat(sessionHasChat(projects, session.projectId, session.workstream));
    else if (projectsLoadFailed) setHasChat(false);
  }, [hasChat, landing.session, projects, projectsLoaded, projectsLoadFailed]);
  if (toPhone) {
    if (hasChat === undefined) return <div className="loading-screen">Loading…</div>;
    return <GateRedirect to={phoneLandingHref({ search: landing.search, loaded: landing.loaded, hasChat })} />;
  }
  return <>{children}</>;
}

/** Repeats a landing redirect when ProjectContext writes the URL in the same commit. */
function GateRedirect({ to, state }: { to: string; state?: unknown }) {
  const { key } = useLocation();
  return <Navigate key={key} to={to} replace state={state} />;
}

/**
 * Start in Lab (chat/startInLab.ts): a page load at the bare address, by a
 * person who chose it, goes to Lab before the chat mounts. It decides once,
 * from where the page was loaded, and stays a landing in Lab (APP_START_LANDING).
 */
function StartInLabGate({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const { user } = useAuth();
  const [toLab] = useState(() => startsInLab({
    landing: location.key === INITIAL_LOCATION_KEY || isAppStartLanding(location.state),
    legacyRoute: isLegacyRouteLanding(location.state),
    pathname: location.pathname, search: location.search, hash: location.hash,
    startInLab: user?.startInLab, toPhone: labSendsToPhone(),
  }));
  const recorded = useRef(false);
  useEffect(() => {
    if (!toLab || recorded.current) return;
    recorded.current = true;
    recordLabOpened('start-in-lab');
  }, [toLab]);
  if (toLab) return <GateRedirect to={START_IN_LAB_TARGET} state={APP_START_LANDING} />;
  return <>{children}</>;
}

function PageEntryTracker() {
  const { key } = useLocation();
  useEffect(() => { notePageLocation(key); }, [key]);
  return null;
}

/** The installed app's start_url (mobile/launch.ts): the workspace URL, which lands in the chat on a phone and on a desktop alike, or in Lab on a desktop with Start in Lab on (StartInLabGate). */
function AppStart() {
  return <Navigate to="/" replace state={APP_START_LANDING} />;
}

/**
 * First-run gate for the workspace: a user who has never finished setup and
 * has no projects is sent to /welcome. /welcome itself is
 * outside this gate, and finishing/skipping clears the flag.
 */
function FirstRunGate({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  if (user?.needsOnboarding) return <Navigate to="/welcome" replace />;
  return <>{children}</>;
}

export default function App() {
  useLaunchQueue();
  return (
    <AuthProvider>
      <ThemeProvider>
        {/* Inside ThemeProvider so the error card has the theme's variables;
            around every route so a crash anywhere shows a message, not a blank page. */}
        <AppErrorBoundary>
        <PageEntryTracker />
        <AppRoutes />
        </AppErrorBoundary>
      </ThemeProvider>
    </AuthProvider>
  );
}

function AppRoutes() {
  const location = useLocation();
  const redirect = legacyRouteTarget(location);
  // A compatibility redirect is still the page's landing, not an in-app Lab visit.
  if (redirect) return <Navigate to={redirect} replace state={location.key === INITIAL_LOCATION_KEY ? LEGACY_ROUTE_LANDING : location.state} />;
  return <Routes>
          <Route path="/login" element={<Login />} />
          {/* Dashboard: its own route, deliberately outside FeatureFlagsProvider /
              ProjectProvider / MainLayout — no status WebSocket, no terminals, no
              hyperspace canvas, and no human heartbeat (reading the dashboard must
              not count as working time). Lazy so Recharts stays out of the
              workspace bundle. Suspense sits INSIDE RequireAuth so a logged-out
              visitor never downloads the chunk. */}
          <Route
            path="/dashboard"
            element={
              <RequireAuth>
                <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                  <Dashboard />
                </Suspense>
              </RequireAuth>
            }
          />
          {/* A reviewer's preview: its own page, outside
              the workspace and every gate (first run, phone, simple UI), with no
              flags provider: the server decides what a reviewer sees. */}
          <Route
            path="/preview/:shareId"
            element={
              <RequireAuth>
                <Preview />
              </RequireAuth>
            }
          />
          {/* First-run setup: its own page, outside the workspace layout. */}
          <Route
            path="/welcome"
            element={
              <RequireAuth>
                <FeatureFlagsProvider>
                  <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                    <Welcome />
                  </Suspense>
                </FeatureFlagsProvider>
              </RequireAuth>
            }
          />
          {/* Settings: outside the workspace layout, inside FeatureFlagsProvider
              for the flag-gated sections (Notifications, MCP), as /welcome is.
              /settings/mcp?server= opens on the MCP section. */}
          {['/settings', '/settings/mcp'].map(path => (
            <Route
              key={path}
              path={path}
              element={
                <RequireAuth>
                  <FeatureFlagsProvider>
                    {/* So turning the theme of the day on shows it right here. */}
                    <DailyThemeLayer />
                    <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                      <Settings />
                    </Suspense>
                  </FeatureFlagsProvider>
                </RequireAuth>
              }
            />
          ))}
          {/* One spawn tree as a network: mounted like
              the dashboard, so it opens no status WebSocket and sends no heartbeat. */}
          {/* Automations: the index and one automation's page
              with its runs. Mounted like the dashboard (no status socket, no
              heartbeat) but inside FeatureFlagsProvider, as /welcome is. */}
          <Route
            path="/labs/automations"
            element={
              <RequireAuth>
                <FeatureFlagsProvider>
                  <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                    <Automations />
                  </Suspense>
                </FeatureFlagsProvider>
              </RequireAuth>
            }
          />
          <Route
            path="/labs/automations/:id"
            element={
              <RequireAuth>
                <FeatureFlagsProvider>
                  <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                    <Automations />
                  </Suspense>
                </FeatureFlagsProvider>
              </RequireAuth>
            }
          />
          {/* Environments: shared, so every signed-in user
              sees and edits every one. Mounted like Automations. */}
          {['/labs/environments', '/labs/environments/:id', '/labs/environments/:id/history'].map(path => (
            <Route
              key={path}
              path={path}
              element={
                <RequireAuth>
                  <FeatureFlagsProvider>
                    <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                      <Environments history={path.endsWith('/history')} />
                    </Suspense>
                  </FeatureFlagsProvider>
                </RequireAuth>
              }
            />
          ))}
          <Route
            path="/spawns/:rootId"
            element={
              <RequireAuth>
                <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                  <SpawnNetwork />
                </Suspense>
              </RequireAuth>
            }
          />
          <Route
            path="/spawns/session/:projectId/:workstream"
            element={
              <RequireAuth>
                <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                  <SpawnNetwork />
                </Suspense>
              </RequireAuth>
            }
          />
          {/* Admin: same isolation as the dashboard. The
              page redirects non-admins; the server 404s them regardless. */}
          <Route
            path="/admin/*"
            element={
              <RequireAuth>
                <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                  <Admin />
                </Suspense>
              </RequireAuth>
            }
          />
          {/* Phone client: same providers as the workspace,
              no MainLayout — an inbox and a chat view over the agent pane. */}
          <Route
            path="/m/*"
            element={
              <RequireAuth>
                <FirstRunGate>
                <FeatureFlagsProvider>
                  <ConnectionProvider>
                    <ProjectProvider>
                      <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                        <MobileApp />
                      </Suspense>
                    </ProjectProvider>
                  </ConnectionProvider>
                </FeatureFlagsProvider>
                </FirstRunGate>
              </RequireAuth>
            }
          />
          {/* The installed app's start_url: picks /m or /chat, then gets out of the way. */}
          <Route
            path={APP_START_PATH}
            element={
              <RequireAuth>
                <FeatureFlagsProvider>
                  <AppStart />
                </FeatureFlagsProvider>
              </RequireAuth>
            }
          />
          {/* The simple UI (chat-first, terminals on request): same providers
              as the workspace, no MainLayout. */}
          <Route
            path="/*"
            element={
              <RequireAuth>
                <FirstRunGate>
                <FeatureFlagsProvider>
                  <ConnectionProvider>
                    <ProjectProvider>
                      <Suspense fallback={<div className="loading-screen">Loading…</div>}>
                        <StartInLabGate>
                          <ChatApp />
                        </StartInLabGate>
                      </Suspense>
                    </ProjectProvider>
                  </ConnectionProvider>
                </FeatureFlagsProvider>
                </FirstRunGate>
              </RequireAuth>
            }
          />
          <Route
            path="/labs/*"
            element={
              <RequireAuth>
                <FirstRunGate>
                <FeatureFlagsProvider>
                  <ConnectionProvider>
                    <ProjectProvider>
                      <MobileRedirectGate>
                        <MainLayout />
                      </MobileRedirectGate>
                    </ProjectProvider>
                  </ConnectionProvider>
                </FeatureFlagsProvider>
                </FirstRunGate>
              </RequireAuth>
            }
          />
        </Routes>;
}
