// One session as a chat: the agent pane captured and
// parsed into turns, a key bar for the things a CLI wants pressed, and a
// native composer that types into the pane through send-keys.
import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { lazyChunk } from '../../utils/staleChunk';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useProjects } from '../../contexts/ProjectContext';
import { activityApi, chatApi, projectsApi, reviewApi, sessionsApi, visitsApi, workstreamsApi } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';
import { PROVIDERS } from '../../providers/registry';
import { sessionName } from '../../utils/sessionName';
import { workstreamTitle } from '../../chat/sessionTitle';
import { workstreamNameFromBranch } from '../../utils/workstreamChoices';
import { statusKey } from '../../utils/statusKey';
import { contextLevel } from '../../utils/thresholds';
import { Block, parsePane } from '../../chat/paneChat';
import { BlockView, DraftView, firstTurnIndex } from '../../chat/Blocks';
import { draftAfterSend, flattenForSend, MAX_KEYS, sendErrorText } from '../../chat/compose';
import { useFollowBottom } from '../../chat/useFollowBottom';
import { quickKeys, QuickKey } from '../../chat/quickKeys';
import { paneKey, useCapture } from '../../chat/useCapture';
import { providerFor, STATUS_GLYPH, statusLabel } from '../../mobile/inbox';
import { asDetail } from '../../chat/statusWords';
import { useClaudeRecheck } from '../../mobile/useClaudeRecheck';
import { initialPaneHistory, loadEarlierDone, loadEarlierFail, loadEarlierStart, PaneHistoryState } from '../../mobile/paneHistory';
import { useReview } from '../../mobile/useReview';
import { PaneRole, reviewKeyLabel, reviewPollStatus, reviewStopCopy, reviewTabLabel, roleFromParam } from '../../mobile/review';
import { reviewStateLabel, reviewStateText } from '../../utils/review';
import { recordProductEventOnce } from '../../observability';
import { ringStateFor } from '../../utils/reviewRing';
import { optOutOfMobile } from '../../mobile/redirect';
import { openInChatHref, opensInChat, showsAsChat } from '../../mobile/chatLinks';
import { fullUiHref, isSdkChat } from '../../chat/simpleChat';
import { recordLabOpened } from '../../chat/labOpened';
import { ActionSheet, ConfirmSheet, Sheet, apiError } from './Sheet';
import { HeaderPrPills } from './HeaderPrPills';
import { heldNext, ReviewSheet } from './ReviewSheet';
import { HandoffSheet } from './HandoffSheet';
import { COMING_BACK, OfflineNotice, OfflineStartBox } from './OfflineNotice';
import { canStartBox } from '../../utils/boxPower';
import { FLAGS, useFlag } from '../../flags';
import { projectKindTraits } from '../../utils/projectKind';
import { canHandOff, handoffStateLabel, handoffWaitsOn, showHandoffStrip } from '../../utils/handoff';
import { photoToPng } from '../../mobile/photo';
import { shareText } from '../../mobile/shareOut';
import { useWakeLock, wakeLockSupported } from '../../mobile/useWakeLock';
import { reloadApp } from '../../mobile/useMobileRefresh';
import { useStartParkedBoxOnOpen } from '../../hooks/useStartParkedBoxOnOpen';
import { recordTypedChatCommand } from '../../usageEvents';

// Remembered across conversations in this tab so visits carry a previous id,
// like the desktop's project switcher does.
let lastVisitedProjectId: string | null = null;

// A pane Claude's Load earlier from its transcript (mobile-pane-transcript-enabled): fetched only when it shows.
const PaneTranscript = lazyChunk(() => import('./PaneTranscript'));



