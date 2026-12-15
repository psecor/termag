// One conversation in the simple UI: the workstream's agent pane captured and
// parsed into turns (chat/paneChat.ts, as the phone does), one status line,
// answer keys only while the agent waits, the asks it sent and its Claude's
// subagents in a drawer on the composer, and a composer that types into the pane. No terminal is shown here: Open in Lab is the way to one. While
// the chat comes up (box, clone, Claude) it narrates the steps, and a message
// typed before Claude is there waits and is sent once it is.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useProjects } from '../../contexts/ProjectContext';
import { activityApi, sessionsApi, visitsApi } from '../../services/api';
import { PROVIDERS } from '../../providers/registry';
import { boxFeed } from '../../services/boxFeed';
import { useSetupContext } from '../../hooks/useSetupContext';
import { cloneTile } from '../../utils/cloneTile';
import { sessionName } from '../../utils/sessionName';
import { statusKey } from '../../utils/statusKey';
import { parsePane } from '../../chat/paneChat';
import { BlockView, DraftView } from '../../chat/Blocks';
import { chatNoticePlacement } from '../../chat/chatNotices';
import { useChatNotices } from '../../chat/useChatNotices';
import { RestartNotice } from '../../chat/RestartNotice';
import { draftAfterSend, flattenForSend, MAX_KEYS, sendErrorText } from '../../chat/compose';
import { useFollowBottom } from '../../chat/useFollowBottom';
import { useAutoGrow } from '../../chat/useAutoGrow';
import { useTranscriptFocus } from '../../chat/transcriptFocus';
import { quickKeys, QuickKey } from '../../chat/quickKeys';
import { paneKey, useCapture } from '../../chat/useCapture';
import { conversationBlocks, fullUiHref, repoSlug, showAnswerKeys, statusLine } from '../../chat/simpleChat';
import { recordLabOpened } from '../../chat/labOpened';
import { useIsPhoneDevice } from '../../chat/useIsPhoneDevice';
import { desktopSessionHref, expectDesktopOpen, openDesktopLink } from '../../chat/desktopLinks';
import { agentUp, bootEstimateMinutes, preLaunchTail, setupSteps, showSetup, statusSinceConnect, STUCK_AFTER_MS, stuckPaneTail } from '../../chat/newChat';
import { startParkedBoxForSend } from '../../hooks/useStartParkedBoxOnOpen';
import { SetupSteps } from '../../chat/SetupSteps';
import { useQueuedMessage } from '../../chat/useQueuedMessage';
import { useComposerText } from '../../chat/useHandedDraft';
import { ClaudeLoginCard } from '../../chat/ClaudeLoginCard';
import { StartBoxNotice } from '../../components/StartBoxNotice';
import { paneChatShowsStartBox } from '../../chat/startBox';
import { claudeSignInApplies } from '../../chat/claudeLogin';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import { providerFor, STATUS_GLYPH } from '../../mobile/inbox';
import { FLAGS, useFlag } from '../../flags';
import { ChatHistoryButton, ChatMoreButton, SidePanelButton, useChatChrome } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { ProjectCrumb, useOwnProject } from './SessionHeader';
import { SessionSpend, spendMenuAction, useSessionSpendView } from './SessionSpend';
import { useProvideScreenCommands } from '../../chat/screenCommands';
import { Button } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { SessionRepoPill } from './SessionRepoPill';
import { AgentIcon } from './OpenItems';
import { ChatSpaceChip } from './SpaceSwatch';
import { useDictation } from '../../chat/useDictation';
import { DictationButton, DictationNote } from '../../chat/DictationButton';
import { SendIcon } from '../../chat/ComposerIcons';
import { ChatBoxTag } from './ChatBoxTag';
import { useSimpleDataIfAny } from './simpleData';
import { recordTypedChatCommand } from '../../usageEvents';
import { AsksDrawer } from './Asks';
import { usePaneAsksUi } from '../../chat/useChatAsks';
import { askStore, askTabId, askThreadOf } from '../../chat/askStore';
import { useShownSubagent } from '../../chat/subagentStore';
import { askAgentName, type AskView } from '../../chat/asks';
import { AgentsDrawer, type SubagentsUi } from './Subagents';
import { subagentStore } from '../../chat/subagentStore';
import { usePaneKeptSubagents, usePaneSubagents } from '../../chat/usePaneSubagents';
import { PaneEarlier } from './PaneEarlier';
import type { SubagentView } from '../../chat/subagents';
import { branchChip, workstreamTitle } from '../../chat/sessionTitle';
import { useDocumentTitle } from '../../chat/useDocumentTitle';
import { PaneInboxBell } from './InboxBell';

// A box on its way back whose pane the chat reads every few seconds while it comes up.
const WAKING_BOX = new Set(['starting', 'awaiting-agent', 'ready']);
// A parked box, which a held message starts.
const PARKED_BOX = new Set(['stopped', 'hibernated']);
// A box on its way up, for an offline pane's "Waking <box>…".
const STARTING_BOX = new Set(['starting', 'awaiting-agent']);
const HELD_START_RETRY_MS = 30_000;
// A box the list says isn't up, whatever the pane's last capture shows.
const DOWN_BOX = new Set(['stopped', 'hibernated', 'stopping', 'hibernating', 'starting', 'awaiting-agent']);

// Remembered across conversations in this tab so visits carry a previous id.
let lastVisitedProjectId: string | null = null;

/** The drawers on the composer: one alone, or several in one frame with a line between them (chrome.css), as in the SDK chat. */
function PaneDrawers({ drawers }: { drawers: React.ReactNode[] }) {
  const shown = drawers.filter(Boolean);
  if (shown.length === 0) return null;
  return shown.length === 1 ? <>{shown[0]}</> : <div className="agent-drawer-stack">{shown}</div>;
}

export function ChatView() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { mode: chromeMode, sidePanel, refresh } = useChatChrome();
  const phone = chromeMode === 'drawer';
  // A phone has no termag desktop (its link would only fail); a narrow desktop window does.
  const isPhoneDevice = useIsPhoneDevice();
  const { user } = useAuth();
  const { projects, statusMap, settleProjectClone } = useProjects();

  const ws = params.get('ws') || 'main';
  const project = projects.find(p => p.id === projectId);
  const desktopHref = project ? desktopSessionHref({ projectId: project.id, workstream: ws, shared: project.role === 'collaborator' }) : null;
  const owner = project?.ownerUsername ?? user?.unixUsername ?? '';
  const workstream = project?.workstreams.find(w => w.name === ws);
  // The session's one title: the sidebar row's, the header's and the browser tab's (chat/sessionTitle.ts).
  const title = project ? workstreamTitle(project, ws, workstream) : null;
  const branch = project ? branchChip(project, ws) : null;
  // Under user-projects-enabled, the checkout's project leads the header: project ▸ title (SessionHeader.tsx).
  const ownProject = useOwnProject(project?.id ?? '');
  useDocumentTitle(title);
  // The ledger's month to date for the session, under session-spend-enabled (SessionSpend.tsx): a pane chat has no
  // per-turn cost of its own, so this is its only figure.
  const ledgerSpend = useSessionSpendView(workstream);
  const agentSession = project ? sessionName(owner, project.name, 'agent', ws) : '';
  const status = project ? statusMap[statusKey(project.instanceId, agentSession)] : undefined;
  const provider = project ? providerFor(project, workstream?.id, status?.source) : null;
  const agentLabel = provider ? PROVIDERS[provider]?.displayName ?? provider : 'agent';
  const hasAgent = Boolean(project?.workflows.some(w => w.type === 'agent'));

  // A project still waiting for its box or its clone has no session yet.
  const setupCtx = useSetupContext(project);
  const setup = cloneTile(project?.setupStatus, setupCtx);
  const held = Boolean(project) && setup.holdTerminal;

  // The pane is coming up (its box waking, the agent not at its prompt yet): read it every few
  // seconds, so the composer's held message goes in moments after the agent is there. Set below.
  const [comingUp, setComingUp] = useState(false);
  const capture = useCapture({
    projectId: project?.id ?? null,
    role: 'agent',
    workstream: ws,
    status: status?.status,
    statusUpdatedAt: status?.updatedAt,
    enabled: Boolean(project && hasAgent && !held),
    comingUp,
  });
  const parsed = useMemo(
    () => (capture.content != null ? parsePane(capture.content, { provider, role: 'agent' }) : null),
    [capture.content, provider],
  );
  const blocks = useMemo(() => (parsed ? conversationBlocks(parsed.blocks) : null), [parsed]);
  // Why the session restarted, when a tool update restarted it: above the pane's
  // blocks, which are that session's; another pane's restart after them (chat/chatNotices.ts).
  const notices = useChatNotices(project && hasAgent ? project.id : null, ws, status?.status);
  const restart = useMemo(() => chatNoticePlacement(notices), [notices]);
  const offline = capture.error === 'offline';
  // A parked box offers its owner Start box here, behind box-wake-on-action-enabled.
  const startHere = useFlag(FLAGS.boxWakeOnAction, false);

  // The setup narration: the box from the box feed, the clone from the
  // project row, Claude from its status or its input box on screen.
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const box = project?.instanceId ? boxes.find(b => b.id === project.instanceId) ?? null : null;
  const eta = useMemo(() => bootEstimateMinutes(boxes), [boxes]);
  // is a Claude pane's: its composer is always open and holds what's typed until Claude is up, and "up" is
  // Claude's own input box on screen, whatever a status says. Every send is typed with Enter, so a pane that is
  // still the restart's shell never gets one (Cursor's reviews on #2172). Claude shows that box whenever it runs,
  // working included. Other agents keep their status-driven composer as it was.
  const claudePane = provider === 'claude';
  // Down: its capture answers offline, or the box list already says it is parked or on its way down or up, which
  // the last capture (still showing Claude's prompt) can't (Bugbot on #2172).
  const paneDown = offline || (box != null && DOWN_BOX.has(box.status));
  // Offline on a box that is starting (opening the chat starts a parked one, useStartParkedBoxOnOpen): said as waking.
  // Only while the box list says it is on its way up: one that parked while the chat stayed open isn't being started.
  const boxStarting = offline && box != null && STARTING_BOX.has(box.status);
  // And after the pane was down, only a capture newer than the last one read while it was down counts: the last one
  // from before the park stays on screen through failed reads and a hidden tab (Bugbot on #2172). The read that
  // brings the pane back is newer, so it counts at once.
  const [downCaptureAt, setDownCaptureAt] = useState<number | null>(null);
  useEffect(() => { setDownCaptureAt(null); }, [projectId, ws]);
  useEffect(() => { if (paneDown) setDownCaptureAt(capture.at ?? 0); }, [paneDown, capture.at]);
  // And only this pane's capture: for the render that switches session, the hook still holds the last one's (Cursor's
  // security review on #2172). The pane read now, this session's, since it was last down: what the chat may act on.
  const paneCurrent = !paneDown && project != null && capture.pane === paneKey(project.id, 'agent', ws)
    && (downCaptureAt == null || (capture.at ?? 0) > downCaptureAt);
  const promptOnScreen = paneCurrent && parsed?.draft != null;
  // What a Claude pane's status says is shown (the status line, the answer keys), and statuses outlive a disconnect:
  // once this chat saw the box offline, none counts until Claude's prompt has been on screen again, and none written
  // before its box's agent last connected counts either, which holds across a reload (statusSinceConnect).
  const [distrusted, setDistrusted] = useState(false);
  useEffect(() => { setDistrusted(false); }, [projectId, ws]);
  useEffect(() => { if (paneDown) setDistrusted(true); }, [paneDown]);
  useEffect(() => { if (promptOnScreen) setDistrusted(false); }, [promptOnScreen]);
  const agentStatus = !claudePane ? status : distrusted && !promptOnScreen ? undefined : statusSinceConnect(status, box?.lastConnectedAt);
  // Never up while its box is offline: the capture on screen is the last one from before it went down.
  const up = Boolean(project) && !held && (claudePane ? promptOnScreen : !offline && agentUp(status?.status, parsed?.draft));
  // The agent says, in a status of its own, that it is working or waiting (on a question that hides its prompt).
  // Idle isn't one: idle with no prompt on screen is the stuck case.
  const liveStatus = agentStatus?.status === 'working' || agentStatus?.status === 'waiting';
  const repo = repoSlug(project?.repoUrl);
  // Runs on: Auto: a session opened on a parked box narrates its wake.
  const wakes = useFlag(FLAGS.boxPlacement, false) && project?.setupStatus === 'pending';
  const steps = useMemo(() => (project ? setupSteps({
    box, setupStatus: project.setupStatus, setupError: project.setupError, repo, agentUp: up, etaMinutes: eta, wakes,
  }) : []), [project, box, repo, up, eta, wakes]);


  useEffect(() => {
    if (!project) return;
    visitsApi.record({ projectId: project.id, previousProjectId: lastVisitedProjectId, workstream: ws });
    lastVisitedProjectId = project.id;
  }, [project?.id, ws]); // eslint-disable-line react-hooks/exhaustive-deps

  const { scroller, onScroll, unseen, jumpToBottom } = useFollowBottom(blocks, `${projectId}|${ws}`);

  // Asks: the ones this pane's agent sent with `termag ask`, which the
  // orchestrator records by the pane's session, in the drawer on the composer; a row opens its ask tab in the
  // panel, which reads the views from here (chat/askStore.ts). As in the SDK chat: only with the panel's tabs.
  const chatId = `${projectId}|${ws}`;
  const subagentsOn = useFlag(FLAGS.chatSubagents, false);
  const showAgent = refresh && !phone ? sidePanel?.showAgent : undefined;
  const shownAgent = useShownSubagent(chatId);
  const openAsk = useCallback((v: AskView) => { showAgent?.({ chat: chatId, id: askTabId(v.thread), title: v.title }); }, [showAgent, chatId]);
  const asks = usePaneAsksUi({
    on: subagentsOn && showAgent != null && hasAgent, owner: project?.role !== 'collaborator', projectId: project?.id ?? '', workstream: ws,
    working: status?.status === 'working', open: openAsk, shownThread: sidePanel?.open ? askThreadOf(shownAgent) : null,
    agent: askAgentName(provider),
  });
  // None until the first answer (the ask tab says it is loading); then the views, none at all included.
  useEffect(() => { askStore.publish(chatId, asks.published); }, [chatId, asks.published]);
  useEffect(() => () => askStore.publish(chatId, null), [chatId]);
  // Subagents: the Agent-tool subagents of the pane's
  // Claude, read from beside its session by the box, in the drawer too; a row opens its agent tab, which reads
  // them from here (chat/subagentStore.ts). For the session's sharees
  // too, who can open its pane anyway.
  const paneSubagentsOn = subagentsOn && showAgent != null && hasAgent && Boolean(project);
  const subagents = usePaneSubagents(project?.id ?? '', ws, status?.status === 'working', paneSubagentsOn);
  // Its subagents and the sessions running alongside it, for their tabs.
  const published = useMemo(() => (subagents.views ? [...subagents.views, ...subagents.alongside] : null), [subagents.views, subagents.alongside]);
  useEffect(() => {
    if (!paneSubagentsOn) return undefined;
    // None until the box's first answer: the agent tab says it is loading, not that its subagent is gone.
    subagentStore.publish(chatId, published);
    return undefined;
  }, [paneSubagentsOn, chatId, published]);
  useEffect(() => () => subagentStore.publish(chatId, null), [chatId]);
  const keptAgents = usePaneKeptSubagents(paneSubagentsOn ? subagents.views : null);
  const agentsUi = useMemo<SubagentsUi | null>(() => (paneSubagentsOn && showAgent ? {
    byId: new Map((published ?? []).map(v => [v.id, v])),
    open: (v: SubagentView) => showAgent({ chat: chatId, id: v.id, title: v.description }),
    shownId: sidePanel?.open ? shownAgent : null,
  } : null), [paneSubagentsOn, showAgent, published, chatId, shownAgent, sidePanel?.open]);
  const alongside = paneSubagentsOn ? subagents.alongside : [];

  // Starts with a first message New chat handed over, if any (chat/useHandedDraft.ts).
  const [text, setText] = useComposerText(`${projectId}|${ws}`);
  // The draft as of the last render, for a send that finishes after more typing.
  const latestText = useRef(text);
  latestText.current = text;
  const composer = useAutoGrow<HTMLTextAreaElement>(text);
  const dictation = useDictation({ text, setText, max: MAX_KEYS, chatKey: `${projectId}|${ws}` });
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => { setSendError(null); }, [projectId, ws]);

  // A message the person typed (not an answer key) puts the session's tabs on top of their space.
  const noteSent = useSimpleDataIfAny()?.items.noteSent;
  // The message waiting for Claude: New chat's first message, or anything
  // typed here before Claude was up (chat/useQueuedMessage.ts).
  const sendQueued = useCallback(async (pid: string, workstreamName: string, keys: string) => {
    await sessionsApi.sendKeys(pid, 'agent', { workstream: workstreamName, keys, enter: true, literal: true });
    noteSent?.({ projectId: pid, workstream: workstreamName });
    const sentFor = projects.find(p => p.id === pid);
    if (sentFor) activityApi.heartbeat(sentFor.name, sentFor.instanceId ?? null).catch(() => {});
    setTimeout(capture.refresh, 500);
  }, [projects, capture.refresh, noteSent]);
  const { queued, echo, error: queueError, enqueue, retry: retryQueued } = useQueuedMessage({
    // The same "down" as `up` reads, so a held message never trails a live send: the box list's too for Claude.
    projectId: project?.id ?? null, workstream: ws, up, offline: claudePane ? paneDown : offline, send: sendQueued,
  });

  // The box is back (its agent answers the capture) but the agent isn't at its prompt: a question, a
  // trust prompt or a picker in the pane. After STUCK_AFTER_MS the chat says so, shows the pane's last
  // lines and offers the answer keys, rather than waiting on the pane in silence.
  // Only with no live status of the agent's own: one waiting on a question in its pane (its input box hidden) is
  // that, said by its status line and keys, not stuck. A message typed then waits for the prompt (up).
  const notAtPrompt = claudePane && hasAgent && !held && paneCurrent && !up && !liveStatus;
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    setStuck(false);
    if (!notAtPrompt) return undefined;
    const t = setTimeout(() => setStuck(true), STUCK_AFTER_MS);
    return () => clearTimeout(t);
  }, [notAtPrompt, projectId, ws]);
  // Offline on a box that is on its way back: read the pane often, to see it the moment it answers.
  const boxWaking = paneDown && box != null && WAKING_BOX.has(box.status);
  // Still every few seconds once it's stuck: the prompt may come any moment, and a held message waits for it.
  useEffect(() => { setComingUp(claudePane && (notAtPrompt || boxWaking)); }, [claudePane, notAtPrompt, boxWaking]);

  // A held message starts its parked box, whenever the box list shows it parked: one that parked while this chat
  // stayed open, or a send made while it was still stopping, or before the list caught up with the park (a box
  // listed ready while its agent is gone has the list read again). The open's starter, so a box is asked once.
  // Asked again for each message held, and every HELD_START_RETRY_MS while one waits on a box that's down: a start
  // that failed, or a list that still missed the park, is retried (Bugbot on #2172).
  const holding = queued != null;
  const [startTick, setStartTick] = useState(0);
  useEffect(() => {
    if (!holding || !paneDown) return undefined;
    const t = setInterval(() => setStartTick(n => n + 1), HELD_START_RETRY_MS);
    return () => clearInterval(t);
  }, [holding, paneDown]);
  useEffect(() => {
    if (!holding || !paneDown || !box) return;
    if (PARKED_BOX.has(box.status)) startParkedBoxForSend(box);
    else if (box.status === 'ready') void boxFeed.reload();
  }, [queued, paneDown, box?.id, box?.status, startTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = useCallback(async (body: { keys: string; enter: boolean; literal: boolean }, sent: string | null) => {
    if (!project || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await sessionsApi.sendKeys(project.id, 'agent', { workstream: ws, ...body });
      if (sent !== null) {
        setText(draftAfterSend(latestText.current, sent));
        noteSent?.({ projectId: project.id, workstream: ws });
      }
      activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
      setTimeout(capture.refresh, 500);
    } catch (err) {
      setSendError(sendErrorText(err));
    } finally {
      setSending(false);
    }
  }, [project, ws, sending, capture.refresh, noteSent]);

  const onSend = () => {
    dictation.detach();
    const keys = flattenForSend(text);
    if (!keys || !project) return;
    recordTypedChatCommand(keys, 'pane');
    // Not up, or its box is down: held in this browser and sent once the agent is up (useQueuedMessage).
    if (!up) {
      if (enqueue(keys)) setText('');
      else setSendError(`This browser would not hold the message until ${agentLabel} is up. Send it again once it is.`);
      return;
    }
    void send({ keys, enter: true, literal: true }, text);
  };
  const onQuick = (k: QuickKey) => { void send({ keys: k.keys, enter: k.enter, literal: k.literal }, null); };

  // Only the last block can be a live question; an answered one stays in scrollback.
  const lastBlock = blocks?.[blocks.length - 1];
  const dialogOptions = lastBlock?.kind === 'dialog' ? lastBlock.options ?? 0 : 0;
  // From the agent's status (agentStatus): one left from before the box went down never offers live keys.
  const answerKeys = stuck || showAnswerKeys(agentStatus?.status, dialogOptions)
    ? quickKeys(provider, agentStatus?.status, agentStatus?.waitingReason, dialogOptions)
    : [];

  // A message held while the agent waits on a question (a live status) doesn't turn the chat back to setting up.
  // Nor one Claude is about to take (up: its send is in flight).
  const showSteps = showSetup({ held, queued: queued != null && !up && !liveStatus, up: up || liveStatus, captured: parsed != null, turns: blocks?.length ?? 0 });
  // While the chat is still coming up, the status line says which step it is on.
  const activeStep = steps.find(s => s.state === 'active' || s.state === 'failed');
  const settingUpLabel = !up && !liveStatus && showSteps ? (activeStep?.text.toLowerCase() ?? `starting ${agentLabel}`) : null;
  const line = statusLine({
    status: agentStatus?.status,
    waitingReason: agentStatus?.waitingReason,
    message: agentStatus?.message,
    spinner: parsed?.spinner,
    setupLabel: held ? setup.label ?? 'waiting' : settingUpLabel,
    offline,
    waitingFor: claudePane && paneDown && !held ? { box: box?.name ?? 'the box', agent: agentLabel } : null,
    // Another agent's pane (Codex, Devin, …) on a box on its way up says it's waking, not just offline.
    waking: !claudePane && boxStarting ? box?.name ?? 'the box' : null,
    startingAgent: notAtPrompt ? { agent: agentLabel, stuck } : null,
    promptShown: claudePane && up,
  });

  // Opening the chat (and Claude coming up) puts the cursor in the composer.
  useEffect(() => { composer.current?.focus(); }, [projectId, ws, project?.id, up, composer]);

  const liveWorkstreams = project?.workstreams.filter(w => !w.archived) ?? [];
  const setWs = (name: string) => {
    const next = new URLSearchParams(params);
    if (name === 'main') next.delete('ws'); else next.set('ws', name);
    setParams(next, { replace: true });
  };

  const setupFailed = steps.some(s => s.state === 'failed');
  // A Claude pane's composer is always open: before Claude is up, or while its box is down or
  // waking, a message is held in this browser (useQueuedMessage, on every workstream) and sent once
  // Claude's prompt is on screen. Only a session with no agent, or whose setup failed, takes none.
  // Other agents' composers are as before: shut while the box is offline, and off main until they're up.
  const canSend = Boolean(project) && hasAgent && !setupFailed && (claudePane || (!offline && (up || ws === 'main')));
  // A click in the transcript puts the cursor in the composer (chat/transcriptFocus.ts).
  // Above the not-found return below, like every hook here.
  const transcriptFocus = useTranscriptFocus(composer, canSend);

  if (projects.length > 0 && !project) {
    return <div className="chat-home"><p>This session is not in your project list.</p><Link to="/">Back</Link></div>;
  }
  // While Claude is not up, the box's last words: a credential prompt or a
  // failed checkout in the pane would otherwise go unseen.
  const boxSays = showSteps && !held && !up && !stuck && parsed ? preLaunchTail(parsed.blocks) : [];
  // Stuck short of its prompt: the pane's last lines, whatever it holds (stuckPaneTail).
  const stuckTail = stuck ? stuckPaneTail(capture.content) : [];

  return (
    <div className="chat-view">
      <section className="chat-conv">
        <header className={phone ? 'chat-header chat-header-agent' : 'chat-header'}>
          <ChatHistoryButton />
          <ChatNavButtons />
          <div className="chat-title">
            {phone ? <AgentIcon status={status?.status ?? 'not_running'} /> : (
              <span className="chat-glyph" data-status={status?.status ?? 'not_running'} aria-hidden="true">
                {STATUS_GLYPH[status?.status ?? 'not_running']}
              </span>
            )}
            {ownProject && <ProjectCrumb project={ownProject} />}
            <span className="chat-title-name">{title ?? '…'}</span>
            {liveWorkstreams.length > 1 && (
              <select className="chat-ws-select" value={ws} onChange={e => setWs(e.target.value)} aria-label="Session">
                {liveWorkstreams.map(w => <option key={w.id} value={w.name}>{project ? workstreamTitle(project, w.name, w) : w.name}</option>)}
              </select>
            )}
            {/* The project and a non-default branch beside the title, as SessionHeader's chips say them; the project, when it leads, says the rest. */}
            {!ownProject && <ChatSpaceChip place={{ instanceId: project?.instanceId ?? null, spaceId: workstream?.spaceId, spaceFixed: workstream?.spaceFixedAt != null }} />}
            {!ownProject && project && title !== project.name && <span className="chat-title-repo" title="Project">{project.name}</span>}
            {!ownProject && repo && <span className="chat-title-repo" title={project?.repoUrl ?? undefined}>{repo}</span>}
            {branch && <span className="chat-title-repo" title="Branch">{branch}</span>}
            {project && <ChatBoxTag project={project} box={box} />}
          </div>
          <div className="chat-header-actions">
            {phone ? (
              <ChatMoreButton label={`${project?.name ?? 'Session'}: actions`} actions={[
                ...(ledgerSpend ? [spendMenuAction(ledgerSpend)] : []),
                { label: 'Open in Lab', onSelect: () => { recordLabOpened('session-menu'); navigate(fullUiHref(project?.id, ws)); } },
                ...(desktopHref && !isPhoneDevice ? [{ label: 'Open in termag desktop', onSelect: () => openDesktopLink(desktopHref) }] : []),
                ...(sidePanel ? [{ label: sidePanel.open ? 'Hide tools' : 'Show tools', onSelect: sidePanel.toggle }] : []),
              ]} />
            ) : <>
              <SessionSpend workstream={workstream} />
              <Link className="btn-ghost chat-full-ui" to={fullUiHref(project?.id, ws)} onClick={() => recordLabOpened('header')}>
                <span className="chat-full-ui-long">Open in Lab</span>
                <span className="chat-full-ui-short">Lab</span>
              </Link>
              {desktopHref && (
                <a className="btn-ghost" href={desktopHref} onClick={() => expectDesktopOpen(desktopHref)} title="A new thread in this project in termag desktop, with its chats to import">Desktop</a>
              )}
              <PaneInboxBell />
              <SidePanelButton />
            </>}
          </div>
        </header>

        <div className="chat-transcript" ref={scroller} onScroll={onScroll} {...transcriptFocus} tabIndex={-1}>
          <div className="chat-transcript-inner">
            {showSteps && project && (
              <div className="chat-setup">
                <SetupSteps steps={steps} />
                {boxSays.length > 0 && (
                  <div className="chat-box-says">
                    <div className="chat-box-says-label">Latest from the box</div>
                    <pre className={REPLAY_BLOCK_CLASS}>{boxSays.join('\n')}</pre>
                    <div className="chat-box-says-hint">Stuck on a question? <Link to={fullUiHref(project.id, ws)} onClick={() => recordLabOpened('stuck-hint')}>Answer it in Lab</Link>.</div>
                  </div>
                )}
                {project.role !== 'collaborator' && (setup.retry || setup.startEmpty) && (
                  <div className="chat-setup-actions">
                    {setup.retry && (
                      <button type="button" className="btn-tiny" disabled={retrying}
                        onClick={() => { setRetrying(true); void settleProjectClone(project.id, 'retry').finally(() => setRetrying(false)); }}>Retry</button>
                    )}
                    {setup.startEmpty && (
                      <button type="button" className="btn-tiny" disabled={retrying}
                        onClick={() => { setRetrying(true); void settleProjectClone(project.id, 'start-empty').finally(() => setRetrying(false)); }}>Start without the repository</button>
                    )}
                  </div>
                )}
              </div>
            )}
            {!held && project && !hasAgent && <div className="chat-empty">This project has no agent. Open it in Lab to add one.</div>}
            {!held && hasAgent && parsed == null && !capture.error && !echo && queued == null && <div className="chat-empty">Loading…</div>}
            {capture.error === 'denied' && <div className="chat-notice">This session is not reachable.</div>}
            {capture.error === 'failed' && <div className="chat-notice">Capture failed · retrying</div>}
            {/* The screen keeps no scrollback; a pane Claude's transcript does (chat/paneEarlier.ts). Any pane Claude's chat,
                it's the chat's own conversation (routes/chatPaneSubagents.ts). */}
            {blocks && project && provider === 'claude' && (
              <PaneEarlier projectId={project.id} workstream={ws}
                screenPrompts={blocks.filter(b => b.kind === 'you').map(b => b.text)} scroller={scroller} />
            )}
            {blocks && restart.session && <RestartNotice notice={restart.session} />}
            {blocks?.map((b, i) => (
              <BlockView key={i} block={b} agentLabel={agentLabel}
                dialogHint={b.options ? 'question · answer with the keys below' : `${agentLabel} is asking · use the keys below`} />
            ))}
            {blocks && blocks.length === 0 && !capture.error && !queued && !stuck && <div className="chat-empty">Nothing yet. Say hello.</div>}
            {blocks && restart.side && <RestartNotice notice={restart.side} side />}
            {parsed?.draft ? <DraftView draft={parsed.draft} /> : null}
            {echo && !queued && !blocks?.some(b => b.kind === 'you') && (
              <div className="m-block m-block-you">
                <div className="m-block-who">you</div>
                <div className="m-block-text">{echo}</div>
              </div>
            )}
            {stuckTail.length > 0 && project && (
              <div className="chat-box-says chat-stuck" data-stuck="">
                <div className="chat-box-says-label">{agentLabel} isn't at its prompt yet. Its pane shows:</div>
                <pre className={REPLAY_BLOCK_CLASS}>{stuckTail.join('\n')}</pre>
                <div className="chat-box-says-hint">
                  Answer with the keys below{queued ? `; your message sends once ${agentLabel} is up` : ''}, or <Link to={fullUiHref(project.id, ws)} onClick={() => recordLabOpened('stuck-hint')}>open it in Lab</Link>.
                </div>
              </div>
            )}
            {queued && (
              <div className="m-block m-block-you" data-queued="">
                <div className="m-block-who">{queueError ? `you · not sent: ${queueError}` : `you · sent as soon as ${agentLabel} is up`}</div>
                <div className="m-block-text">{queued}</div>
                {queueError && <button type="button" className="btn-tiny chat-queued-retry" onClick={retryQueued}>Retry</button>}
              </div>
            )}
          </div>
        </div>
        <div className="chat-bottom">
          {unseen && <button type="button" className="chat-jump" onClick={jumpToBottom}>↓ new output</button>}
          {project && claudeSignInApplies(provider) && (
            <ClaudeLoginCard projectId={project.id} instanceId={project.instanceId} owner={project.role !== 'collaborator'} enabled box={box?.status}
              hostShowsBox={line.tone === 'offline' || line.tone === 'setup'} />
          )}
          {/* The owner's parked box, which this pane can't reach: Start box here, then its wake (Bugbot on #2379). */}
          {startHere && project && box && paneChatShowsStartBox(box.status, { claudePane, down: paneDown }) && (
            <StartBoxNotice instanceId={project.instanceId} className="chat-start-box" />
          )}
          {/* The status line, and at its end a multi-repo session's repo pill: one row, as SdkComposer's. */}
          <div className="chat-status-row">
            <div className="chat-status" data-tone={line.tone} role="status" aria-live="polite" title={line.text}>{line.text}</div>
            {project && <SessionRepoPill project={project} />}
          </div>
          {answerKeys.length > 0 && (
            <div className="chat-keys" role="toolbar" aria-label="Answer keys">
              {answerKeys.map(k => (
                <button key={k.label} type="button" className="btn-tiny" onClick={() => onQuick(k)} disabled={sending || !canSend || (claudePane ? !paneCurrent : offline)} title={k.title}>{k.label}</button>
              ))}
            </div>
          )}
          <PaneDrawers drawers={[
            agentsUi && keptAgents.length > 0 ? <AgentsDrawer key="agents" list={keptAgents} ui={agentsUi} /> : null,
            agentsUi && alongside.length > 0 ? <AgentsDrawer key="alongside" list={alongside} ui={agentsUi} alongside /> : null,
            asks.ui && asks.kept.length > 0 ? <AsksDrawer key="asks" list={asks.kept} ui={asks.ui} /> : null,
          ]} />
          <form className="chat-composer" onSubmit={e => { e.preventDefault(); onSend(); }}>
            <textarea
              ref={composer}
              className="chat-input"
              value={text}
              onChange={e => { dictation.onEdit(); setText(e.target.value.slice(0, MAX_KEYS)); }}
              onKeyDown={e => {
                if (dictation.onKeyDown(e)) return;
                // Enter sends; newlines cannot be sent into a pane (chat/compose.ts).
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); onSend(); }
              }}
              placeholder={!canSend ? (setupFailed ? 'Setup failed' : project && !hasAgent ? 'This session has no agent' : offline ? (boxStarting ? `Waking ${box?.name ?? 'the box'}…` : 'Box offline') : !project ? 'Loading…' : `Waiting for ${agentLabel}`) : !up ? `Message ${agentLabel}… (sent when it is up)` : agentStatus?.status === 'working' ? `Message ${agentLabel}… (queues while it works)` : `Message ${agentLabel}…`}
              rows={1}
              disabled={!canSend}
            />
            <div className="chat-composer-bar">
              <div className="chat-compose-actions">
                <DictationButton dictation={dictation} disabled={!canSend} />
                {text.trim() && (
                  <button type="submit" className="chat-send-btn" aria-label="Send" title="Send (Enter)" disabled={sending || !canSend}>
                    <SendIcon />
                  </button>
                )}
              </div>
            </div>
          </form>
          {/* A line kept under the composer for its notes, so one appearing doesn't push it up. */}
          <div className="chat-composer-notes">
            <DictationNote dictation={dictation} />
            {(sendError || text.length > MAX_KEYS - 500) && (
              <div className="chat-composer-note" data-error={sendError ? '' : undefined}>{sendError ?? `${text.length} / ${MAX_KEYS}`}</div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