export function Conversation() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { projects, statusMap, reloadProjects } = useProjects();

  const ws = params.get('ws') || 'main';
  const role: PaneRole = roleFromParam(params.get('role'));
  const project = projects.find(p => p.id === projectId);
  useStartParkedBoxOnOpen(project, ws);
  const owner = project?.ownerUsername ?? user?.unixUsername ?? '';
  const workstream = project?.workstreams.find(w => w.name === ws);
  const agentSession = project ? sessionName(owner, project.name, 'agent', ws) : '';
  const reviewPaneSession = project ? sessionName(owner, project.name, 'review', ws) : '';
  const status = project ? statusMap[statusKey(project.instanceId, agentSession)] : undefined;
  // The provider actually running in the pane (from its status source), else the configured one.
  const provider = project ? providerFor(project, workstream?.id, status?.source) : null;
  const hasAgent = Boolean(project?.workflows.some(w => w.type === 'agent'));
  // The Devin review pane (the desktop's Review button + dock), derived from
  // the status channel. Its tab exists while a pane is
  // alive per the backend's review sweep.
  const review = useReview({
    projectId: project?.id ?? null,
    instanceId: project?.instanceId,
    workstream: ws,
    agentSession: agentSession || undefined,
    reviewSession: reviewPaneSession || undefined,
    enabled: Boolean(project && hasAgent),
  });
  const reviewAlive = Boolean(review.status?.alive);
  // A review the start route holds while it wakes the box (box-wake-on-action-enabled): said in a banner, and
  // followed through GET …/review/held until it runs (the review tab opens) or fails, which shows as the action error.
  // The start it follows: the conversation it was held for, whatever this page shows next.
  const [reviewWaking, setReviewWaking] = useState<{ box: string; projectId: string; ws: string; started: { pr: number; url: string | null; session: string } } | null>(null);
  // It ran while something was typed here: the review tab isn't opened over the draft (a pane switch drops it); a
  // banner offers it instead.
  const [reviewReady, setReviewReady] = useState(false);
  const draftRef = useRef('');
  // The conversation on screen now, for a /held read answering after the page moved (before the banner's state does).
  const shownRef = useRef({ projectId: project?.id, ws });
  shownRef.current = { projectId: project?.id, ws };
  // Shown while that review runs (hidden until its status says so); looking at it, any way, or its ending (alive,
  // then not) puts the offer away.
  const wasAlive = useRef(reviewAlive);
  useEffect(() => {
    if (role === 'review' || (wasAlive.current && !reviewAlive)) setReviewReady(false);
    wasAlive.current = reviewAlive;
  }, [role, reviewAlive]);
  // Another conversation opened here: the banner was that start's, not this one's.
  useEffect(() => {
    setReviewWaking(w => (w && (w.projectId !== project?.id || w.ws !== ws) ? null : w));
    setReviewReady(false);
  }, [project?.id, ws]);
  useEffect(() => {
    if (!reviewWaking) return;
    let live = true;
    const timer = setInterval(() => {
      reviewApi.held(reviewWaking.projectId, reviewWaking.ws).then(h => {
        // A read that answers after the banner went (another conversation, or an earlier read ended it), or once another
        // conversation is on screen, says nothing.
        if (!live || shownRef.current.projectId !== reviewWaking.projectId || shownRef.current.ws !== reviewWaking.ws) return;
        const next = heldNext(h);
        if (next.waking) return;
        setReviewWaking(null);
        if (next.error) setActionError(next.error);
        // It ran: shown as a normal start is (its started guess bridges the moment before its status lists it),
        // unless a draft is in the composer, when it's offered instead.
        else if (draftRef.current.trim()) { review.refresh(); setReviewReady(true); }
        else { review.markStarted(reviewWaking.started); setRole('review'); }
      }, () => { /* read again on the next tick */ });
    }, 4_000);
    return () => { live = false; clearInterval(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- review.refresh: called on the change, not on its identity
  }, [reviewWaking]);
  const reviewDock = reviewStateLabel({ alive: reviewAlive, state: review.status?.state ?? null });
  const reviewKey = reviewKeyLabel(reviewDock);
  const stopCopy = reviewStopCopy(reviewDock);
  // A chat-runner session has no agent pane: its
  // conversation is in the simple UI, so the agent tab neither captures nor
  // types. Its ctrl shell and review pane still work. chatRunner follows
  // chatProvider's fallback, so an automation's main (no agent of its own; its
  // runs are chat runners) has no pane either. Only sdkChat, a session the
  // simple UI lists, offers the Open in Chat banner.
  const chatRunner = project != null && isSdkChat(project, ws);
  const sdkChat = project != null && showsAsChat(project, ws);
  // The ctrl shell exists for every project; the agent pane needs an agent
  // workflow that is not a chat runner; the review pane needs a running review.
  const paneAvailable = role === 'ctrl' || (role === 'review' ? reviewAlive : hasAgent && !chatRunner);

  const capture = useCapture({
    projectId: project?.id ?? null,
    role,
    workstream: ws,
    status: role === 'review' ? reviewPollStatus(review.status) : status?.status,
    statusUpdatedAt: role === 'review' ? review.status?.state ?? undefined : status?.updatedAt,
    enabled: Boolean(project && paneAvailable),
    // 2x the hook's 400 default: more scrollback per capture, still under the
    // capture route's 1000-line cap so no backend change rides along.
    lines: 800,
  });
  // Reading a finished review on the phone is what focusing the Devin pane is
  // on the desktop (ReviewDock): post seen, so the row leaves the home list's
  // needs-you band. Only once the pane has rendered (an offline agent must
  // not clear the ring unread), and keyed on doneAt so a follow-up done
  // rings again.
  const reviewRing = ringStateFor(status?.review);
  const reviewDoneAt = status?.review?.doneAt ?? null;
  // capture.pane, not just content: on the render that switches tab,
  // project or workstream, content still holds the previous pane's text.
  const reviewShown = role === 'review' && project != null && capture.content != null
    && capture.pane === paneKey(project.id, 'review', ws);
  useEffect(() => {
    if (!reviewShown || reviewRing !== 'done' || !project) return;
    reviewApi.seen(project.id, ws).catch(() => {});
  }, [reviewShown, reviewRing, reviewDoneAt, project?.id, ws]);

  // The review pane always runs Devin, whatever the project's agent is.
  const paneProvider = role === 'review' ? 'devin' : provider;
  const parsed = useMemo(
    () => (capture.content != null ? parsePane(capture.content, { provider: paneProvider, role }) : null),
    [capture.content, paneProvider, role],
  );
  const agentLabel = paneProvider ? PROVIDERS[paneProvider]?.displayName ?? paneProvider : 'agent';
  const firstTurn = parsed ? firstTurnIndex(parsed.blocks) : -1;

  // Record the visit (the Recents list is shared with the desktop).
  useEffect(() => {
    if (!project) return;
    visitsApi.record({ projectId: project.id, previousProjectId: lastVisitedProjectId, workstream: ws });
    lastVisitedProjectId = project.id;
  }, [project?.id, ws]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow the bottom unless the reader has scrolled up.
  const openPane = `${projectId}|${ws}|${role}`;
  const currentPane = useRef(openPane);
  currentPane.current = openPane;
  const { scroller, onScroll, unseen, jumpToBottom } = useFollowBottom(parsed, openPane);

  // "Load earlier": plain chunks of the pane output
  // log, above the transcript. An agent pane's TUI runs on tmux's alternate
  // screen, which keeps no scrollback, so this — not a deeper capture — is
  // how the pane's past is reached. Reset with the pane, like the draft.
  // A pane Claude's own transcript reads instead (mobile-pane-transcript-enabled, PaneTranscript.tsx): the log can't
  // say what Claude Code drew, since it repaints only the cells that changed (chat/paneEarlier.ts). Codex, Pi and the
  // other panes have no transcript the box reads, and the ctrl shell and review pane aren't Claude: they keep the log.
  const transcriptOn = useFlag(FLAGS.mobilePaneTranscript, false);
  // The box found no live Claude in the pane (it exited to its shell; the provider still says Claude, as configured):
  // the log is all there is, so Load earlier goes back to it. Each of its taps asks the box again first, so a Claude
  // started again in the pane is read from its transcript (Devin, #2372); `readNow` reads it without another tap.
  const [noTranscript, setNoTranscript] = useState(false);
  const [readNow, setReadNow] = useState(false);
  useEffect(() => { setNoTranscript(false); setReadNow(false); }, [projectId, ws, role]);
  const paneTranscript = transcriptOn && !noTranscript && role === 'agent' && provider === 'claude' && paneAvailable && project != null;
  const screenPrompts = useMemo(() => parsed?.blocks.filter(b => b.kind === 'you').map(b => b.text) ?? [], [parsed]);
  const [history, setHistory] = useState<PaneHistoryState>(initialPaneHistory);
  useEffect(() => { setHistory(initialPaneHistory); }, [projectId, ws, role]);
  const historyBefore = useRef<number | null>(null);
  historyBefore.current = history.before;
  const onLoadEarlier = useCallback(async () => {
    if (!project) return;
    const target = currentPane.current;
    setHistory(loadEarlierStart);
    try {
      const r = await sessionsApi.history(project.id, role, { workstream: ws, before: historyBefore.current ?? undefined });
      if (currentPane.current !== target) return;
      setHistory(h => loadEarlierDone(h, r));
    } catch (err) {
      if (currentPane.current !== target) return;
      setHistory(h => loadEarlierFail(h, (err as { response?: { status?: number } }).response?.status));
    }
  }, [project?.id, role, ws]);
  const onNoSession = useCallback(() => { setNoTranscript(true); setReadNow(false); void onLoadEarlier(); }, [onLoadEarlier]);
  const transcriptFallback = noTranscript && transcriptOn && role === 'agent' && provider === 'claude';
  const claudeIsBack = useCallback(async () => {
    if (!project) return false;
    const listed = await chatApi.paneSubagents(project.id, ws);
    return Boolean(listed.available && listed.session);
  }, [project?.id, ws]); // eslint-disable-line react-hooks/exhaustive-deps
  const recheck = useClaudeRecheck(openPane, claudeIsBack);
  const onLogLoadEarlier = useCallback(async () => {
    if (history.loading) return;
    if (transcriptFallback && project) {
      const found = await recheck.run();
      if (found === null) return;
      // Claude is back: its transcript, read at once; the log's chunks go with the fallback.
      if (found === 'found') { setHistory(initialPaneHistory); setReadNow(true); setNoTranscript(false); return; }
    }
    if (!history.exhausted) void onLoadEarlier();
  }, [transcriptFallback, project?.id, history.exhausted, history.loading, onLoadEarlier, recheck.run]); // eslint-disable-line react-hooks/exhaustive-deps
  // Keep the reader's place when a chunk lands above them.
  const chunkCount = history.chunks.length;
  const prevHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prevHeight.current != null && chunkCount > 0) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
    }
    prevHeight.current = el.scrollHeight;
  }, [chunkCount]); // eslint-disable-line react-hooks/exhaustive-deps

  // Composer + key bar.
  const [text, setText] = useState('');
  draftRef.current = text;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // "Image pasted into the pane" after a photo attach (below).
  const [attachNote, setAttachNote] = useState<string | null>(null);
  // A draft belongs to the pane it was typed for; never carry it to another.
  useEffect(() => { setText(''); setSendError(null); setAttachNote(null); }, [projectId, ws, role]);
  // A share from another app (Share.tsx) arrives as ?draft= or ?review=. Take
  // it once and drop it from the URL, so Back or a reload does not re-apply it.
  // The draft is only placed in the composer; sending stays the user's tap.
  const [sharedReview, setSharedReview] = useState<string | null>(null);
  useEffect(() => {
    const draft = params.get('draft');
    const reviewUrl = params.get('review');
    if (draft == null && reviewUrl == null) return;
    if (draft) setText(draft.slice(0, MAX_KEYS));
    if (reviewUrl) { setSharedReview(reviewUrl); setReviewOpen(true); }
    const next = new URLSearchParams(params);
    next.delete('draft'); next.delete('review');
    setParams(next, { replace: true });
  }, [params]); // eslint-disable-line react-hooks/exhaustive-deps

  // Photo attach: camera roll → PNG → the pane's clipboard mailbox.
  const photoInput = useRef<HTMLInputElement>(null);
  // The pane a photo is on its way to. It still lands there if the user moves
  // on; its note or error is shown only while that pane is still the one open.
  // One at a time on every pane: the agent's clipboard mailbox is one file per
  // box user, so two pastes in flight could swap images (agent/clipboard-mailbox.js).
  const [attachingTo, setAttachingTo] = useState<string | null>(null);
  const attaching = attachingTo !== null;
  const shareTool = useCallback((b: Block) => { void shareText(b.result ?? '', b.text || undefined); }, []);
  const onPhoto = async (file: File | undefined) => {
    if (!file || !project || attaching) return;
    const target = openPane;
    const stillHere = () => currentPane.current === target;
    setAttachingTo(target); setSendError(null); setAttachNote(null);
    try {
      const png = await photoToPng(file);
      await sessionsApi.pasteImage(project.id, role, ws, png);
      activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
      if (stillHere()) {
        setAttachNote('Image pasted into the pane');
        setTimeout(capture.refresh, 500);
      }
    } catch (err) {
      const e = err as { response?: { status?: number; data?: { error?: string } }; message?: string };
      if (stillHere()) setSendError(e.response?.data?.error ?? (e.response ? 'Could not paste the image' : e.message ?? 'Could not read the image'));
    } finally {
      setAttachingTo(t => (t === target ? null : t));
      if (photoInput.current) photoInput.current.value = '';
    }
  };
  const offline = capture.error === 'offline';
  // Offline on a box on its way up: said as waking, by name.
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const paneBox = project?.instanceId ? boxes.find(b => b.id === project.instanceId) ?? null : null;
  const waking = offline && paneBox != null && COMING_BACK.has(paneBox.status) ? paneBox.name : null;
  // box-wake-on-action-enabled: an offline pane on the caller's own parked box offers Start box (OfflineStartBox).
  const startHere = useFlag(FLAGS.boxWakeOnAction, false);
  // Whether OfflineStartBox draws its Start box (it does only for a box the caller can start).
  const startOffered = offline && startHere && paneBox != null && canStartBox(paneBox);
  const send = useCallback(async (body: { keys: string; enter: boolean; literal: boolean }, sent: string | null) => {
    if (!project || sending || !paneAvailable) return;
    setSending(true);
    setSendError(null);
    setAttachNote(null);
    try {
      await sessionsApi.sendKeys(project.id, role, { workstream: ws, ...body });
      if (sent !== null) setText(t => draftAfterSend(t, sent));
      activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
      setTimeout(capture.refresh, 500);
    } catch (err) {
      setSendError(sendErrorText(err));
    } finally {
      setSending(false);
    }
  }, [project, role, ws, sending, paneAvailable, capture.refresh]);

  const onSend = (withEnter: boolean) => {
    const keys = flattenForSend(text);
    if (!keys) return;
    // The first prompt this tab sends to an agent pane: that it was sent and from where, never the text. The agent
    // pane only, as the desktop terminal records it; a line typed into the
    // ctrl shell or the review pane is not a prompt.
    if (withEnter && role === 'agent') recordProductEventOnce('first.prompt', { 'termag.pane': 'mobile' });
    if (withEnter && role === 'agent') recordTypedChatCommand(keys, 'mobile');
    void send({ keys, enter: withEnter, literal: true }, text);
  };
  const onQuick = (k: QuickKey) => { void send({ keys: k.keys, enter: k.enter, literal: k.literal }, null); };
  // Only the last block can be a live question: an answered one stays in
  // scrollback as a dialog block too, and must not keep its digit chips.
  const lastBlock = parsed?.blocks[parsed.blocks.length - 1];
  const dialogOptions = lastBlock?.kind === 'dialog' ? lastBlock.options ?? 0 : 0;
  const keys = role === 'agent' ? quickKeys(provider, status?.status, status?.waitingReason, dialogOptions)
    // The review pane is Devin: while it waits on its approval list, offer the digits.
    : role === 'review' ? quickKeys('devin', reviewPollStatus(review.status), null)
    : quickKeys(null, undefined, null);

  const setRole = (r: PaneRole) => {
    const next = new URLSearchParams(params);
    if (r === 'agent') next.delete('role'); else next.set('role', r);
    setParams(next, { replace: true });
  };
  const setWs = (name: string) => {
    const next = new URLSearchParams(params);
    if (name === 'main') next.delete('ws'); else next.set('ws', name);
    setParams(next, { replace: true });
  };

  // Header menu: branch off, pin, archive, open in Lab.
  const [menuOpen, setMenuOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [branchName, setBranchName] = useState('');
  // The git branch may hold `/`, the name cannot. Each field follows the other until it is typed in.
  const [newBranch, setNewBranch] = useState('');
  const [branchNameEdited, setBranchNameEdited] = useState(false);
  const [newBranchEdited, setNewBranchEdited] = useState(false);
  const [baseRef, setBaseRef] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [stopReviewOpen, setStopReviewOpen] = useState(false);
  // Hand off: owner only, behind agent-handoff-enabled,
  // for an agent that can write its own handoff.
  const handoffOn = useFlag(FLAGS.agentHandoff, false);
  // A hand-off held while its box wakes (box-wake-on-action-enabled) says so in the strip, by the box's name.
  const wakeOn = useFlag(FLAGS.boxWakeOnAction, false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const handoff = status?.handoff ?? null;
  useEffect(() => {
    if (!handoff) return;
    const t = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(t);
  }, [handoff]);
  const [actionError, setActionError] = useState('');
  const [keepAwake, setKeepAwake] = useState(false);
  const awake = useWakeLock(keepAwake);
  const lastReply = parsed ? [...parsed.blocks].reverse().find(b => b.kind === 'agent' && b.text.trim()) : undefined;
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  // A closed or created form starts empty next time, so no old branch rides along.
  const resetBranchForm = useCallback(() => {
    setBranchName(''); setNewBranch(''); setBranchNameEdited(false); setNewBranchEdited(false); setBaseRef('');
  }, []);
  const closeBranch = useCallback(() => { setBranchOpen(false); setActionError(''); resetBranchForm(); }, [resetBranchForm]);
  useEffect(() => { setBranchOpen(false); resetBranchForm(); }, [projectId, resetBranchForm]);
  const closeArchive = useCallback(() => setArchiveOpen(false), []);
  const openFull = () => {
    recordLabOpened('phone');
    optOutOfMobile();
    navigate(fullUiHref(projectId, ws));
  };
  const togglePin = async () => {
    if (!project) return;
    try { await projectsApi.togglePin(project.id); await reloadProjects(); }
    catch (err) { setActionError(apiError(err, 'Could not change the pin')); }
  };
  const archive = async () => {
    if (!project) return;
    try { await projectsApi.archive(project.id); await reloadProjects(); navigate('/m', { replace: true }); }
    catch (err) { setActionError(apiError(err, 'Could not archive the project')); }
  };
  // The key bar's Review button always asks for the PR, like the desktop's:
  // the sheet names the running review (if any) and starting replaces it.
  const onReviewButton = () => setReviewOpen(true);
  const onReviewStarted = (r: { pr: number; url: string | null; session: string; waking?: string | null }) => {
    // Held while the box wakes: no review runs yet, so the phone doesn't claim one (its started guess lasts seconds,
    // and the box can take minutes). It stays where it is, with the banner, and opens the review once it runs.
    if (r.waking && project) { setReviewWaking({ box: r.waking, projectId: project.id, ws, started: { pr: r.pr, url: r.url, session: r.session } }); return; }
    setReviewWaking(null);
    review.markStarted(r); setRole('review');
  };
  const stopReview = async () => {
    if (!project) return;
    try {
      await reviewApi.stop(project.id, ws);
      review.markStopped();
      setReviewReady(false);
      if (role === 'review') setRole('agent');
    } catch (err) {
      setActionError(apiError(err, 'Could not stop the review'));
      review.refresh();
    }
  };
  const branchOff = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = branchName.trim();
    if (!project || !name || branchBusy) return;
    setBranchBusy(true); setActionError('');
    try {
      const created = await workstreamsApi.create(project.id, {
        name, ...(newBranch.trim() ? { branch: newBranch.trim() } : {}), ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
      });
      await reloadProjects();
      setBranchOpen(false); resetBranchForm();
      setWs(created.name);
    } catch (err) {
      setActionError(apiError(err, 'Could not branch off'));
    } finally {
      setBranchBusy(false);
    }
  };

  if (projects.length > 0 && !project) {
    return (
      <div className="m-screen">
        <header className="m-header"><Link className="m-link" to="/m">‹ Inbox</Link></header>
        <div className="m-empty">Project not found.</div>
      </div>
    );
  }

  const ctx = status?.contextTokens;
  const ctxLevel = contextLevel(ctx);
  const liveWorkstreams = project?.workstreams.filter(w => !w.archived) ?? [];
  // The session's one title (chat/sessionTitle.ts), as the chat and the home list name it.
  const title = project ? workstreamTitle(project, ws, project.workstreams.find(w => w.name === ws)) : null;

  return (
    <div className="m-screen">
      <header className="m-header m-header-conv">
        <Link className="m-link m-back" to="/m" aria-label="Back to inbox">‹</Link>
        <div className="m-conv-title">
          <span className="m-conv-name">
            {title ?? '…'}
            {liveWorkstreams.length > 1 && project && (
              <select className="m-ws-select" value={ws} onChange={e => setWs(e.target.value)} aria-label="Session">
                {liveWorkstreams.map(w => <option key={w.id} value={w.name}>{workstreamTitle(project, w.name, w)}</option>)}
              </select>
            )}
          </span>
          <span className="m-conv-sub">
            <span className="m-conv-state">
              <span className="m-glyph" data-status={status?.status ?? 'not_running'}>{STATUS_GLYPH[status?.status ?? 'not_running']}</span>
              {' '}
              {role === 'review'
                ? (reviewAlive ? reviewStateText(reviewDock, review.status?.reviewer) : 'no review running')
                : statusLabel({ status: status?.status ?? 'not_running', waitingReason: status?.waitingReason ?? null, ring: null, review: null })}
              {parsed?.spinner && role === 'agent' && <span className="m-spinner"> · {asDetail(parsed.spinner.replace(/^[✻✶✳✢·]\s*/, ''))}</span>}
            </span>
            {project && <HeaderPrPills projectId={project.id} workstream={ws} milestone={status?.milestone} />}
          </span>
        </div>
        <div className="m-conv-right">
          {status?.rateLimited ? <span className="m-badge m-badge-danger" title={status.rateLimited}>RATE</span>
            : ctx != null && ctxLevel !== 'ok' ? <span className={`m-badge m-badge-${ctxLevel}`}>{ctx >= 1_000_000 ? `${(ctx / 1_000_000).toFixed(1)}M` : `${Math.round(ctx / 1000)}K`}</span>
            : null}
          {awake && <span className="m-badge" title="Keeping the screen on">AWAKE</span>}
          <button className="m-more" onClick={() => setMenuOpen(true)} aria-label="Project actions">⋯</button>
        </div>
      </header>
      {actionError && !branchOpen && <div className="m-banner" data-connection="offline" role="alert" onClick={() => setActionError('')}>{actionError} · tap to dismiss</div>}
      {reviewWaking && !actionError && <div className="m-banner m-banner-chat" role="status">Waking {reviewWaking.box}… Devin starts the review once it's up.</div>}
      {reviewReady && reviewAlive && role !== 'review' && (
        <div className="m-banner m-banner-chat" role="status">
          Devin's review is running · <button type="button" className="m-link" onClick={() => { setReviewReady(false); setRole('review'); }}>open it</button>
        </div>
      )}
      {/* A chat-runner session has no agent pane to capture; its conversation is in the simple UI. */}
      {sdkChat && (
        <div className="m-banner m-banner-chat" role="note">
          This session is a chat. <Link to={openInChatHref({ projectId, workstream: ws })}>Open it in Chat</Link>
        </div>
      )}
      {handoff && showHandoffStrip(handoff, nowTick) && (
        <div className="m-banner" data-connection={handoff.state === 'failed' || handoff.state === 'aborted' ? 'offline' : undefined} role="status">
          {handoffStateLabel(handoff, wakeOn ? handoffWaitsOn(handoff, paneBox) : null)}
        </div>
      )}
      {menuOpen && project && (
        <ActionSheet
          title={`${project.name}${ws !== 'main' ? ` · ${ws}` : ''}`}
          onClose={closeMenu}
          actions={[
            { label: 'Branch off a workstream…', onClick: () => setBranchOpen(true), disabled: !projectKindTraits(project.kind).canBranchOff || project.role === 'collaborator' },
            { label: reviewAlive ? 'Review another PR with Devin…' : 'Review a PR with Devin…', onClick: () => setReviewOpen(true), disabled: !hasAgent || !projectKindTraits(project.kind).hasPaneActions },
            ...(reviewAlive ? [{ label: 'Stop the review…', onClick: () => setStopReviewOpen(true), danger: true }] : []),
            ...(handoffOn && workstream && projectKindTraits(project.kind).canHandOff && project.role !== 'collaborator' && canHandOff(provider)
              ? [{ label: 'Hand off…', onClick: () => setHandoffOpen(true), disabled: !hasAgent }]
              : []),
            { label: project.pinned ? 'Unpin project' : 'Pin project', onClick: () => { void togglePin(); }, disabled: project.role === 'collaborator' },
            { label: 'Archive project…', onClick: () => setArchiveOpen(true), danger: true, disabled: !projectKindTraits(project.kind).canArchive || project.role === 'collaborator' },
            ...(lastReply ? [{ label: 'Share the last reply…', onClick: () => { void shareText(lastReply.text, `${project.name} · ${agentLabel}`); } }] : []),
            ...(wakeLockSupported() ? [{ label: keepAwake ? 'Let the screen sleep' : 'Keep screen on', onClick: () => setKeepAwake(k => !k) }] : []),
            ...(opensInChat({ kind: project.kind, workstream: ws }) ? [{ label: 'Open in Chat', onClick: () => navigate(openInChatHref({ projectId, workstream: ws })) }] : []),
            { label: 'Open in Lab', onClick: openFull },
            { label: 'Reload app', onClick: reloadApp },
          ]}
        />
      )}
      {branchOpen && project && (
        <Sheet title={`Branch off from ${project.name} · ${ws}`} onClose={closeBranch}>
          <form className="m-form" onSubmit={branchOff}>
            <label className="m-field">
              <span className="m-field-label">Workstream name</span>
              <input className="m-text" autoFocus required autoCapitalize="off" autoCorrect="off" spellCheck={false}
                pattern="[A-Za-z0-9_-]+" title="letters, digits, dashes and underscores"
                value={branchName}
                onChange={e => {
                  setBranchName(e.target.value); setBranchNameEdited(e.target.value !== '');
                  if (!newBranchEdited) setNewBranch(e.target.value);
                }} />
            </label>
            <label className="m-field">
              <span className="m-field-label">Branch name</span>
              <input className="m-text" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                value={newBranch}
                onChange={e => {
                  setNewBranch(e.target.value); setNewBranchEdited(e.target.value !== '');
                  if (!branchNameEdited) setBranchName(workstreamNameFromBranch(e.target.value));
                }} />
            </label>
            <label className="m-field">
              <span className="m-field-label">Base ref (optional)</span>
              <input className="m-text" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                placeholder="HEAD of the main worktree" value={baseRef} onChange={e => setBaseRef(e.target.value)} />
            </label>
            {actionError && <div className="m-form-error" role="alert">{actionError}</div>}
            <button type="submit" className="m-primary" disabled={!branchName.trim() || branchBusy}>{branchBusy ? 'Creating…' : 'Create and open'}</button>
            <p className="m-form-note">A git worktree and a branch (named after the workstream unless you give one), with their own agent and ctrl sessions.</p>
          </form>
        </Sheet>
      )}
      {reviewOpen && project && (
        <ReviewSheet
          projectId={project.id}
          projectName={project.name}
          workstream={ws}
          hasReview={reviewAlive}
          currentPr={reviewAlive ? review.status?.pr ?? null : null}
          onOpenCurrent={() => { setReviewOpen(false); setRole('review'); }}
          onStarted={onReviewStarted}
          initialValue={sharedReview ?? undefined}
          onClose={() => { setReviewOpen(false); setSharedReview(null); }}
        />
      )}
      {handoffOpen && project && workstream && (
        <HandoffSheet
          projectId={project.id}
          workstreamId={workstream.id}
          title={`${project.name}${ws !== 'main' ? ` · ${ws}` : ''}`}
          current={provider}
          onStarted={() => setHandoffOpen(false)}
          onClose={() => setHandoffOpen(false)}
        />
      )}
      {stopReviewOpen && project && (
        <ConfirmSheet
          message={<>{stopCopy.verb} the review{review.status?.pr != null ? <> of <strong>PR #{review.status.pr}</strong></> : null}? Devin's pane is closed and its output goes with it.</>}
          confirmLabel={stopCopy.confirmLabel}
          danger
          onConfirm={() => { void stopReview(); }}
          onClose={() => setStopReviewOpen(false)}
        />
      )}
      {archiveOpen && project && (
        <ConfirmSheet
          message={<>Archive <strong>{project.name}</strong>? This kills every tmux session of the project, all workstreams included.</>}
          confirmLabel="Archive"
          danger
          onConfirm={() => { void archive(); }}
          onClose={closeArchive}
        />
      )}
      <div className="m-tabs" role="tablist">
        <button role="tab" aria-selected={role === 'agent'} className={role === 'agent' ? 'active' : ''} onClick={() => setRole('agent')}>agent</button>
        <button role="tab" aria-selected={role === 'ctrl'} className={role === 'ctrl' ? 'active' : ''} onClick={() => setRole('ctrl')}>ctrl</button>
        {(reviewAlive || role === 'review') && (
          <button role="tab" aria-selected={role === 'review'} className={role === 'review' ? 'active' : ''} onClick={() => setRole('review')}>
            <span className="m-tab-dot" data-state={reviewDock} aria-hidden="true" />{reviewTabLabel(review.status)}
          </button>
        )}
      </div>

      <div className="m-transcript" ref={scroller} onScroll={onScroll}>
        {!paneAvailable && project && (
          role === 'review'
            ? <div className="m-empty">No review is running for this workstream.</div>
            : sdkChat
              ? <div className="m-empty">This session's agent runs as a chat, not in a pane. Open it in Chat; the ctrl tab still works.</div>
              : chatRunner
                ? <div className="m-empty">This automation's main runs no agent; each run is its own chat. The ctrl tab still works.</div>
                : <div className="m-empty">This project has no agent workflow. The ctrl tab still works.</div>
        )}
        {paneAvailable && parsed == null && !capture.error && <div className="m-empty">Loading…</div>}
        {paneTranscript && parsed && (
          <Suspense fallback={null}>
            <PaneTranscript projectId={project.id} workstream={ws} screenPrompts={screenPrompts} scroller={scroller} onNoSession={onNoSession} readNow={readNow} />
          </Suspense>
        )}
        {paneAvailable && !paneTranscript && (!history.exhausted || transcriptFallback) && (
          <button className="m-history-load" onClick={() => { void onLogLoadEarlier(); }} disabled={history.loading || recheck.checking}>
            {history.loading || recheck.checking ? 'Loading…' : '↑ Load earlier'}
          </button>
        )}
        {history.error === 'failed' && <div className="m-notice">Could not load earlier output</div>}
        {history.chunks.map(c => (
          <div key={c.startByte} className="m-history">
            <div className="m-history-label">· earlier pane output ·</div>
            <div className="m-history-text" data-replay-block>{c.text}</div>
          </div>
        ))}
        {capture.error === 'offline' && <OfflineNotice box={paneBox} />}
        {capture.error === 'denied' && <div className="m-notice m-notice-warn">This session is not reachable.</div>}
        {capture.error === 'failed' && <div className="m-notice">Capture failed · retrying</div>}
        {parsed?.blocks.map((b, i) => <BlockView key={i} block={b} agentLabel={agentLabel} banner={b.kind === 'system' && firstTurn !== -1 && i < firstTurn} onShareTool={shareTool} />)}
        {parsed && parsed.blocks.length === 0 && !capture.error && <div className="m-empty">Nothing on screen yet.</div>}
        {parsed?.draft ? <DraftView draft={parsed.draft} /> : null}
      </div>
      {/* Raised over Start box while it shows, which sits between the transcript and the key bar (Bugbot on #2381). */}
      {unseen && <button className={startOffered ? 'm-jump m-jump-raised' : 'm-jump'} onClick={jumpToBottom}>↓ new output</button>}
      {offline && startHere && <OfflineStartBox box={paneBox} />}

      <div className="m-keybar" role="toolbar" aria-label="Keys">
        {paneAvailable && keys.map(k => (
          <button key={k.label} className="m-key" onClick={() => onQuick(k)} disabled={sending || offline || !project} title={k.title}>{k.label}</button>
        ))}
        <span className="m-keybar-spacer" aria-hidden="true" />
        {role === 'review' && reviewAlive ? (
          // "Close" once Devin is finished (or gone), "Stop" while it is still at work; both kill the pane.
          // A review tab whose pane died shows the Review button instead, so it is never a dead end.
          <button className="m-key m-key-stop" onClick={() => setStopReviewOpen(true)}
            title={reviewKey === 'Close' ? 'Close the review pane' : 'Stop the review and close its pane'}>
            {reviewKey}
          </button>
        ) : (
          <button className="m-key m-key-review" onClick={onReviewButton} disabled={!project || !hasAgent || !projectKindTraits(project.kind).hasPaneActions}
            title={reviewAlive ? 'Review another PR with Devin (replaces the running review)' : 'Review the PR being worked on with Devin'}>
            Review
          </button>
        )}
      </div>
      <form
        className="m-composer"
        onSubmit={e => { e.preventDefault(); onSend(true); }}
      >
        <input
          ref={photoInput}
          type="file"
          accept="image/*"
          hidden
          onChange={e => { void onPhoto(e.target.files?.[0]); }}
        />
        <button
          type="button"
          className="m-attach"
          aria-label="Attach a photo"
          title="Attach a photo (pasted into the pane as an image)"
          disabled={attaching || offline || !project || !paneAvailable}
          onClick={() => photoInput.current?.click()}
        >{attachingTo === openPane ? '…' : '+'}</button>
        <textarea
          className="m-input"
          value={text}
          onChange={e => setText(e.target.value.slice(0, MAX_KEYS))}
          onKeyDown={e => {
            // Enter sends. No newline shortcut: newlines cannot be sent (see onSend).
            if (e.key === 'Enter') { e.preventDefault(); onSend(true); }
          }}
          placeholder={offline ? (waking ? `Waking ${waking}…` : 'Agent offline') : role === 'ctrl' ? 'Shell command…' : role === 'review' ? 'Guide Devin…' : status?.status === 'working' ? 'Reply… (queues while the agent works)' : 'Reply…'}
          rows={1}
          enterKeyHint="send"
          autoCapitalize="off"
          autoCorrect="on"
          spellCheck
          disabled={offline || !project || !paneAvailable}
        />
        <button type="submit" className="m-send" data-analytics="mobile-send" disabled={sending || offline || !paneAvailable || !text.trim()} aria-label="Send">➤</button>
      </form>
      {(sendError || attachNote || text.length > MAX_KEYS - 500) && (
        <div className="m-composer-note" data-error={sendError ? '' : undefined} role={sendError ? 'alert' : 'status'}>
          {sendError ?? (text.length > MAX_KEYS - 500 ? `${text.length} / ${MAX_KEYS}` : attachNote)}
        </div>
      )}
    </div>
  );
}
