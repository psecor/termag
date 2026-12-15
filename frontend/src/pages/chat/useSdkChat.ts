// The state behind one SDK chat's composer: the history from the box and
// its live frames, the composer's chrome (trust, model, effort, images), the
// queue for a runner not ready yet, sending, Stop and the full UI's hold.
// SdkChatView draws the conversation from it, and SdkComposer the composer;
// moved here from SdkChatView unchanged, so another view can show the same
// composer for a session.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { historyComingUp, historyFailureIsSetup, isPowerRestart, readRunningBox, subscribeRunningBoxes, type ReopenNavigationState } from '../../chat/archive';
import { activityApi, chatApi, chatHistoryUrl, instancesApi, spacesApi, type ChatContinuation, type ChatHistory, type ChatTrust } from '../../services/api';
import { CONTINUATION_POLL_MS, continuationPolls, continuationStatus, heldToShow } from '../../chat/continuation';
import { useProjects } from '../../contexts/ProjectContext';
import { useAuth } from '../../contexts/AuthContext';
import { sessionName } from '../../utils/sessionName';
import { isRunName } from '../../utils/workstreamChoices';
import { projectKindTraits } from '../../utils/projectKind';
import { statusKey } from '../../utils/statusKey';
import { reconnectRefetchDelayMs } from '../../utils/connection';
import { boxFeed } from '../../services/boxFeed';
import { useSetupContext } from '../../hooks/useSetupContext';
import { cloneTile } from '../../utils/cloneTile';
import { chatEvents } from '../../chat/chatEvents';
import { recheckFiles } from '../../chat/spaceFileLive';
import { MAX_KEYS } from '../../chat/compose';
import { reduceHold, refusalFromSend, statusBesideHold, type HoldState } from '../../chat/terminalHold';
import { chatLiveKey, publishChatStatus } from '../../chat/chatLiveStatus';
import { bootEstimateMinutes, boxComingUp, setupSteps } from '../../chat/newChat';
import { recordChatAction, recordTypedChatCommand } from '../../usageEvents';
import { addPending, appendHistory, applyEvent, markPendingLive, applyFrame, chatCostTotal, chatStatus, contextActions, desktopStepReloads, desktopTurnStatus, desktopTurnStep, emptyChat, carryEarlier, firstUuid, fromHistory, lastAssistantText, liveFrameAction, mergeHistory, rememberedReadOnly, rememberedUsage, rememberReadOnly, rememberUsage, retryMessage, sdkReadiness, seedLiveTurn, settleKept, stopChoices, stopControl, withEarlier, withKeptReadOnly, withKeptReviewTier, withKeptUsage, withWaiting, type ChatImage, type ChatItem, type ChatState, type ContextAction, type FrameCursor, type HistoryLoad, type ToolResultRef } from '../../chat/sdkChat';
import type { ContextControls } from '../../chat/ContextRing';
import { CONTINUE_TEXT, handoffAction, handoffRequestOf } from '../../chat/handoff';
import { chromeFromHistory, composerChrome, keepGrantedTrust, rememberChrome, rememberedChrome, updateRememberedChrome, type ComposerChrome } from '../../chat/composerChrome';
import { asideFromHistory, rememberedSnapshot, rememberSnapshot, type ChatSnapshot, type ChatSnapshotAside } from '../../chat/chatSnapshot';
import { dropPreload, takeHistory } from '../../chat/chatHistoryPreload';
import { chatAgentOf, chatHref, fullUiHref, isAskChatWorkstream, repoSlug } from '../../chat/simpleChat';
import { recordLabOpened, type LabOpenedFrom } from '../../chat/labOpened';
import { useAutoGrow } from '../../chat/useAutoGrow';
import { useComposerText } from '../../chat/useHandedDraft';
import { useDictation } from '../../chat/useDictation';
import { SETTLED_EVENT, useQueuedMessage } from '../../chat/useQueuedMessage';
import { useChatModel, writeModelPick } from '../../chat/useChatModel';
import { useChatEffort, writeEffortPick } from '../../chat/useChatEffort';
import { queueKey, readQueued, writeLastPick } from '../../chat/newChat';
import { chatAttachmentsRefusal, chatNoticeAgentName, chatModelTakesFiles, chatModelTakesImages, chatModelTakesPdfs, chatModelWire, isCodexModel, isSelfhostModel, isVercelModel, staleCodexPick, withOwnCodexModel, withOwnSelfhostModel, type ChatEffortId, type ChatEffortWire, type ChatModelId } from '../../chat/composer';
import { useBoxVercelModels, useChatModelOptions } from '../../chat/useChatModelOptions';
import { useBackendChoicesAnswered } from '../../providers/useBackendChoices';
import { adaptImagesForBackend, CHAT_PDF_TYPE, MAX_CHAT_IMAGES, type PreparedImage } from '../../chat/chatImageData';
import { unsentFromAttached, unsentFromStop, unsentImages, type UnsentMessage } from '../../chat/unsentMessages';
import { useComposerAttachments } from '../../chat/useComposerAttachments';
import { firstImages, firstMessageText, releaseFirstImages } from '../../chat/firstImages';
import { effortArgs, sentImage, sendQueuedMessage } from '../../chat/firstSend';
import { heldBoxFiles, heldTextFiles, messageTooLong, queueJoinRefusal, splitTextFiles, withTextFiles, type BoxFile, type TextFile } from '../../chat/chatTextFiles';
import type { BoxFileUpload } from '../../chat/useComposerAttachments';
import { boxTakesFiles, chatNeverUpMessage, keepChatFile, waitForChatFile } from '../../chat/chatSpaceFiles';
import { boxHasLiveGrant, chatHomeSpace } from '../../chat/chatSpaces';
import { useSharedChatSpaces, useWhenSpacesLoaded } from '../../chat/useChatSpaces';
import { uploadFile as uploadSpaceFile } from '../../services/spaceTransfer';
import { FLAGS, useFlag } from '../../flags';
import { heldFor, heldId, heldPreview, heldSegments, heldSendable, joinHeld, setHeld, subscribeHeld, type HeldMessage, type SendMode } from '../../chat/heldMessages';
import type { Project } from '../../types';
import { useSimpleDataIfAny } from './simpleData';
import { useChatChrome } from './chatChrome';
import { countSent } from '../../chat/fileChat';
import { createHeadingStore, headingOfEvent } from '../../chat/toolGroupHeadings';
import { boxDownLine, boxDownText, boxIsDown, reportStoredOpen, START_WAIT_MS, startDidNotTake, startDue, storedOpenAnswer } from '../../chat/storedOpen';
import { canStartBox } from '../../utils/boxPower';
import { asDetail, statusText } from '../../chat/statusWords';
import { recordProductEvent, resourceTimingSizes, type ProductEventAttributes } from '../../observability';

const HISTORY_POLL_MS = 2000;

// Which trigger asked for the next history load, for its `chat.opened` event (observability.ts). Anything that does
// not name itself is a poll: `setPoll` is the common path, a chat switch is an open, and a failed setup load's
// next ask is a retry rather than just another poll.
type LoadReason = 'open' | 'poll' | 'retry' | 'reconnect' | 'gap' | 'desktop';

/**
 * The JSON size of transcript entries, 0 when they are not serialisable: what a
 * kept transcript holds, for its byte bound (chatSnapshot.ts). A folded
 * transcript holds the reply's own item objects, so their JSON is the weight;
 * what a reply carries beyond them (the running turn it replays) is weighed
 * separately, from the reply's decoded size (see the load).
 */
function entriesBytes(entries: readonly unknown[]): number {
  try { return JSON.stringify(entries).length; } catch { return 0; }
}

// Refused held messages taken back off the orchestrator, per chat (`${projectId}|${workstream}`), for the
// page's life: a take-back that answers after its view left the chat (a switch remounts it) lands in that
// chat's composer the next time it shows, rather than being lost once the orchestrator has deleted it.
type TakenBack = { id: string; text: string; images: Array<{ mediaType: string; data: string }>; error: string };
const takenBackFor = new Map<string, TakenBack[]>();
// Held messages whose take-back is out, across this page's views, so a remount doesn't ask again.
const takingBack = new Set<string>();
const takenBackListeners = new Set<() => void>();
// The queued edits' tokens: one per edit session, so an in-flight save tells its edit from a later
// one — the HeldEdit object itself is renewed on every keystroke, so identity cannot.
let heldEditSeq = 0;
// How long a compact the box took may go without its turn-start frame before the view stops waiting and asks again.
const COMPACT_START_MS = 15000;

/**
 * A queued message (chat/heldMessages.ts) being edited in the composer: its text as the composer
 * holds it now, and what the composer held before it began, which comes back when the edit is
 * saved (it went into the queue) or cancelled. Nothing here reaches storage: closing or reloading
 * the tab mid-edit drops only the edit, and the queue's message is exactly as it was.
 *
 * `boxSendId`: a message the *box* holds behind the turn (the transcript's queued bubble,
 * chat-queue-edit-v1), addressed by its send id. Saving it goes to the box (queueReplace), not to this
 * browser's list, and the queue's pause is the box's lease (queueHold), renewed while the edit is open.
 */
interface HeldEdit {
  id: string;
  /** The edit session's own, stable while the composer edits it (`setText` renews the object with
   *  every keystroke, so an in-flight save tells its edit from a later one by this, not by identity). */
  token: number;
  text: string;
  boxSendId?: string;
  saved: { text: string; images: PreparedImage[]; files: TextFile[]; boxFiles: BoxFile[] };
}

/** A send id (chat-send-ids.js: 8 to 64 letters, digits and dashes), or none where the browser can't make one. */
export function newBrowserSendId(): string | undefined {
  try { return crypto.randomUUID(); } catch { return undefined; }
}

/** The queue-edit lease (chat-queue-edit-v1), renewed while its edit or confirmation is open. */
const QUEUE_EDIT_LEASE_MS = 60_000;
const QUEUE_EDIT_RENEW_MS = 25_000;

/** How many compacted dividers the chat shows: one more means a compact's turn has been folded in. */
function compactedDividers(items: readonly ChatItem[]): number {
  return items.filter(it => it.kind === 'divider' && it.variant === 'compacted').length;
}
// A running chat with no frame for this long has lost its turn-end (the box's
// agent socket dropped); refetch to settle it. Longer than any gap a healthy
// streaming turn produces, so a live turn never triggers it.
const RUNNING_STALE_MS = 15000;
// A desktop turn's steps read the history again at most this often: its tool
// posts can come many a second, and each read goes to the box.
const DESKTOP_RELOAD_MS = 2000;
export const MAX_TEXT = MAX_KEYS * 25;

/**
 * What waits for a chat whose history was refused because it isn't up yet (backend routes/chat.ts withWaiting): its
 * held messages, in every tab, and whether a send there is taken now. Null for any other refusal.
 */
export function refusalContinuation(err: unknown): ChatContinuation | null {
  const c = (err as { response?: { data?: { continuation?: unknown } } })?.response?.data?.continuation;
  return c && typeof c === 'object' ? c as ChatContinuation : null;
}

export function errorOf(err: unknown, fallback: string): { code: string | null; text: string } {
  const data = (err as { response?: { data?: { error?: string; code?: string } } })?.response?.data;
  return { code: data?.code ?? null, text: data?.error ?? fallback };
}

const isPdf = (i: PreparedImage) => i.mediaType === CHAT_PDF_TYPE;
/** A composer attachment as its pending bubble shows it, and as the send carries it (a PDF with its name). */
const pendingImage = (i: PreparedImage) => ({ mediaType: i.mediaType, src: i.src, ...(isPdf(i) ? { name: i.name } : {}) });


let recoveredImageId = 0;
/**
 * An image a pending bubble holds, as the composer prepared it: its bytes are in the data URL it shows. Null for a
 * bubble that names a stored one by path instead (a reload's), which has no bytes here to send again.
 */
function recoveredImage(i: ChatImage): PreparedImage | null {
  const m = i.src ? /^data:([^;,]+);base64,(.+)$/.exec(i.src) : null;
  return m ? { id: `recovered-${++recoveredImageId}`, mediaType: m[1], data: m[2], src: i.src as string, name: i.name ?? 'image' } : null;
}

const browserStore = () => (typeof localStorage !== 'undefined' ? localStorage : null);

/**
 * Why `message` cannot join the text already queued for the chat, or null: files or combined length
 * (chatTextFiles.ts queueJoinRefusal), and a goal either way (agent/chat-goals.js reads everything
 * after `/goal` as its objective) — joined with neighbouring text a goal stops being the message's
 * start, and text joined behind a goal becomes part of the objective.
 */
function goalJoinRefusal(waiting: string, message: string, agentName: string): string | null {
  if (/^\/goal(?:\s|$)/.test(message.trim())) return `A goal goes as its own message. Send it once ${agentName} is ready`;
  if (/^\/goal(?:\s|$)/.test(waiting.trim())) return `A goal is already waiting for ${agentName}, and it goes as its own message. Send this once ${agentName} is ready`;
  return queueJoinRefusal(waiting, message, agentName);
}



/** How a view other than the conversation uses the chat (the file view, pages/chat/FileChat.tsx). The conversation passes none. */
export interface SdkChatOptions {
  /** The message as sent, from what was typed: the file view adds the file it shows. */
  decorate?: (typed: string) => string;
  /**
   * Each step of a send, for the file view's strip (chat/fileStrip.ts): a
   * direct send starting (`sending`, with which bubble of its text it will be,
   * counted before it goes), taken by the box (`sent`) or failed with its text
   * back in the box (`unsent`), or a message put in the pre-ready queue (`queued`).
   */
  onSend?: (e: { phase: 'sending'; message: string; occurrence: number } | { phase: 'sent' } | { phase: 'unsent'; error: string; typed: string; images: number } | { phase: 'queued'; message: string }) => void;
  /** The box's name where the view knows it and `box` doesn't: a chat member's, from People (multiplayer chat). */
  boxName?: string | null;
  /** The box's status where `box` doesn't have it: a chat member's, from People's owner.boxStatus (multiplayer chat). */
  boxStatus?: string | null;
  /** The composer takes the cursor when the chat opens. Default true; off under a file, where it would pop a phone's keyboard over what you are reading. */
  autoFocus?: boolean;
  /** Escape stops a running turn wherever focus is. Default true; under a file only while focus is in the composer. */
  escapeAnywhere?: boolean;
  /**
   * Whether a send that fails puts its text and images back into this
   * composer (and the draft it keeps). Default yes; the file view says no
   * once this composer is gone (another target picked), so a late failure
   * can't overwrite that session's draft: its strip takes the text instead.
   */
  keepsFailed?: () => boolean;
}

export function useSdkChat(project: Project, workstream: string, follow: React.MutableRefObject<() => void>, opts: SdkChatOptions = {}) {
  const extra = useRef(opts);
  extra.current = opts;
  const navigate = useNavigate();
  const location = useLocation();
  const setupCtx = useSetupContext(project);
  const setup = cloneTile(project.setupStatus, setupCtx);
  const held = setup.holdTerminal;
  const chatId = `${project.id}|${workstream}`;
  // The chat an in-flight edit or drop belongs to, read when its answer comes
  // back: this hook survives a chat switch, and its setters then act on the
  // chat now open (textNow's way).
  const chatIdNow = useRef(chatId);
  chatIdNow.current = chatId;
  const repo = repoSlug(project.repoUrl);
  // The view's own scroller follows a send to the bottom (SdkChatView's useFollowBottom).
  const jumpToBottom = useCallback(() => follow.current(), [follow]);

  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const box = project.instanceId ? boxes.find(b => b.id === project.instanceId) ?? null : null;
  // Set when archive succeeded and the box stayed up. History and send 404
  // an archived row, so this view shows Stop/Hibernate instead of loading.
  const recovery = useSyncExternalStore(subscribeRunningBoxes, () => readRunningBox(project.id));
  // A reopened chat's box is coming back from a stop: its checkout is on disk,
  // so the narration is the box and Claude, until the runner answers. The
  // latch stays after the box is ready so the clone step stays skipped.
  // History treats offline as that narration while the feed says starting,
  // or while the reopen response is ahead of a feed that still says parked.
  // A ready chat whose agent drops shows the offline error.
  const reopenNav = (location.state as Partial<ReopenNavigationState> | null)?.reopenStarting === true
    ? location.state as ReopenNavigationState
    : null;
  // A chat member has no box in their feed: People says whether the owner's is starting (a member's send woke it), so
  // a history read the booting box can't answer yet narrates the wake rather than "the box's agent is offline".
  const comingUp = historyComingUp(box?.status ?? opts.boxStatus, reopenNav != null);
  const [restart, setRestart] = useState(false);
  const powerRestart = isPowerRestart(box?.status) || comingUp;
  useEffect(() => { setRestart(false); }, [chatId]);
  useEffect(() => { if (powerRestart) setRestart(true); }, [powerRestart]);

  // The transcript this tab last showed for the chat (chat/chatSnapshot.ts),
  // taken once per chat: the first render draws it, and the load below only
  // revalidates it (stale-while-revalidate). A chat opened the first time has
  // none and starts empty as before; a switch within this view is the reset
  // effect's below.
  const keptNow = useRef<{ chatId: string; snap: ChatSnapshot | null } | null>(null);
  if (keptNow.current?.chatId !== chatId) keptNow.current = { chatId, snap: rememberedSnapshot(chatId) };
  const restored = keptNow.current.snap;
  const [chat, setChat] = useState<ChatState>(() => restored?.chat ?? emptyChat);
  // The chat's tool-group headings: its history's, then each frame's (chat/toolGroupHeadings.ts).
  // A kept transcript's are its own, so they are in place before it first draws.
  const headingStore = useMemo(() => {
    const store = createHeadingStore();
    if (restored?.headings) store.load(restored.headings);
    return store;
  }, [chatId, restored]);
  const chatNow = useRef(chat);
  chatNow.current = chat;
  const decorated = (typed: string, withImages: boolean) => (extra.current.decorate && (typed || withImages) ? extra.current.decorate(typed) : typed);
  // The ring's numbers outlive this view in the tab (ChatRoute keys it by chat), for the next time it opens.
  useEffect(() => { rememberUsage(chatId, chat.usage); }, [chatId, chat.usage]);
  // Only a change within one chat: a view that switches chats (the file view's) renders the last one's state once more.
  const readOnlySeen = useRef<{ chatId: string; readOnly: ChatState['readOnly'] }>({ chatId, readOnly: undefined });
  useEffect(() => {
    const was = readOnlySeen.current;
    readOnlySeen.current = { chatId, readOnly: chat.readOnly };
    // Each turn-start makes a new readOnly, so this runs once per turn, with that turn's cursor and readOnlyBefore.
    if (was.chatId === chatId && was.readOnly !== chat.readOnly) rememberReadOnly(chatId, chat);
  }, [chatId, chat.readOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  const [history, setHistory] = useState<HistoryLoad>(restored ? 'ok' : 'loading');
  const [checkoutReady, setCheckoutReady] = useState(restored?.checkoutReady ?? false);
  // Whether the box has answered this open. A kept transcript draws before it
  // does, and an unanswered chat must not act on the kept readiness (a queued
  // message going out on it).
  const [answered, setAnswered] = useState(false);
  // The chat whose history last answered this view: a failure before that is
  // the kept transcript's first load, whose live bits are unconfirmed; after
  // it, a failure is a refresh, which says nothing about a running turn.
  const answeredFor = useRef<string | null>(null);
  const [codexSteer, setCodexSteer] = useState(false);
  const [sendsLive, setSendsLive] = useState(false);
  // Whether Stop stops the turn: with the transcript kept, so is this.
  const [stopsTurn, setStopsTurn] = useState(restored?.stopsTurn ?? false);
  // What the reset effect's cleanup keeps for the next open, as it last stood.
  const readyNow = useRef(checkoutReady);
  readyNow.current = checkoutReady;
  const stopNow = useRef(stopsTurn);
  stopNow.current = stopsTurn;
  // The reply's own answers about the chat (not its transcript), as it last answered: only a history
  // reply sets these, so the last one's are what this open's kept snapshot carries.
  const asideNow = useRef<ChatSnapshotAside | null>(null);
  // The box's tool-group heading answers (the history's and the frames'), for the kept transcript.
  const headingsNow = useRef<Record<string, unknown> | null>(null);
  // Whether the context popover offers Clear, Compact and Resume (the history's contextActions), and what this chat can never do.
  const [contextOffer, setContextOffer] = useState<'ready' | 'update' | null>(null);
  const [contextRefusals, setContextRefusals] = useState<Partial<Record<ContextAction, string>>>({});
  // Hand off… (chat-handoff-ui-enabled): the history's offer, the dialog, and its request on the way.
  const [handoffOffer, setHandoffOffer] = useState<'ready' | 'update' | null>(null);
  // How it can hand off, and a Restart's two sessions: the history's.
  const [handoffModes, setHandoffModes] = useState<Array<'clear' | 'restart'>>([]);
  const [handoffPeers, setHandoffPeers] = useState<Pick<ChatHistory, 'continues' | 'continuedIn' | 'handoffFrom' | 'handedOff'>>({});
  // Where this chat's session went, as the box's live `handed-off` said it: a history read that began before the box kept
  // its record (or rebuilt the chat from a log without that event) doesn't take it back (Bugbot, #2340). A source stays
  // handed off once it is.
  const liveHandedOff = useRef<{ chatId: string; value: NonNullable<ChatHistory['handedOff']> } | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffStarting, setHandoffStarting] = useState<{ id: string } | null>(null);
  // Another chat (FileChat keeps this hook across sessions) starts with no handoff dialog or one on its way, as compact's
  // state resets (Bugbot, #2323); the context busy ref resets with it below.
  useEffect(() => { setHandoffOpen(false); setHandoffBusy(false); setHandoffError(null); setHandoffStarting(null); }, [chatId]);
  // Whether the composer sends other files to the box (GET …/chat fileInput), or why it can't (fileRefusal).
  const [fileOffer, setFileOffer] = useState<{ fileInput: boolean; fileRefusal?: string }>({ fileInput: false });
  // The history's trust, effort, image input and model for the composer, null
  // until it answers; until then what this page kept for the chat stands in
  // (chat/composerChrome.ts). `effortInput`: whether the model menu offers an effort.
  const [liveChrome, setLiveChrome] = useState<ComposerChrome | null>(null);
  // The trust a successful trust POST returned for this chat. The poll that follows it (goalControls catching up)
  // can answer with a history the box read before it took the trust: that reply, and any kept snapshot from before
  // it, must not put the note back (Devin, #2205). Only for this chat, and only for this view's lifetime.
  const grantedTrust = useRef<{ chat: string; trust: ChatTrust } | null>(null);
  const remembered = rememberedChrome(chatId);
  const { chrome } = composerChrome({ live: liveChrome, remembered, loading: false });
  const { trust, canTrust, imageInput: historyImages, codexImageInput: historyCodexImages, pdfInput: historyPdfs, effortInput: historyEffortInput, reviewBypass, reviewApprovals, reviewApprovalsOn, keptEffort } = chrome;
  const setTrust = (t: ChatTrust) => {
    grantedTrust.current = { chat: chatId, trust: t };
    setLiveChrome(c => (c ? { ...c, trust: t } : c));
    updateRememberedChrome(chatId, { trust: t });
  };
  // The owner switched No prompts (ReviewBypassControl): what the server took.
  const setReviewBypass = (on: boolean) => {
    setLiveChrome(c => (c ? { ...c, reviewBypass: { on } } : c));
    updateRememberedChrome(chatId, { reviewBypass: { on } });
  };
  const effortInputRef = useRef(false);
  // Whether the chat's own history has said what it offers yet: before (still setting up), a queued send carries the pick.
  const chromeAnsweredRef = useRef(false);
  chromeAnsweredRef.current = liveChrome != null;
  const [loadError, setLoadError] = useState<{ code: string | null; text: string } | null>(null);
  const [poll, setPoll] = useState(0);
  // Whether Claude may run tools here, as the backend decided (services/chatTrust.ts): chrome.trust.
  const trustNoun = project.repoUrl ? 'repository' : 'project';
  const [stored, setStored] = useState(false);
  // A chat coming back on its box: the owner's send started a new box or the stopped one.
  const [continuation, setContinuation] = useState<ChatContinuation | null>(null);
  // Multiplayer chat: whether this viewer answers the chat's approvals or watches them (the history's approvalsYou).
  const [approvalsYou, setApprovalsYou] = useState<'answer' | 'watch' | null>(null);
  // A send asked for a stored chat's parked box: started once it can be.
  const [startAsked, setStartAsked] = useState(false);
  const [startingBox, setStartingBox] = useState(false);
  const startSent = useRef(false);
  // The start the route took has landed: its 202, and the box list reloaded after it.
  const [startLanded, setStartLanded] = useState(false);
  const { reloadProjects, statusMap } = useProjects();
  const viewer = useAuth()?.user;
  // Steer or queue (chat/heldMessages.ts): the person's way, from /auth/me. Null until
  // they're loaded: the composer sends as it always has.
  // A side thread (a workstream other than main) holds a message while its box is down or Claude isn't ready, as main
  // does (the RFC "Don't make people wait on a box", behind box-wake-on-action-enabled): the queue
  // (chat/useQueuedMessage.ts) is per workstream, and the send it makes is the same as main's.
  const wakeOn = useFlag(FLAGS.boxWakeOnAction, false);
  const takesQueue = workstream === 'main' || wakeOn;
  const sendMode: SendMode | null = viewer?.chatSendMode ?? null;
  const [trusting, setTrusting] = useState(false);
  // An ask's turns run in the thread's clone and use Claude Code for Gateway models.
  const askChat = project.workstreams.some(w => w.name === workstream && (Boolean(w.askThread) || isAskChatWorkstream(w.name)));
  // A remote run's checkout is an automation project too (projectKindTraits mirrors the backend): its follow-ups
  // run on the automation's Claude harness, and the server refuses Gateway picks there as on the home project.
  const automationProject = projectKindTraits(project.kind).isAutomation;
  const vercelHarness = askChat || automationProject ? 'claude' : 'codex';
  // The session's own model too (never an unsent pick): a notice about the chat's turns names it (SdkChatView's
  // readOnlyAgent). Seeded from the remembered chrome so a reopened chat names it from the first paint.
  const { model, current: sessionModel, pick: modelPick, ready: modelReady, choose: chooseSessionModel, reported: reportModel, sent: modelSent, drop: dropModelPick } = useChatModel(chatId, vercelHarness, remembered?.model ?? null);
  // Whether the menu offers an effort and a send carries it: the history's answer for the model the chat is on, and
  // a GPT model's too, picked or sent since (useChatModel `sent` makes it the chat's before the history reloads), as
  // Codex takes the chat's efforts, so a Fireworks chat switching to GPT keeps the effort (the backend drops one the
  // turn's engine or box doesn't take, services/chatEffort.ts). Never in an ask's chat, whose turns take no effort
  // (chatEffortInput excludes `ask`): a GPT pick there must not offer one its send would drop.
  const effortInput = historyEffortInput || (isCodexModel(model) && !askChat);
  effortInputRef.current = effortInput;
  const [modelOpen, setModelOpen] = useState(false);
  // Codex's GPT models too; in an ask's chat only where its history says the next turn may run there (askCodex: the
  // box's ask-codex-v1, Full access, ask-model-choice-enabled and chat-codex-enabled, as the send checks, code
  // codex-refused). Where it may not, the menu still names the GPT model the chat is on, as any chat's does.
  // Asks and automations use the Claude Code catalog for the box their history allows.
  // Vercel's models run on Codex in regular, owned chats with Full access; not in an ask's chat, whose turns run on
  // Claude (the server refuses, code codex-refused).
  // Self-hosted's GLM too, so a session created on it keeps it in the menu (switching away is not one way).
  const codexCatalog = useChatModelOptions({ codex: true, vercel: true });
  // Self-hosted runs only in the owner's own managed EC2 box (backend turnTarget), so the open menu offers GLM only
  // where a send from here would take it: never for a collaborator, and never on an external box (Cursor/Devin).
  const selfhostEligible = !askChat && project.role !== 'collaborator' && box?.kind !== 'external';
  const vercelOnClaude = askChat ? chrome.askVercel : automationProject && chrome.automationVercel;
  const vercelBox = vercelOnClaude ? project.instanceId ?? undefined : undefined;
  const [catalogLookup, setCatalogLookup] = useState(0);
  const { catalog: scopedModels, failed: scopedModelsFailed } = useBoxVercelModels(vercelBox, catalogLookup);
  const changeModelOpen = useCallback((open: boolean) => {
    setModelOpen(open);
    if (open && vercelBox) setCatalogLookup(n => n + 1);
  }, [vercelBox]);
  const offeredOptions = useChatModelOptions({
    vercelHarness,
    vercelModels: vercelBox ? scopedModels ?? [] : undefined,
    codex: !askChat || chrome.askCodex,
    // Only an automation's run refuses Ergo (backend turnTarget's automationRun): an interactive chat (main, a named
    // session) in an automation project keeps it, as the backend allows it there.
    automation: automationProject && isRunName(workstream),
    vercel: vercelHarness === 'claude' ? vercelOnClaude : canTrust && trust?.trusted,
    selfhost: selfhostEligible,
  });
  const modelOptions = useMemo(() => withOwnSelfhostModel(withOwnCodexModel(offeredOptions, codexCatalog, chrome.model), chrome.model), [offeredOptions, codexCatalog, chrome.model]);
  // Once the server answers, drop a pending Codex, Gateway or Self-hosted pick that the menu removed or marked
  // unavailable (access revoked, an external box): the next send would be refused, and the pick is not the chat's own
  // model. An ask's or automation's chat waits for its own history too, which says whether it offers Gateway models
  // at all (askCodex / automationVercel): the shared backend choices answer first, and a pending Gateway pick must not
  // be dropped as unavailable before that history arrives.
  const menusAnswered = useBackendChoicesAnswered() && (!(askChat || automationProject) || liveChrome != null);
  useEffect(() => {
    if (menusAnswered && modelPick && !(vercelBox && (!scopedModels || scopedModelsFailed) && isVercelModel(modelPick)) && staleCodexPick(modelPick, modelOptions)) dropModelPick();
  }, [menusAnswered, modelPick, modelOptions, dropModelPick, vercelBox, scopedModels, scopedModelsFailed]);
  // Native PDF and image support comes from the runner. Uploaded files travel as text references.
  const pdfInput = historyPdfs && chatModelTakesPdfs(model);
  // A Claude model picked in a Codex chat (or sent since: useChatModel `sent` makes it the chat's before the history
  // reloads) runs the send on Claude, which takes them, whatever the history said of Codex; PDFs stay off until the
  // history reports the box's answer for Claude. GLM is text-only, so a GLM pick in a Claude chat takes none of the
  // images that chat's history allows: the composer must not offer them (Cursor).
  const takesModelImages = chatModelTakesImages(model, modelOptions);
  // The box's attachment surface (its runner hands the message's attachments over), whatever the model.
  const boxAttachments = isCodexModel(model) ? historyCodexImages : historyImages || (isCodexModel(chrome.model) && model != null);
  const imageInput = !isSelfhostModel(model) && boxAttachments && takesModelImages;
  // The effort every message goes at (chat/useChatEffort.ts).
  const { effort, choose: chooseSessionEffort, sent: effortSent, pending: effortPending } = useChatEffort(chatId);
  // A pick here is also what the next New session opens on (chat/newChat.ts readLastPick).
  const chooseModel = useCallback((id: ChatModelId) => {
    chooseSessionModel(id);
    if (modelReady) writeLastPick(typeof localStorage !== 'undefined' ? localStorage : null, { model: id });
  }, [chooseSessionModel, modelReady]);
  const chooseEffort = useCallback((id: ChatEffortId) => {
    chooseSessionEffort(id);
    writeLastPick(typeof localStorage !== 'undefined' ? localStorage : null, { effort: id });
  }, [chooseSessionEffort]);
  // The last turn event folded in, decided as each frame arrives (state
  // updaters run later, so a gap could not be read back from them).
  const cursor = useRef<FrameCursor>({ turnId: null, seq: 0 });

  // Another chat's pages, and its asks still on their way, are not this one's.
  const earlierFor = useRef(chatId);
  useEffect(() => {
    earlierFor.current = chatId;
    // A kept transcript brings where its history can still page in front of it: a 304 has no entries
    // to page from, so without these "Load earlier" would be gone until a whole reply arrived.
    older.current = restored?.pages?.older ?? null;
    snapshotEntries.current = restored?.pages?.entries ?? [];
    earlierBytes.current = restored?.pages?.earlierBytes ?? 0;
    // Another chat's cursor counts its own session's bytes: only a whole read starts it, and a
    // restored snapshot keeps none (it came from another load), so it loads whole.
    historyCursor.current = null;
    moreKept.current = false;
    foldedBytes.current = 0;
    extraBytes.current = 0;
    landing.current = false;
    earlierBusy.current = false;
    startReached.current = false;
    setEarlier({ more: restored?.pages?.more === true, loading: false, loaded: 0, settled: 0, error: null, stopped: restored?.pages?.stopped === true, for: chatId });
  }, [chatId, restored]);

  // History from the box once the project is set up, again on every switch,
  // and again every two seconds while setup or a pane clone is still running.
  useEffect(() => {
    // A transcript this tab kept is revalidated with the ETag stored beside it (a 304 keeps it
    // exactly as it is); one opened the first time, or kept without one, loads whole. The ETag
    // belongs to the kept state: `certified` below, and the cleanup writes only what is still
    // that reply, so a transcript that moved on since goes back without one.
    historyEtag.current = restored?.etag ?? null;
    certified.current = restored?.etag ? { chat: restored.chat, etag: restored.etag } : null;
    // A kept transcript's headings are the ones it drew: they go back into the
    // store for this open, and are kept again on the way out (a switch away
    // before the history answers must not forget them).
    headingsNow.current = restored?.headings && typeof restored.headings === 'object' && !Array.isArray(restored.headings)
      ? { ...restored.headings as Record<string, unknown> } : null;
    // A chat this tab just showed draws its transcript at once from what it
    // kept, and the load below revalidates it: switching back is not an empty
    // chat and a skeleton. A chat opened the first time starts empty.
    setChat(restored ? restored.chat : emptyChat);
    setHistory(restored ? 'ok' : 'loading');
    // Whatever the last load of this same chat said, this open has not been answered yet: a switch
    // away and back before the other chat's load answered leaves `answeredFor` pointing at this
    // chat, and the 304 below must still mark this open answered (the composer, a queued send and
    // the kept continuation wait on it).
    answeredFor.current = null;
    setAnswered(false);
    setCheckoutReady(restored ? restored.checkoutReady : false);
    setLoadError(null);
    // What the reply said besides its transcript comes back with it: the composer's capabilities,
    // the context actions, trust, the model, whether the transcript is stored, a continuation. A 304
    // then certifies all of it (the orchestrator's half of the ETag is a digest of exactly these
    // parts), and until the box answers nothing acts on it: the composer is not ready, so no queued
    // message goes out on the kept word.
    const aside = restored?.aside;
    asideNow.current = aside ?? null;
    setSendsLive(aside?.sendsLive === true);
    setCodexSteer(aside?.codexSteer === true);
    setStopsTurn(restored ? restored.stopsTurn : false);
    setContextOffer(aside?.contextActions ?? null);
    setContextRefusals(aside?.contextRefusals ?? {});
    setHandoffOffer(aside?.handoff ?? null);
    setHandoffModes(aside?.handoffModes ?? []);
    setHandoffPeers({ continues: aside?.continues, continuedIn: aside?.continuedIn, handoffFrom: aside?.handoffFrom, handedOff: aside?.handedOff });
    setFileOffer({ fileInput: aside?.fileInput === true, ...(aside?.fileRefusal ? { fileRefusal: aside.fileRefusal } : {}) });
    setHold({ held: aside?.terminalHolds === true, refused: false });
    setStored(aside?.stored === true);
    setApprovalsYou(aside?.approvalsYou ?? null);
    // Not the kept continuation: it can take sends (continuation.takesSends), and a queued message
    // going out on the kept word is the one way this cache could act. The 304 puts it back below.
    setContinuation(null);
    if (aside) {
      // A kept snapshot from before a trust this view gave is corrected too, unless it allows more (grantedTrust).
      const given = grantedTrust.current;
      const granted = given && given.chat === chatId ? given.trust : null;
      const chrome = chromeFromHistory(granted ? { ...aside, trust: keepGrantedTrust(aside.trust ?? null, granted) } : aside, vercelHarness);
      setLiveChrome(chrome); rememberChrome(chatId, chrome);
    } else setLiveChrome(null);
    setStartAsked(false);
    setStartingBox(false);
    setStartLanded(false);
    startSent.current = false;
    // Where this chat's frames had got to, so a frame that arrives before the
    // revalidated history does not look like a gap.
    cursor.current = restored ? restored.chat.cursor : { turnId: null, seq: 0 };
    // The model the session's next turn runs on, as the kept reply reported it (the ETag covers it).
    if (aside) reportModel(aside.model, aside.backend, aside.modelDefaulted === true);
    // Whether this open shows a stored transcript, for the start on open (chat/storedOpen.ts): only
    // what the kept reply itself established. A reply that came from the store says the store has
    // this transcript, so the open leaves the box parked. A live reply says nothing about whether
    // the store has a copy now, and answering "nothing stored" from it would let the open-start
    // gate (hooks/useStartParkedBoxOnOpen.ts) wake a parked box just for being read; the box's or
    // the store's answer decides instead.
    reportStoredOpen(chatId, aside?.stored === true ? storedOpenAnswer({ stored: true, entries: restored?.chat.items }) : null);
    return () => {
      reportStoredOpen(chatId, null);
      // Keep what this chat last showed, for the next switch back. One that
      // never drew anything is nothing worth keeping.
      const last = chatNow.current;
      if (last.items.length > 0 || last.running) {
        const cert = certified.current;
        rememberSnapshot(chatId, {
          chat: last, checkoutReady: readyNow.current, stopsTurn: stopNow.current, headings: headingsNow.current,
          // The reply's own ETag, and only while the transcript is still exactly that reply: a live
          // frame or a queued line that changed it makes a new state object, and the ETag goes with it.
          etag: cert && cert.chat === last ? cert.etag : undefined,
          // What that reply said besides the transcript, and where its history can still page: a 304
          // answers with neither, so the next open needs them here to act on and to page.
          aside: asideNow.current ?? undefined,
          pages: earlierMoreNow.current || older.current || earlierStoppedNow.current
            ? { entries: snapshotEntries.current, older: older.current, more: earlierMoreNow.current, earlierBytes: earlierBytes.current, ...(earlierStoppedNow.current ? { stopped: true as const } : {}) }
            : undefined,
        }, (foldedBytes.current + extraBytes.current) || undefined);
      }
    };
  }, [chatId, restored, headingStore, vercelHarness, reportModel]);
  // Live events that arrive while a history request is out are kept and
  // replayed on the snapshot (mergeHistory): a hard replace would drop them,
  // and a turn that ended meanwhile would come back as running.
  const liveDuringLoad = useRef<Array<{ turnId: string | null; seq?: number | null; event: unknown }> | null>(null);
  // The next load's trigger (LoadReason), and the chat the last one loaded, so a switch reads as an open.
  const loadReason = useRef<LoadReason>('poll');
  const loadedChat = useRef<string | null>(null);
  // The ETag of the last whole reply this view loaded (chatApi.history). The next load sends it and
  // a 304 keeps what is on screen. A restored chat starts with the one its kept snapshot stored; a
  // chat opened the first time starts without, so it loads the transcript whole.
  const historyEtag = useRef<string | null>(null);
  // The state object the last whole reply (or the kept snapshot) was, with the ETag that certifies
  // it: the cleanup keeps that ETag only while the transcript is still this very object.
  const certified = useRef<{ chat: ChatState; etag: string } | null>(null);
  // Older history paged in from the box (chatApi.earlier), joined onto each
  // snapshot before its entry `before`; `cursor` is the box's for the oldest page.
  // `loaded` counts the loads that drew a new page, `settled` the asks that
  // ended without one; `error` is the last ask's refusal, and `stopped` says
  // it was one asking again cannot fix (an agent too old, a bad request).
  const older = useRef<{ before: string; entries: unknown[]; done: boolean; cursor?: string } | null>(null);
  const snapshotEntries = useRef<unknown[]>([]);
  // The box's cursor for the snapshot above: sent with every refetch, so it answers with only what it appended since
  // (a whole read when the cursor no longer matches). Null until a whole read gives one, and reset with the chat, so
  // a cursor is never sent for a transcript that came from another load (a restored snapshot keeps none).
  const historyCursor = useRef<string | null>(null);
  // The last `earlier.more`: a delta leaves `more` alone (its own read says nothing of older lines), unless its
  // append cut entries off the snapshot.
  const moreKept = useRef(false);
  // What the transcript this open holds weighs, for the kept transcript's byte
  // bound (chatSnapshot.ts): its entries, each counted once (a whole read's, the
  // entries a delta appends, every earlier page merged in), less the entries a
  // capped delta pushed off the head once nothing still shows them. Frames that
  // add to the transcript after the last load are not in it; while a turn runs
  // the view reloads the history every 2 s, so at most that much is missed.
  // `extraBytes` is the other part: what the latest reply carried beyond its
  // entries (the running turn it replays), replaced rather than added to on each
  // load — every refetch during a turn sends the whole turn again.
  const foldedBytes = useRef(0);
  const extraBytes = useRef(0);
  const earlierBytes = useRef(0);
  const landing = useRef(false);
  const earlierBusy = useRef(false);
  // `for`: the chat this paging state is about. A switch paints its restored transcript before the reset above runs,
  // with the last chat's state still here, so until then startLoaded reads the restored snapshot's pages instead.
  const [earlier, setEarlier] = useState<{ more: boolean; loading: boolean; loaded: number; settled: number; error: string | null; stopped: boolean; for: string | null }>(
    { more: false, loading: false, loaded: 0, settled: 0, error: null, stopped: false, for: null });
  const earlierStoppedNow = useRef(false);
  // Whether the last history read held the chat's start: an earlier page still out when it landed is moot, and its
  // failure neither stops paging nor says so (Bugbot, #2799).
  const startReached = useRef(false);
  earlierStoppedNow.current = earlier.stopped;
  // Whether the box has more history before this transcript: read in the cleanup, which sees the
  // render that started the chat, not the one it is leaving.
  const earlierMoreNow = useRef(false);
  earlierMoreNow.current = earlier.more;
  useEffect(() => {
    // A project still setting up loads no history: nothing stored to show instead of its box.
    if (held) reportStoredOpen(chatId, 'none');
    if (held || recovery) return;
    let cancelled = false;
    liveDuringLoad.current = [];
    const since = historyCursor.current;
    // From the cursor the last answer gave, when it gave one: the box sends only what was appended
    // since. Without one (the open, an older agent, a carried-over chat) it is the whole history.
    // What asked for this load, for its chat.opened event: a chat switch is an open; anything else what its trigger set.
    let reason = loadReason.current;
    loadReason.current = 'poll';
    if (loadedChat.current !== chatId) { loadedChat.current = chatId; reason = 'open'; }
    // A cold page load started this request beside GET /api/projects
    // (ChatRoute, chat/chatHistoryPreload.ts): take that answer, not a second
    // one, and time the load from where its request went out rather than from
    // where this view got round to waiting. The preload is a whole read, so it
    // answers only a load with no cursor to send: a cursor's load must not take
    // it, and a stale one is dropped rather than left for a later open.
    if (since) dropPreload(project.id, workstream);
    const prefetched = since ? undefined : takeHistory(project.id, workstream);
    const loadStartedAt = prefetched ? prefetched.startedAt : performance.now();
    // The same URL the request goes to, cursor and all, so its Resource Timing entry is found.
    const loadUrl = chatHistoryUrl(project.id, workstream, since);
    // A load that must rebuild its state from the reply cannot take a 304: a page of older history
    // waiting to be joined has no entries to join, and a gap or reconnect is only replayed by a
    // reply that carries it (a 304 would keep the state the gap is in).
    const asksWhole = landing.current || reason === 'gap' || reason === 'reconnect';
    const heldEtag = asksWhole ? null : historyEtag.current;
    // The cursor still asks for a delta on such a load: a delta carries what was appended since it,
    // and the running turn whole, so it rebuilds what a whole read would; only its 304 cannot,
    // which is why `heldEtag` is the one thing `asksWhole` withholds.
    // The prefetched answer is always whole (it was asked for without an ETag), and it is the request
    // this load was going to make: take it rather than a second one (so the request is built only
    // when there is no answer to take).
    (prefetched?.answer ?? (since || heldEtag
      ? chatApi.history(project.id, workstream, { ...(since ? { cursor: since } : {}), ...(heldEtag ? { etag: heldEtag } : {}) })
      : chatApi.history(project.id, workstream)))
      .then(reply => {
        if (cancelled) return;
        const answeredAt = performance.now();
        if ('notModified' in reply) {
          // The reply this view holds is still the one the box would build: keep it, and fold in the
          // frames held during the request as they would have been had no load been out — a turn-end
          // that arrived meanwhile must not be dropped.
          const live = liveDuringLoad.current ?? [];
          liveDuringLoad.current = null;
          let again = false;
          for (const frame of live) {
            const how = liveFrameAction(false, cursor.current, frame);
            if (how === 'parked' || how === 'gap') { loadReason.current = 'gap'; again = true; continue; }
            if (how === 'skip' || how === 'buffer') continue;
            if (frame.seq != null && frame.turnId != null) cursor.current = { turnId: frame.turnId, seq: frame.seq };
            setChat(s => applyFrame(s, frame).state);
          }
          // A load that failed earlier is well again, since what it could not fetch is what is on screen.
          setHistory('ok');
          setLoadError(null);
          // The box has answered this open: an open restored from a kept snapshot has the reply's own
          // answers applied (the reset effect), and the 304 certifies them, so the composer may act
          // on them now. Only here — before this, a send must not go out on the kept word.
          if (answeredFor.current !== chatId) {
            answeredFor.current = chatId;
            // The kept continuation stands now the box has certified the reply: a queued message may
            // go out on it (a stored chat's send is held while its box comes back).
            setContinuation(asideNow.current?.continuation ?? null);
            setAnswered(true);
          }
          // What the 304 certifies is the reply it came with, and only that: a stored reply's ETag is
          // Express's over the stored body, so a store answer can revalidate while the box is parked,
          // and saying "nothing stored" here would start it on a read. A live reply's ETag matches
          // only when the box answered (its own half), so that one leaves nothing stored.
          reportStoredOpen(chatId, asideNow.current?.stored === true
            ? storedOpenAnswer({ stored: true, entries: restored?.chat.items })
            : 'none');
          if (again) setPoll(n => n + 1);
          recordProductEvent('chat.opened', { reason, outcome: 'not-modified', msFetch: Math.round(answeredAt - loadStartedAt) });
          return;
        }
        const h = reply;
        historyEtag.current = h.etag ?? null;
        // What it said besides its transcript, kept with it for the next open (chatSnapshot.ts). A trust this view
        // gave since stands where a reply that left before it landed says the old state, unless the reply allows
        // more (grantedTrust).
        const given = grantedTrust.current;
        const granted = given && given.chat === chatId ? given.trust : null;
        const aside = asideFromHistory(h);
        // A grant stands over a stale reply, but only a real trust goes into the aside: ChatSnapshotAside's
        // `trust` is never null, and keepGrantedTrust answers null only when there was no grant to keep.
        const keptTrust = granted ? keepGrantedTrust(aside.trust ?? null, granted) : null;
        asideNow.current = keptTrust ? { ...aside, trust: keptTrust } : aside;
        // Fold the reply into the view, remembering the state object it became: only that object
        // may be kept with its ETag (chat/chatSnapshot.ts), since any later frame or queued line
        // makes a new one.
        const fold = (next: ChatState) => setChat(prev => {
          const folded = withKeptReviewTier(prev, withKeptReadOnly(prev, withKeptUsage(prev, { ...next, goalControls: h.goalControls, goalEditing: h.goalEditing, ...(h.queueEdit === true ? { queueEdit: true } : { queueEdit: false }) }, rememberedUsage(chatId)), rememberedReadOnly(chatId)));
          certified.current = h.etag ? { chat: folded, etag: h.etag } : null;
          return folded;
        });
        // Before the transcript renders, so a reload shows each heading at once rather than swapping it in.
        headingStore.load(h.headings);
        headingsNow.current = h.headings && typeof h.headings === 'object' && !Array.isArray(h.headings) ? { ...h.headings as Record<string, unknown> } : null;
        const live = liveDuringLoad.current ?? [];
        liveDuringLoad.current = null;
        const prevEntries = snapshotEntries.current;
        // A refetch answers with only what the box appended since the cursor this request sent (`delta`): append it to
        // the snapshot that cursor came with, capped as a whole read would be. Anything else is a whole read, which
        // replaces the snapshot: the first open, and every cursor the box no longer matched.
        const isDelta = h.delta === true && historyCursor.current != null;
        // appendHistory caps the snapshot as the agent caps a whole read: when `prev + delta` is over the cap it
        // drops the oldest entries. `cut` says a real entry went (not just a divider), so older lines exist.
        const appended = isDelta ? appendHistory(prevEntries, h.entries) : null;
        const cut = appended?.cut === true;
        // The entries the cap took, whose weight the transcript no longer holds (below, unless older pages keep them).
        const droppedBytes = appended ? entriesBytes(appended.dropped) : 0;
        const nextEntries = appended ? appended.entries : h.entries;
        historyCursor.current = isDelta ? (h.cursor ?? historyCursor.current) : (h.cursor ?? null);
        snapshotEntries.current = nextEntries;
        let joined = withEarlier(nextEntries, older.current);
        if (!joined && older.current) {
          const carried = carryEarlier(prevEntries, nextEntries, older.current);
          if (carried) {
            older.current = { ...older.current, ...carried };
            joined = withEarlier(nextEntries, older.current);
          }
        }
        // Pages that no longer join are dropped, and with them the weight they were counted into: the earlier
        // pages, and the head the cap took (with no pages left, those entries are off the transcript). Pages that
        // do join hold what the cap dropped, so while they are there its weight stays.
        if (!joined) {
          older.current = null;
          foldedBytes.current = Math.max(0, foldedBytes.current - earlierBytes.current - droppedBytes);
          earlierBytes.current = 0;
        } else if (!older.current) {
          // No pages at all (`withEarlier` answers the entries themselves), so nothing holds the head the cap took.
          foldedBytes.current = Math.max(0, foldedBytes.current - droppedBytes);
        }
        // The entries the transcript now holds, for the next open's byte bound: a
        // delta appends the entries it carried (the cap's drop already taken off
        // above), a whole read replaces them along with the earlier pages still
        // merged in. What the reply carries beyond its entries — the running turn
        // it replays — is weighed separately and replaced on each load (below).
        foldedBytes.current = isDelta ? foldedBytes.current + entriesBytes(h.entries) : entriesBytes(h.entries) + earlierBytes.current;
        const entries = joined ?? nextEntries;
        const landed = landing.current;
        landing.current = false;
        // A delta's own read says nothing of older lines: keep what the last whole read said about them, unless the
        // append dropped real entries and the engine pages earlier history at all (`pagesEarlier`; absent from an
        // older agent, which gives no cursor so never a delta). Pages already carried to the chat's beginning
        // (`older.done`) hold what the cap dropped, so a finished transcript offers nothing more to fetch.
        const more = older.current ? !older.current.done
          : isDelta ? (cut && h.pagesEarlier === true ? true : moreKept.current)
            : h.more === true;
        moreKept.current = more;
        // A whole read with nothing before it, or pages carried to the chat's beginning, holds the chat's start: paging
        // that gave up earlier (a restored `stopped` included) has nothing left to miss (Bugbot, #2799).
        // Its paging error goes too: nothing before the start is left to fail (Bugbot, #2799).
        const startHere = !more && (older.current ? older.current.done : !isDelta);
        startReached.current = startHere;
        setEarlier(e => {
          const stopped = e.stopped && !startHere;
          return {
            ...e, stopped, more: !stopped && more,
            ...(startHere ? { error: null } : {}),
            ...(landed ? { loading: false, loaded: e.loaded + 1, error: null } : {}),
          };
        });
        if (h.turn) {
          // A durable runner replays the running turn from its log; frames
          // that arrived during the load continue from that cursor. A frame
          // that is a real gap asks for one more load, after this one.
          let state = withWaiting(fromHistory(entries, h.sessionId, h.turn, h.turns ?? [], { running: h.running, liveInput: h.liveInput }), h.waiting);
          if (h.goal !== undefined) state = { ...state, goal: h.goal };
          let again = false;
          for (const frame of live) {
            if ((frame.event as { type?: unknown } | null)?.type === 'queue-parked') again = true;
            const applied = applyFrame(state, frame);
            if (applied.gap) again = true;
            else state = applied.state;
          }
          cursor.current = state.cursor;
          const next = seedLiveTurn(state, h.liveInput);
          fold(next);
          // Frames lost while this load was out: the refetch that settles them is a gap load, not a poll.
          if (again) { loadReason.current = 'gap'; setPoll(n => n + 1); }
        } else {
          const next = seedLiveTurn(mergeHistory({ entries, sessionId: h.sessionId, running: h.running, turns: h.turns ?? [], waiting: h.waiting, goal: h.goal }, live.map(f => f.event)), h.liveInput);
          fold(next);
          cursor.current = { turnId: null, seq: 0 };
          if (live.some(f => (f.event as { type?: unknown } | null)?.type === 'queue-parked')) { loadReason.current = 'gap'; setPoll(n => n + 1); }
        }
        const foldedAt = performance.now();
        setCheckoutReady(h.checkoutReady !== false);
        setSendsLive(h.sendsLive === true);
        setCodexSteer(h.codexSteer === true);
        setStopsTurn(h.stopsTurn === true);
        setContextOffer(h.contextActions ?? null);
        setContextRefusals(h.contextRefusals ?? {});
        setHandoffOffer(h.handoff ?? null);
        setHandoffModes(h.handoffModes ?? []);
        setHandoffPeers({ continues: h.continues, continuedIn: h.continuedIn, handoffFrom: h.handoffFrom, handedOff: h.handedOff ?? (liveHandedOff.current?.chatId === chatId ? liveHandedOff.current.value : undefined) });
        setFileOffer({ fileInput: h.fileInput === true, ...(h.fileRefusal ? { fileRefusal: h.fileRefusal } : {}) });
        setHold(prev => {
          const next = reduceHold(prev, h.terminalHolds);
          return { held: next.held, refused: next.refused };
        });
        const base = chromeFromHistory(h, vercelHarness);
        // A reply that allows more than the grant wins: another tab may have lifted the session's Read only.
        const answered = granted ? { ...base, trust: keepGrantedTrust(base.trust, granted) } : base;
        rememberChrome(chatId, answered);
        setLiveChrome(answered);
        setStored(h.stored === true);
        reportStoredOpen(chatId, storedOpenAnswer(h));
        // The box answered: an ask for it is done.
        if (h.stored !== true) { setStartAsked(false); setStartLanded(false); startSent.current = false; }
        setContinuation(h.continuation ?? null);
        setApprovalsYou(h.approvalsYou ?? null);
        reportModel(h.model, h.backend, h.modelDefaulted === true);
        answeredFor.current = chatId;
        setAnswered(true);
        setHistory('ok');
        setLoadError(null);
        // Metadata only: how big this load was, where its time went and what asked for it (docs/agents/observability.md,
        // "Chat loads"). The frame after the state update is when the transcript is drawn; a hidden tab has no frame,
        // so a timer stands in. Once either has reported. The reply's own count, so it lines up with the
        // termag.chat.entries on the server span even when earlier pages are joined onto the screen.
        const sizes = { reason, msFetch: answeredAt - loadStartedAt, msFold: foldedAt - answeredAt, entries: h.entries.length, keptBytes: h.bytesKept };
        // The reply's decoded size, which is what this transcript was folded
        // from: it covers what the entries do not (the running turn it replays,
        // entries from cleared sessions), so it says what the reply carried
        // beyond them. Nothing in the estimate above accounts for that, so it is
        // weighed on its own and REPLACED on each load, never added: a delta
        // carries the whole running turn again, so adding it per refetch would
        // count one replay as many times as the view reloads during a turn.
        const replySizes = resourceTimingSizes(loadUrl, loadStartedAt);
        // The array this load left as the snapshot: `nextEntries` itself, not the reply's `h.entries`, since a
        // delta's snapshot is the capped merge of the two and would never be `h.entries`.
        const loadEntries = nextEntries;
        void replySizes.then(timing => {
          if (cancelled || snapshotEntries.current !== loadEntries) return;
          if (timing.decodedBytes != null) extraBytes.current = Math.max(0, timing.decodedBytes - entriesBytes(h.entries));
          // No wire size: without a turn in this reply there is no replay left to hold, so the last reply's extra
          // goes; with one, keep it, as the turn it replayed is the same one this reply carries.
          else if (!h.turn) extraBytes.current = 0;
        });
        let reported = false;
        const report = () => {
          // Not the effect's `cancelled`: a gap or parked follow-up load can replace this effect before the frame,
          // and this load still completed and drew, so its row is what reconciles with the route's request.
          if (reported) return;
          reported = true;
          // Taken before the size lookup: its own poll (up to 400 ms, longer on a throttled tab) is not part of
          // the load-to-draw time, and `hidden` says the timer stood in for the frame.
          const drawnAt = performance.now();
          const hidden = document.visibilityState === 'hidden';
          void replySizes.then(timing => {
            const attrs: ProductEventAttributes = {
              reason: sizes.reason, msToTranscript: Math.round(drawnAt - loadStartedAt),
              msFetch: Math.round(sizes.msFetch), msFold: Math.round(sizes.msFold), entries: sizes.entries,
            };
            if (hidden) attrs.hidden = true;
            // The route started this request before the view mounted
            // (chat/chatHistoryPreload.ts): the load inherited its answer, and
            // msFetch/msToTranscript are measured from where it went out.
            if (prefetched) attrs.preloaded = true;
            // The reply's decoded size, or the box's kept JSONL bytes when Resource Timing has no entry.
            if (timing.decodedBytes != null) attrs.bytes = timing.decodedBytes;
            else if (sizes.keptBytes) attrs.bytes = sizes.keptBytes;
            if (timing.transferBytes != null) attrs.transferBytes = timing.transferBytes;
            if (timing.encodedBytes != null) attrs.encodedBytes = timing.encodedBytes;
            if (timing.fromCache != null) attrs.fromCache = timing.fromCache;
            recordProductEvent('chat.opened', attrs);
          });
        };
        requestAnimationFrame(report);
        setTimeout(report, 1000);
      })
      .catch(err => {
        if (cancelled) return;
        liveDuringLoad.current = null;
        landing.current = false;
        setEarlier(e => (e.loading ? { ...e, loading: false, settled: e.settled + 1 } : e));
        reportStoredOpen(chatId, 'none');
        // On a first load's failure the kept live bits are the previous open's,
        // unconfirmed: the box has not answered this one, so the turn it showed
        // running is not this view's to draw as live or to stop (Bugbot, Cursor
        // on #1974). A refresh that fails after the box answered is different:
        // a live turn keeps running (loading earlier messages asks again), and
        // clearing it would hide Stop while the turn goes on (Devin on #1974).
        if (answeredFor.current !== chatId) {
          // The kept transcript's own live bits go with it: a message that was
          // streaming is not arriving, and a call that was open has no outcome
          // to show (settleKept). Otherwise the spinner and the open call card
          // spin on over the error forever.
          setChat(settleKept);
          setStopsTurn(false);
          setCheckoutReady(false);
        }
        const e = errorOf(err, 'Could not load the session');
        // A failed load is a load too, and the one most likely to be slow: record it, so the events reconcile
        // with the route's requests and "how long did an open take" is not answered from successes only.
        recordProductEvent('chat.opened', {
          reason, outcome: 'error', ...(e.code ? { code: e.code } : {}),
          ...(prefetched ? { preloaded: true } : {}),
          msFetch: Math.round(performance.now() - loadStartedAt),
        });
        // A chat not up yet still says what waits for it (its held first message). A failure that says nothing of it
        // (a blip, an older orchestrator) keeps what's on screen and its polls (Bugbot on #1976). The continuation is
        // the refusal's own: an authoritative answer without one says "nothing applies now", so the last answer's is
        // dropped rather than left standing — a stale `takesSends` would send the queue into a chat that cannot hold
        // a send. A failure that says nothing about the chat (a network blip, a proxy's page) keeps it: it is not
        // evidence either way, and dropping it would hide the held rows until the next read.
        const refusalBody = (err as { response?: { data?: unknown } } | null)?.response?.data;
        if (refusalBody != null && typeof refusalBody === 'object') setContinuation(refusalContinuation(err));
        // Still setting up, or a reopened chat's box still starting: keep
        // narrating and ask again. An established chat whose agent is offline
        // shows that error instead of a clone over the conversation.
        if (historyFailureIsSetup(e.code, comingUp)) { setHistory('setup'); setLoadError(null); loadReason.current = 'retry'; }
        else { setHistory('error'); setLoadError(e); }
      });
    return () => { cancelled = true; };
  }, [project.id, workstream, held, poll, comingUp, recovery, reportModel, headingStore, vercelHarness]);

  // A queued message another sender sent (New session's hand-off, chat/useQueuedMessage.ts): read the history again,
  // so it shows held, or in the transcript, without waiting for the next poll.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const key = queueKey(project.id, workstream);
    const onSettled = (e: Event) => { if ((e as CustomEvent<string>).detail === key) setPoll(n => n + 1); };
    window.addEventListener(SETTLED_EVENT, onSettled);
    return () => window.removeEventListener(SETTLED_EVENT, onSettled);
  }, [project.id, workstream]);

  // While the project is still being set up its history isn't read for a transcript (nothing is there yet), but what
  // waits for it is: a first message New session handed to the orchestrator shows here, in every tab, until the box
  // takes it, and the queue can hand on what's typed meanwhile (takesSends). Read again on each poll.
  useEffect(() => {
    if (!held || recovery) return;
    // A preload started for this chat is not this view's: the transcript it
    // holds ends at the moment the route asked, and setup can take minutes, so
    // taking it once the box is up would draw a stale transcript and then pay
    // for a second load anyway. The view asks for its own history when it is
    // live (Bugbot, Cursor on #1974).
    dropPreload(project.id, workstream);
    let cancelled = false;
    // The held messages are one of the reply's parts the ETag covers, so a 304 means this view's
    // continuation is still the one the box would send.
    const heldEtag = historyEtag.current;
    (heldEtag ? chatApi.history(project.id, workstream, { etag: heldEtag }) : chatApi.history(project.id, workstream))
      .then(r => { if (!cancelled && !('notModified' in r)) setContinuation(r.continuation ?? null); })
      .catch(err => {
        const waiting = refusalContinuation(err);
        if (!cancelled && waiting) setContinuation(waiting);
      });
    return () => { cancelled = true; };
  }, [project.id, workstream, held, poll, recovery]);

  // Live events for this chat. Each turn event is numbered: one already
  // folded in (resent by an agent that restarted) is skipped, and a gap
  // (frames lost while the socket was down) loads the history again, which
  // replays the running turn exactly. An agent from before durable turns
  // sends no seq and is folded in as before.
  const lastFrameAt = useRef(Date.now());
  const turnId = useRef<string | null>(null);
  useEffect(() => chatEvents.subscribe(frame => {
    if (frame.projectId !== project.id || frame.workstream !== workstream) return;
    // The box's answer for a run's heading: not a line of the turn, so it never moves the cursor.
    const heading = headingOfEvent(frame.event);
    if (heading) {
      // The first answer for a run stands (toolGroupHeadings.ts), and so does the one kept for it.
      if (!headingStore.get(heading.runKey)) headingsNow.current = { ...headingsNow.current, [heading.runKey]: heading.answer };
      headingStore.add(heading.runKey, heading.answer);
      return;
    }
    // A Restart's handoff, written or not, as the box says it on the continuation waiting for it: its history has the
    // card, so ask again now rather than at the next poll (Bugbot, #2339).
    const kind = (frame.event as { type?: unknown } | null)?.type;
    // The switch divider belongs between sessions in history, before the live turn's first message.
    if (kind === 'handoff-ready' || kind === 'handoff-failed' || kind === 'engine-switched') { setPoll(n => n + 1); return; }
    lastFrameAt.current = Date.now();
    turnId.current = frame.turnId;
    // While a load is out, keep the frame and do not judge its seq: the cursor
    // is still empty, so every line past the first looks like a gap and the
    // load would never finish.
    const how = liveFrameAction(liveDuringLoad.current != null, cursor.current, frame);
    if (how === 'buffer') { liveDuringLoad.current?.push(frame); return; }
    // The box parked what queued behind a turn from before its agent restarted:
    // this open chat is live, so ask again (GET …/chat resumes a parked queue).
    if (how === 'parked') { loadReason.current = 'gap'; setPoll(n => n + 1); return; }
    if (how === 'skip') return;
    if (how === 'gap') { loadReason.current = 'gap'; setPoll(n => n + 1); return; }
    if (frame.seq != null && frame.turnId != null) cursor.current = { turnId: frame.turnId, seq: frame.seq };
    liveDuringLoad.current?.push(frame);
    setChat(s => applyFrame(s, frame).state);
  }), [project.id, workstream, headingStore]);

  // The status socket reopened: it may have missed this chat's turn-end while
  // down, leaving the view stuck on "working". Refetch history to settle it.
  //
  // The refetch waits a random 0 to 5 s. After an orchestrator deploy every open
  // tab reconnects at once, and this is the full transcript load that made the
  // burst 4 to 20 s a request on a cold process (chat-load-latency); spread out,
  // the new process meets a trickle instead. A reconnect while one is already
  // pending rides on it: one load is enough to settle the view.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = chatEvents.subscribeReconnect(() => {
      if (timer != null) return;
      timer = setTimeout(() => {
        timer = null;
        // Named where the load starts, not where the socket reopened: the
        // history effect reads loadReason as it runs, and a reconnect that
        // rides on a pending refetch must not relabel that load.
        loadReason.current = 'reconnect';
        setPoll(n => n + 1);
      }, reconnectRefetchDelayMs());
    });
    return () => {
      unsubscribe();
      if (timer != null) clearTimeout(timer);
    };
  }, []);

  /**
   * A tool_result's whole body, which a history page carried only a head of
   * (agent chat-tool-result-v1): the box reads it from the session's own
   * transcript. `found: false` once that no longer has it.
   */
  const loadToolResult = useCallback(async (ref: ToolResultRef) => {
    try {
      const r = await chatApi.toolResult(project.id, workstream, ref);
      if (!r.found) return { found: false as const };
      return { found: true as const, text: r.text ?? '', chars: r.chars ?? 0, truncated: r.truncated === true };
    } catch (err) {
      throw new Error(errorOf(err, 'Could not load the full output').text);
    }
  }, [project.id, workstream]);

  const loadEarlier = useCallback(() => {
    const oldest = () => firstUuid(older.current?.entries ?? snapshotEntries.current);
    const before = oldest();
    if (earlierBusy.current || !before) return false;
    earlierBusy.current = true;
    const askedFor = earlierFor.current;
    const current = () => earlierFor.current === askedFor;
    setEarlier(e => ({ ...e, loading: true, error: null }));
    const settle = (patch: Partial<typeof earlier> = {}) => setEarlier(e => ({ ...e, ...patch, loading: false, settled: e.settled + 1 }));
    chatApi.earlier(project.id, workstream, before, older.current?.cursor)
      .then(page => {
        if (!current()) return;
        // A history load meanwhile moved the oldest entry: this page no longer joins on.
        if (oldest() !== before) { settle(); return; }
        const prev = older.current;
        if (!page.entries.length) {
          // Not done: the box gave up looking for where this page starts, and may find it next time.
          if (!page.done) { settle(startReached.current ? {} : { error: 'Could not load earlier messages' }); return; }
          if (prev) older.current = { ...prev, done: true };
          settle({ more: false });
          return;
        }
        // Each page is counted into the kept transcript's weight once, as it
        // arrives: the next open's byte bound must see this history too. A
        // whole read adds the total `earlierBytes` itself; a delta adds only
        // the reply, so the weight grows here as the pages do.
        earlierBytes.current += entriesBytes(page.entries);
        foldedBytes.current += entriesBytes(page.entries);
        older.current = { before: prev?.before ?? before, entries: [...page.entries, ...(prev?.entries ?? [])], done: page.done, cursor: page.cursor };
        landing.current = true;
        setPoll(n => n + 1);
      })
      .catch(err => {
        if (!current()) return;
        // An away box, a timeout or a server error may answer next time; an
        // agent too old or a refused request will not, so paging stops.
        const e = errorOf(err, 'Could not load earlier messages');
        const status = (err as { response?: { status?: number } } | null)?.response?.status;
        const retry = e.code === 'box-away' || status == null || status >= 500;
        if (startReached.current) settle();
        else settle(retry ? { error: e.text } : { error: e.text, more: false, stopped: true });
      })
      .finally(() => { if (current()) earlierBusy.current = false; });
    return true;
  }, [project.id, workstream]);

  // A turn ending drops a turn-end frame that the view can miss (a reconnect
  // around turn-end, an agent socket that went away). When a running chat has
  // had no frame for a while, ask the box ONLY whether the turn is still
  // running (chat/status, which reads no transcript), and settle it if it is
  // not. Claude can think well past this gap before its first token, so we
  // never rebuild the transcript here: that would drop streamed text the
  // JSONL does not have yet.
  //
  // chat/status is newer than the orchestrator a tab may be talking to (a
  // rollback, or the old process still serving while a deploy drains): its
  // 404 means ask the history for `running`, as this check did before, and
  // remember that for the rest of the view, so later checks ask the history
  // directly instead of paying a 404 on top.
  const turnStatusMissing = useRef(false);
  // A slow box can leave a check open past the next interval: one ask at a time.
  const checkInFlight = useRef(false);
  useEffect(() => {
    if (!chat.running || recovery) return;
    lastFrameAt.current = Date.now();
    let cancelled = false;
    const id = setInterval(() => {
      if (Date.now() - lastFrameAt.current <= RUNNING_STALE_MS) return;
      if (checkInFlight.current) return;
      checkInFlight.current = true;
      // The turn the poll is about, so a late response cannot idle a newer one.
      const polledTurn = turnId.current;
      const viaHistory = turnStatusMissing.current;
      (viaHistory ? chatApi.history(project.id, workstream) : chatApi.turnStatus(project.id, workstream))
        .catch(err => {
          // Only the missing route falls back; a real failure waits for the
          // next interval, as it did before (and the history's own does too).
          if (viaHistory || (err as { response?: { status?: number } } | null)?.response?.status !== 404) throw err;
          turnStatusMissing.current = true;
          return chatApi.history(project.id, workstream);
        })
        .then(answer => {
          // The fallback asks the history whole, so a 304 is not expected; one would certify the
          // very reply that made the chat look running, so there is nothing to settle.
          if ('notModified' in answer) return;
          if (cancelled || answer.running !== false || turnId.current !== polledTurn) return;
          // Settle exactly as a turn-end would: stop the caret and close open
          // tool cards, not just clear `running`. Marked `polled`: no frame said how it
          // ended, so Queue's held messages wait for Enter (lastTurnEnd).
          setChat(s => (s.running ? applyEvent(s, { type: 'turn-end', polled: true }) : s));
        })
        .catch(() => { /* try again next interval */ })
        .finally(() => { checkInFlight.current = false; });
    }, RUNNING_STALE_MS);
    return () => { cancelled = true; checkInFlight.current = false; clearInterval(id); };
  }, [chat.running, project.id, workstream, recovery]);

  // A message the person sent puts the session's tabs on top of their space.
  const noteSent = useSimpleDataIfAny()?.items.noteSent;
  // The message waiting for the runner: New chat's first message, or anything
  // typed before the runner was ready. One sender across tabs, never twice,
  // and a failure waits for Retry.
  // The last queued message sent, as queued and as it went (chat/firstImages.ts firstMessageText), for its echo.
  const sentFirst = useRef<{ queued: string; shown: string } | null>(null);
  const sendQueued = useCallback(async (pid: string, ws: string, text: string, sendId?: string) => {
    // New session's effort, or one chosen while the message waited, where the chat takes one. Before the history has
    // said (a chat still setting up takes the send: takesSends), the pick goes, and the server drops it for a chat that
    // takes none (backend services/chatEffort.ts chatEffortForSend), at delivery too (Bugbot, Devin on #1976).
    const offered = effortInputRef.current || !chromeAnsweredRef.current;
    // Asks to wait for a chat that isn't up yet: the orchestrator holds it (chat/firstSend.ts).
    const sent = await sendQueuedMessage({ projectId: pid, workstream: ws, text, sendId, offered });
    // The queue echoes what it sent (the stand-in included); the echo shows what went. Dropped, it shows nothing.
    sentFirst.current = { queued: text.trim(), shown: sent.kind === 'sent' ? sent.typed : '' };
    // What its echo shows (Bugbot on #1976): what went, never the attachments-only stand-in.
    if (sent.kind === 'dropped') return { shown: '' };
    noteSent?.({ projectId: pid, workstream: ws });
    // Held while the chat comes up, or its box comes back: look again for it, as a send from the composer does.
    if (sent.answer.held && `${pid}|${ws}` === chatId) { void reloadProjects().catch(() => {}); void boxFeed.reload(); setPoll(n => n + 1); }
    // A turn that never started saved no pick: keep it pending (agent/chat-runner.js `notStarted`).
    if (sent.answer.notStarted !== true) {
      if (sent.picked && `${pid}|${ws}` === chatId) modelSent(sent.picked);
      if (effortInputRef.current && `${pid}|${ws}` === chatId) effortSent(sent.at);
    }
    if (!project.chatMember) activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
    return { shown: sent.typed };
  }, [project.name, project.instanceId, chatId, modelSent, effortSent, noteSent, reloadProjects]);

  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  // Whether the chat can take the queue's message now (the queue sends it, and it is held on the
  // orchestrator until the chat can take it). A stored transcript reads without
  // the box, which is not there to take the message: it stays queued until the box answers the
  // history itself, unless the history says a send is taken anyway (the owner's, which brings the box
  // back and is held until it is). A chat not up yet whose history says a send is taken (held on the
  // orchestrator until it is) takes the queue's message now too, so it never waits in this
  // browser alone. A restored transcript's readiness is not the box answering: the kept frames say
  // "running", so the runner is only ready once the history has (answered).
  const queueUp = ((sdkReadiness({ held, history, checkoutReady, queued: false }).runnerReady && answered) || continuation?.takesSends === true)
    && (!stored || continuation?.takesSends === true) && !opening;
  const { queued, echo, error: queueError, enqueue, retry: retryQueued } = useQueuedMessage({
    projectId: project.id,
    workstream,
    up: queueUp,
    // The gate only holds the queue when the orchestrator could not have taken the send: a refusal
    // that says a send is taken (takesSends, an offline agent's included) sends now, and the
    // orchestrator holds it for the chat (holdUntilReady).
    offline: loadError?.code === 'offline' && continuation?.takesSends !== true,
    send: sendQueued,
    raw: true,
  });
  // A message queued in this browser for a chat that isn't up (an offline one, or a stored chat whose
  // box hasn't answered): ask the history again every couple of seconds, so the message goes the
  // moment the chat answers. A stored chat that has already answered from the store polls nothing on
  // its own, so without this the message would wait for the person's next click.
  useEffect(() => {
    if (queued == null || queueUp) return;
    const t = setTimeout(() => setPoll(n => n + 1), HISTORY_POLL_MS);
    return () => clearTimeout(t);
  }, [queued, queueUp, poll]);
  // A switch to an existing chat loads its history, which is not setup: the
  // steps show only while the box or the project really is coming up. Once
  // they have shown here they stay until the runner answers, so a chat that
  // is set up in front of you never drops to the placeholder in between.
  // (ChatRoute keys this view by chat, so the latch is per chat.)
  const narrated = useRef(false);
  const { runnerReady, pollHistory, showSteps, loading } = sdkReadiness({
    held, history, checkoutReady, queued: queued != null, comingUp: comingUp || boxComingUp(box?.status) || narrated.current,
  });
  // The one readiness every send path uses: the runner's, once the box has
  // answered this open. A kept transcript draws `runnerReady` before the box
  // has, and a send must not act on that kept word (Bugbot, Cursor on #1974).
  const ready = runnerReady && answered;
  if (showSteps) narrated.current = true;
  // A first open's load holds the space of what the answer may add above and in the composer.
  const { reserve } = composerChrome({ live: liveChrome, remembered, loading });
  useEffect(() => {
    if (!pollHistory) return;
    const t = setTimeout(() => setPoll(n => n + 1), HISTORY_POLL_MS);
    return () => clearTimeout(t);
  }, [pollHistory, poll]);
  // A chat coming back on its box looks again until it has, and its held messages have gone in.
  const continuing = continuationPolls(continuation);
  useEffect(() => {
    if (!continuing) return;
    const t = setTimeout(() => setPoll(n => n + 1), CONTINUATION_POLL_MS);
    return () => clearTimeout(t);
  }, [continuing, poll]);

  // A stored chat's box that is down (chat/storedOpen.ts): opening it left the box alone, and
  // a send brings it back. Only the owner's box is in the list, so only they start it.
  const boxDown = stored && !recovery && boxIsDown(box);
  // The start goes once per ask, when the box can take it; the ask stands until the box answers the history.
  const dueBox = stored && !startSent.current && startDue(startAsked, box) ? box?.id ?? null : null;
  const chatNowId = useRef(chatId);
  chatNowId.current = chatId;
  useEffect(() => {
    if (!dueBox) return;
    const askedFor = chatId;
    startSent.current = true;
    setStartingBox(true);
    setStartLanded(false);
    // The API client has no timeout: a start that never answers must not hold the ask for the life of the view.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The box did not answer the start (no answer in ${START_WAIT_MS / 1000} s). Send again to try once more.`)), START_WAIT_MS);
    });
    Promise.race([instancesApi.start(dueBox), late])
      .then(async () => {
        // A reload that fails leaves the list as it was; the next poll catches up.
        try { await boxFeed.reload(); } catch { /* the feed's own poll */ }
        if (chatNowId.current === askedFor) setStartLanded(true);
      }, err => {
        if (chatNowId.current !== askedFor) return;
        startSent.current = false;
        setStartAsked(false);
        // The route's own words when it answered; else the no-answer timeout's, or the network's.
        const answered = (err as { response?: unknown } | null)?.response != null;
        setSendError(answered || !(err instanceof Error) ? errorOf(err, 'Could not start the box').text : err.message);
      })
      .finally(() => { clearTimeout(timer); if (chatNowId.current === askedFor) setStartingBox(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dueBox]);
  // A start that landed on a box that is down again (still stopped, failed, gone): let go and say so; the next send starts it again.
  const didNotTake = stored && startAsked ? startDidNotTake(startLanded, box) : null;
  useEffect(() => {
    if (!didNotTake) return;
    startSent.current = false;
    setStartAsked(false);
    setStartLanded(false);
    setSendError(didNotTake);
  }, [didNotTake]);
  // Until the box answers the history itself, look again: a box that is up
  // again shows its live chat, and a message queued for it goes in.
  const awaitingBox = stored && (startAsked || startingBox || boxComingUp(box?.status));
  useEffect(() => {
    if (!awaitingBox) return;
    const t = setTimeout(() => setPoll(n => n + 1), HISTORY_POLL_MS);
    return () => clearTimeout(t);
  }, [awaitingBox, poll]);

  const eta = useMemo(() => bootEstimateMinutes(boxes), [boxes]);
  // A stale stopped/hibernated snapshot still narrates "Box … is starting".
  const narratedBox = comingUp
    ? { name: box?.name || opts.boxName || reopenNav?.reopenBoxName || 'box', status: 'starting' as const, provisioningError: box?.provisioningError, claimedAt: box?.claimedAt }
    : box;
  // Runs on: Auto: a session opened on a parked box narrates its wake, and a failed one says why.
  const placementOn = useFlag(FLAGS.boxPlacement, false);
  const wakes = placementOn && project.setupStatus === 'pending';
  // The card names the chat's own agent: Devin or Cursor for their chats (a review chat's), else the model it runs
  // on: "Kimi" for a Fireworks chat, never "Claude" while it waits for its box (chat/composer.ts chatNoticeAgentName).
  const engineAgent = chatAgentOf(project, workstream);
  const agentName = chatNoticeAgentName(sessionModel, modelOptions, engineAgent);
  const steps = useMemo(() => setupSteps({
    // A new session waking its box isn't a reopen: its clone is still to come, so the step stays.
    box: wakes ? box : narratedBox, setupStatus: project.setupStatus, setupError: project.setupError, repo: !wakes && (restart || comingUp) ? null : repo, agentUp: runnerReady, etaMinutes: eta, wakes, agentName,
  }), [wakes, box, narratedBox, project.setupStatus, project.setupError, repo, restart, comingUp, runnerReady, eta, agentName]);
  // The wake the server asked for was refused: the session's Retry starts the box again, Start on a new box moves it.
  const wakeFailed = wakes && !!box?.wakeError && (box.status === 'stopped' || box.status === 'hibernated');

  // Starts with a first message New chat handed over, if any (chat/useHandedDraft.ts).
  const [draftText, setComposerText] = useComposerText(chatId);
  // Editing a queued message (the held list's pencil, heldMessages below): its contents come back into the
  // composer, and the queue pauses until the edit is saved or cancelled. The edit lives only in this view's
  // memory — the composer shows `heldEdit.text` in place of the chat's draft, and `setText` below writes it
  // there — so closing or reloading the tab mid-edit drops only the edit: the queue keeps the message, and
  // the draft store never holds the copy to send again on top of the one still queued.
  const heldEditNow = useRef<HeldEdit | null>(null);
  const [heldEdit, setHeldEdit] = useState<HeldEdit | null>(null);
  // The held list's trash (the row's delete confirmation): the queue stays paused while the dialog is open —
  // until it is accepted, cancelled, or this view goes away. Only this view's state, so closing the tab
  // lifts the pause and keeps the list.
  const [heldConfirm, setHeldConfirm] = useState<string | null>(null);
  // A queued bubble in the transcript (a message the box holds behind the turn, chat-queue-edit-v1) whose
  // delete is being confirmed: the same pause, held on the box by the lease while the dialog is open.
  const [queuedConfirm, setQueuedConfirm] = useState<{ key: string; sendId: string; preview: string } | null>(null);
  const text = heldEdit ? heldEdit.text : draftText;
  // What the composer holds now, set with it, so a caller that awaited a send reads what the send left (SdkComposer's quotes).
  const textNow = useRef(text);
  const setText = useCallback((next: string) => {
    textNow.current = next;
    if (heldEditNow.current) setHeldEdit(e => (e ? { ...e, text: next } : e));
    else setComposerText(next);
  }, [setComposerText]);
  heldEditNow.current = heldEdit;
  // The queue is paused while an edit or a delete confirmation is open: sendHeldNow (the turn-end auto-send,
  // the list's Send now, Enter on an empty composer) reads this ref, so a turn ending mid-edit sends nothing.
  // A queued bubble's edit or confirmation (chat-queue-edit-v1) pauses the box's own queue by the lease
  // (queueHold), and this browser's held list by the same flag.
  const heldPaused = heldEdit != null || heldConfirm != null || queuedConfirm != null;
  const heldPausedRef = useRef(false);
  heldPausedRef.current = heldPaused;
  const composer = useAutoGrow<HTMLTextAreaElement>(text);
  const dictation = useDictation({ text, setText, max: MAX_TEXT, chatKey: chatId });
  const [sendError, setSendError] = useState<string | null>(null);
  // The lease for a queued bubble's edit or confirmation (chat-queue-edit-v1): held on the box, renewed here
  // while it is open, released when it ends. A view that goes away takes the renewals with it, and the lease
  // runs out — the box's sweep lifts the pause and the queue starts again on its own. A drop under way holds
  // the renewals off (queueEditBusy) and the cleanup's release too: a release that left before the drop's own
  // could start the very message being deleted (Security Agent on #2618) — a view gone mid-drop leaves the
  // lease to expire instead, and the box lifts the pause on its own.
  const queueEditBusy = useRef(false);
  useEffect(() => {
    if (heldEdit?.boxSendId == null && queuedConfirm == null) return undefined;
    const renew = () => { if (!queueEditBusy.current) chatApi.queueHold(project.id, workstream, QUEUE_EDIT_LEASE_MS).catch(() => {}); };
    renew();
    const t = setInterval(renew, QUEUE_EDIT_RENEW_MS);
    return () => { clearInterval(t); if (!queueEditBusy.current) chatApi.queueHold(project.id, workstream, 0).catch(() => {}); };
  }, [project.id, workstream, heldEdit?.boxSendId, queuedConfirm != null]); // eslint-disable-line react-hooks/exhaustive-deps
  // A send wakes the box (#900), and so, behind box-wake-on-action-enabled, does the view's Start box: the
  // same ask, so the start, its wait and the history that brings the chat back are one path.
  const askStart = useCallback(() => { setSendError(null); setStartAsked(true); }, []);
  // The full UI's Claude has this session (history), or a send was refused for that (until a poll says it left).
  const [hold, setHold] = useState<HoldState>({ held: false, refused: false });
  const [reclaiming, setReclaiming] = useState(false);
  const reclaimingRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const sendingRef = useRef(false);
  // The context action on its way to the box (Clear, Compact, Resume).
  const [contextBusy, setContextBusy] = useState<ContextAction | null>(null);
  const contextBusyRef = useRef(false);
  // The context action while it is out, settled once its answer is folded in: a send waits for it (deliver).
  const contextPendingRef = useRef<Promise<void> | null>(null);
  // A compact the box took, until its turn shows (how many compacted dividers there were then).
  const [compactStarting, setCompactStarting] = useState<{ dividers: number } | null>(null);
  const chatRef = useRef(chat);
  chatRef.current = chat;
  useEffect(() => { setCompactStarting(null); contextBusyRef.current = false; setContextBusy(null); }, [chatId]);
  // Messages Stop took back before they went: shown as "Not sent" until sent or discarded.
  const [unsent, setUnsent] = useState<UnsentMessage[]>([]);
  // Images attached in the composer (chat/chatImageData.ts), sent with the next message.
  // Images of take-backs still on their way (below), whose room the composer keeps for them.
  const imagesComing = useRef(0);
  // Other files go to the chat's box as they are attached (backend services/chatFiles.ts). One for a box that
  // is asleep wakes it, its chip saying so, and goes once the box is up (the rule: the wait shows where it is).
  const filesOn = useFlag(FLAGS.chatFileAttachments, false);
  const toBox = useCallback((file: File, waiting: () => void) => waitForChatFile({
    // A chat still coming up is polled on its status, not by resending the file's bytes (Devin on #2837).
    ready: () => chatApi.turnStatus(project.id, workstream),
    put: () => chatApi.putFile(project.id, workstream, file),
    waiting: () => { waiting(); askStart(); },
    // The status route answers from a stored transcript while the box is offline, so the box's own live status is what
    // holds the bytes back until it can take them (Cursor on #2837). A chat member has no box in their feed: People's
    // boxStatus stands in.
    up: () => boxTakesFiles(boxFeed.getSnapshot().find(b => b.id === project.instanceId)?.status ?? extra.current.boxStatus),
    // A setup that failed or a box that is gone will not come up: fail the upload rather than retry (Cursor on #2837).
    never: () => chatNeverUpMessage(project.setupStatus, project.setupError, boxFeed.getSnapshot().find(b => b.id === project.instanceId)?.status ?? extra.current.boxStatus),
  }), [project.id, project.setupStatus, project.setupError, project.instanceId, workstream, askStart]);
  // In a chat that belongs to a space, the same files go to that space instead, uploaded under the person's own
  // session; where it can't take one, the box keeps it, and its chip says so (chat/chatSpaceFiles.ts).
  const { spaces: mySpaces, index: spaceIndex } = useSharedChatSpaces();
  const wsRow = project.workstreams.find(w => w.name === workstream);
  const homeSpace = wsRow ? chatHomeSpace({ instanceId: project.instanceId ?? null, spaceId: wsRow.spaceId, spaceFixed: wsRow.spaceFixedAt != null }, mySpaces, spaceIndex) : null;
  const homeSpaceView = homeSpace ? mySpaces.find(sp => sp.name === homeSpace) ?? null : null;
  const homeSpaceLoaded = useWhenSpacesLoaded(homeSpaceView, `${project.id}/${workstream}`);
  // The agent fetches a space file with `termag space get` from the chat's box, so the space has to be one a live grant
  // gives that box (chat/chatSpaces.ts boxHasLiveGrant). The box list is asked afresh at upload time; if that fails, the box keeps the file.
  const boxId = project.instanceId ?? null;
  const boxReaches = useCallback(async (space: string): Promise<boolean> => {
    if (!boxId) return false;
    try {
      return boxHasLiveGrant(space, await spacesApi.boxes(space), boxId);
    } catch {
      return false;
    }
  }, [boxId]);
  const upload = useCallback<BoxFileUpload>((file, waiting, progress) => keepChatFile(file, waiting, p => progress?.(p), {
    space: homeSpaceLoaded(), boxReaches, current: name => spacesApi.get(name).then(r => r.space), workstreamId: wsRow?.id ?? workstream,
    toSpace: uploadSpaceFile, toBox: fileOffer.fileInput ? toBox : undefined,
    origin: window.location.origin, base: import.meta.env.BASE_URL ?? '/',
  }), [homeSpaceLoaded, boxReaches, wsRow?.id, workstream, toBox, fileOffer.fileInput]);
  const canUploadFiles = filesOn && !askChat && (fileOffer.fileInput || homeSpaceView != null) && chatModelTakesFiles(model);
  const attachments = useComposerAttachments({
    pdfs: pdfInput, coming: imagesComing,
    upload: canUploadFiles ? upload : undefined,
    uploadRefusal: filesOn ? fileOffer.fileRefusal : undefined,
    preferUploads: isCodexModel(model),
    ...(!takesModelImages ? { noImages: 'This model takes no images; pictures need a model with image support' }
      : !boxAttachments && canUploadFiles ? { noImages: 'This box needs an update to attach images directly' } : {}),
  });
  const { images, setImages, files, setFiles, boxFiles, setBoxFiles, uploading, note: imageNote, setNote: setImageNote, dragging, setDragging, imagesRef, attach } = attachments;
  useEffect(() => {
    const draftError = (location.state as { draftError?: unknown } | null)?.draftError;
    setSendError(typeof draftError === 'string' ? draftError : null);
    setUnsent([]); setImageNote(null); setDragging(false); setHold({ held: false, refused: false });
    // An edit of a queued message, and a delete's confirmation, belong to the chat they were begun in:
    // leaving the chat ends both, without restoring what this composer held there (its draft never held
    // the edit), and the queue lifts the pause with them.
    const wasEdit = heldEditNow.current;
    heldEditNow.current = null;
    setHeldEdit(null);
    setHeldConfirm(null);
    setQueuedConfirm(null);
    // New session's images whose text this browser would not queue come with its draft, into the composer (chat/firstImages.ts).
    const key = queueKey(project.id, workstream);
    const handed = readQueued(browserStore(), key) == null ? firstImages(browserStore(), key).images : [];
    if (handed.length) releaseFirstImages(browserStore(), key);
    setImages(handed);
    // A draft handed over the same way (New session's, which this browser would not queue) carries its text
    // files folded into it (chat/chatTextFiles.ts): they go back into the composer as files.
    const draft = splitTextFiles(wasEdit ? wasEdit.saved.text : text);
    setFiles(draft.files.length ? heldTextFiles(draft.files, `draft-${chatId}`) : []);
    setBoxFiles(draft.boxFiles ? heldBoxFiles(draft.boxFiles, `draft-${chatId}`) : []);
    if (draft.files.length || draft.boxFiles) setText(draft.text);
  }, [chatId]);

  // Sends one message. A failure puts it back where it came from: the
  // composer, or the "Not sent" list. Sending always follows the transcript
  // to the bottom, where the message shows. Nothing goes out while Open in
  // full UI is handing the session to the pane. True once it went (or is
  // queued for when Claude is ready), for a generative-UI answer to lock on.
  // Text files (chat/chatTextFiles.ts) go in the message's text, after what was typed.
  // Other files, kept on the box, go as the path each was kept at; a message waits for one still on its way.
  // `held`: Queue's held messages (sendHeldNow), their text decorated when they were held, so sent as it is.
  // `askedSendId`: the send's own id, for a message its sender follows (a page comment batch's, FileChat.tsx sendBatch); a send without one takes a fresh id below (chat-queue-edit-v1).
  // `aside`: a message from outside this chat's composer (a side panel's comments), which leaves the composer's
  // text and attachments alone whether it goes or not.
  const deliver = useCallback(async (raw: string, from: 'composer' | 'unsent' | 'retry' | 'held' | 'goal' | 'aside', attached: PreparedImage[] = [], textFiles: TextFile[] = [], onBox: BoxFile[] = [], queueOnly = false, askedSendId?: string): Promise<boolean> => {
    // An aside send's refusal or failure is its sender's to say (a side panel's own line): this composer's line stays as
    // it is, neither set nor cleared (Bugbot, #2805).
    const say = from === 'aside' ? () => {} : setSendError;
    const typed = raw.trim();
    const pendingFile = onBox.find(f => !f.path);
    if (pendingFile) { say(`${pendingFile.name} is still on its way to ${pendingFile.space ?? 'the box'}: send once its chip says it is there`); return false; }
    const kept = onBox.map(f => ({ path: f.path!, size: f.size, space: f.space, url: f.url }));
    const message = withTextFiles(from === 'held' ? typed : decorated(typed, attached.length > 0 || textFiles.length > 0 || kept.length > 0), textFiles, kept);
    if ((!message && !attached.length) || sendingRef.current || openingRef.current || reclaimingRef.current || recovery) return false;
    const tooLong = messageTooLong(message);
    if (tooLong) { say(tooLong); return false; }
    if (from === 'composer') recordTypedChatCommand(typed, 'sdk');
    // A stored chat whose box is down: the send starts the box, and the message
    // waits for it in the queue as it would for a runner not ready yet. Unless
    // the backend holds the send itself and brings the box back.
    const forBox = boxDown && continuation?.takesSends !== true;
    if (forBox) askStart();
    if (!ready || forBox) {
      // A send with its own id (a page comment batch's) never joins the pre-ready queue, which sends without one: it is
      // refused, so its sender takes the batch's marks back (FileChat.tsx sendBatch refuses it before this, too).
      if (askedSendId) { say(`Send this again once ${agentName} is ready.`); return false; }
      // The pre-ready queue holds text in this browser's storage; images wait in the composer.
      if (attached.length) { say(`Images can be sent once ${agentName} is ready`); return false; }
      // Without box-wake-on-action-enabled only main takes the queue: the text stays in the composer for when the box is up.
      if (forBox && !takesQueue) { say(`Starting the box. Send this again once ${agentName} is ready.`); return false; }
      // It joins the message already waiting, and the two go as one: never with files, and within one message's length.
      const joinRefusal = queued ? goalJoinRefusal(queued, message, agentName) : null;
      if (joinRefusal) { say(joinRefusal); return false; }
      if (enqueue(message)) { if (from === 'composer') { setText(''); setFiles([]); setBoxFiles([]); } extra.current.onSend?.({ phase: 'queued', message }); return true; }
      say(`This browser would not hold the message until ${agentName} is ready. Send it again once it is.`);
      return false;
    }
    sendingRef.current = true;
    say(null);
    // A Clear, Compact or Resume still on its way decides which session this
    // message goes into: a send that beat a Resume would start a new session,
    // and the box would then refuse the Resume (resume-gone). Wait for it
    // before the bubble goes in, so it lands after the divider the action
    // draws (and a message after a clear takes Resume off the table). The
    // composer empties at once, so the message is seen to go.
    const pendingContext = contextPendingRef.current;
    if (pendingContext) {
      if (from === 'composer') { setText(''); setImages([]); setFiles([]); setBoxFiles([]); setImageNote(null); }
      await pendingContext;
    }
    jumpToBottom();
    const pendingKey = `pending:${attached.length ? attached[0].id : 'text'}:${Date.now()}`;
    // Every send carries its own id (chat-send-ids.js): the box answers a repeat with the first send's answer, and
    // while it holds the message as the next turn, the history names it by the id — the bubble's edit and delete
    // address it by the same one (chat-queue-edit-v1). A caller's own (the page comment batch's) is the id the
    // orchestrator settles that batch by, so it stands in for a fresh one.
    const sendId = askedSendId ?? newBrowserSendId();
    // Counted before it goes: a turn-start can arrive before the send's answer does.
    const occurrence = countSent(chatNow.current, message) + 1;
    extra.current.onSend?.({ phase: 'sending', message, occurrence });
    setChat(s => addPending(s, message, attached.map(pendingImage), pendingKey, sendMode ? 'sending' : undefined, sendId));
    if (from === 'composer') { setText(''); setImages([]); setFiles([]); setBoxFiles([]); setImageNote(null); }
    const picked = from === 'goal' ? undefined : modelPick;
    const at = effort;
    try {
      // What the turn runs on (the pick, or the chat's own model), so a
      // Fireworks turn's GIF and WebP attachments go re-encoded (chat/chatImageData.ts).
      const sendImages = await adaptImagesForBackend(attached, chatModelWire(picked ?? model ?? '').backend);
      const draft = [project.id, workstream, message, sendImages.map(sentImage), picked] as const;
      const chosenEffort = effortArgs(effortInput, at);
      const chosenEffortWire = chosenEffort.length ? chosenEffort[0] : undefined;
      const sentAnswer = await chatApi.send(...draft, chosenEffortWire, sendId, queueOnly ? { delivery: 'queue' } : {});
      // A send from beside the chat (a side panel's, CommentsCard.tsx useBesideChatHandle) that the box says never
      // started didn't reach the agent: its bubble goes and its sender keeps what it sent, as a failed send's does, and
      // as a send to another session does (useSessionCommentsChat) (Devin, #2811).
      if (from === 'aside' && sentAnswer.notStarted === true) {
        setChat(s => {
          const i = s.items.findIndex(it => it.key === pendingKey);
          return i >= 0 ? { ...s, items: [...s.items.slice(0, i), ...s.items.slice(i + 1)] } : s;
        });
        extra.current.onSend?.({ phase: 'unsent', error: `${agentName} didn't start on it`, typed: '', images: 0 });
        return false;
      }
      // Held: this send is starting the box, or a new one. The project may have moved.
      if (sentAnswer.held) { void reloadProjects().catch(() => {}); void boxFeed.reload(); setPoll(n => n + 1); }
      // Steered into the running turn: say so on its bubble rather than "queued".
      if ((sendMode || codexSteer) && sentAnswer.live === true) setChat(s => markPendingLive(s, pendingKey));
      else if (sentAnswer.queued === true) setChat(s => markPendingLive(s, pendingKey, 'queued', sendId));
      noteSent?.({ projectId: project.id, workstream });
      // A turn that never started saved no model or effort pick (backend turnNeverStarted): keep the pending choice
      // rather than clearing it on a send the server did not take (agent/chat-runner.js `notStarted`).
      if (sentAnswer.notStarted !== true) {
        if (picked) modelSent(picked);
        if (effortInput) effortSent(at);
      }
      if (!project.chatMember) activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
      extra.current.onSend?.({ phase: 'sent' });
      return true;
    } catch (err) {
      setChat(s => {
        // The bubble this send added; without images, any pending one with its text, as before.
        const i = attached.length ? s.items.findIndex(it => it.key === pendingKey)
          : s.items.findIndex(it => it.kind === 'user' && it.pending && it.text === message);
        return i >= 0 ? { ...s, items: [...s.items.slice(0, i), ...s.items.slice(i + 1)] } : s;
      });
      const e = errorOf(err, 'Send failed');
      // The box's agent is offline: the message joins this browser's queue instead of bouncing back
      // into the composer, shown as queued. Its send (useQueuedMessage's) asks to wait for the chat
      // (holdUntilReady), so the orchestrator holds it and delivers it once the agent is back
      //. The queue holds text only, so a message with images comes back as it
      // did; so does a queue-only send (Queue behind a running turn), whose
      // queue-versus-live identity the pre-ready queue would lose on its way back in. And one that
      // cannot join what is already queued (a goal on either side, files, length) bounces with why,
      // as a pre-ready send does.
      const offlineQueue = e.code === 'offline' && from === 'composer' && !attached.length && !queueOnly;
      const joinRefusal = offlineQueue && queued ? goalJoinRefusal(queued, message, agentName) : null;
      if (offlineQueue && !joinRefusal && enqueue(message)) {
        extra.current.onSend?.({ phase: 'queued', message });
        return true;
      }
      // What was typed, so a view whose composer is gone by now can put it back (the file view, chat/fileStrip.ts).
      extra.current.onSend?.({ phase: 'unsent', error: e.text, typed: from === 'composer' ? typed : '', images: from === 'composer' ? attached.length : 0 });
      if (from === 'composer' && extra.current.keepsFailed?.() !== false) { setText(typed); setImages(attached); setFiles(textFiles); setBoxFiles(onBox); }
      if (from === 'unsent') setUnsent(u => [...u, unsentFromAttached(message, attached)]);
      // The join refusal is the reason this send could not queue; any other failure says itself, and
      // a terminal hold keeps its mark (the composer's note would hide it).
      if (offlineQueue && joinRefusal) say(joinRefusal);
      // A terminal hold is the chat's, whoever sent: it stays marked for an aside send too.
      else if (refusalFromSend(e.code)) setHold(h => ({ ...h, refused: true }));
      else say(e.text);
      return false;
    } finally {
      sendingRef.current = false;
    }
  }, [ready, history, enqueue, queued, setText, jumpToBottom, project.id, project.name, project.instanceId, workstream, recovery, modelPick, modelSent, effort, effortInput, effortSent, noteSent, boxDown, continuation, askStart, sendMode, codexSteer, takesQueue]);
  // Leave unsupported attachments in the draft so the person can remove them or switch models before sending.
  const attachmentRefusal = (attached: readonly PreparedImage[], textFiles: readonly TextFile[], onBox: readonly BoxFile[]) =>
    chatAttachmentsRefusal(model, { images: attached, files: textFiles, boxFiles: onBox }, modelOptions)
    ?? (isCodexModel(model) && !historyCodexImages && attached.length > 0 ? "This box can't give GPT models images yet: remove them, or pick a Claude model" : null);
  const attachmentsHeld = attachmentRefusal(images, files, boxFiles);
  // Enter goes the person's way (sendNow below).
  const codexWorking = codexSteer && isCodexModel(model) && chat.running;
  // `composed`: the message to send in place of the composer's text, when the composer built it (its quote-replies,
  // chat/quoteReply.ts composeQuoted, which already hold that text); it empties the composer as the text would.
  // `sendId`: a page comment batch's id (FileChat.tsx sendBatch). It goes as a message of its own, never steered or
  // held with others, so the orchestrator follows it to its turn by that id (backend sentSettle.ts).
  const send = async (mode?: SendMode, composed?: string, sendId?: string) => {
    dictation.detach();
    // While a queued message's edit is in the composer, sending saves the edit back into the queue and
    // unpauses it (the held list's pencil, and the transcript bubble's): nothing goes to the chat until
    // the edit is done. A bubble's replace is text-only and goes first, before the composer's own
    // attachment refusals — the draft's chips are not the queued message's, and `restore` gives them
    // back as they were (Bugbot on #2618).
    if (heldEditNow.current?.boxSendId != null) return await updateHeldEdit(composed ?? text);
    if (attachmentsHeld) return false;
    if (heldEditNow.current) return await updateHeldEdit(composed ?? text);
    const body = composed ?? text;
    if (sendId) return deliver(body, 'composer', images, files, boxFiles, false, sendId);
    if (chat.goalControls && /^\/goal(?:\s|$)/.test(body.trim())) {
      // A goal is its own message: attached text would become part of the objective, and a long file would make
      // even a short goal refused (Devin, #2205).
      if (images.length || files.length || boxFiles.length) {
        setSendError('A goal can’t carry attachments. Send the goal on its own, then the files in another message.');
        return false;
      }
      // A goal typed into a running turn takes the queue choice too, so Queue waits for its own turn instead of
      // editing the running goal (Devin, #2205).
      if (codexWorking) {
        const queueOnly = (mode ?? sendMode) === 'queue' || !chat.liveTurn || !sendsLive || !!chat.stopRequested || !!chat.compacting;
        return deliver(body, 'composer', [], [], [], queueOnly);
      }
      return sendMode ? sendNow(body) : deliver(body, 'composer');
    }
    // An image with no caption is a draft too (chat-codex-images-v1): it queues or steers as a captioned one does.
    // Nothing typed and nothing attached stays the empty composer's: Enter sends what was held.
    if (codexWorking && (body.trim() || images.length > 0)) {
      const queueOnly = (mode ?? sendMode) === 'queue' || !chat.liveTurn || !sendsLive || !!chat.stopRequested || !!chat.compacting;
      return deliver(body, 'composer', images, files, boxFiles, queueOnly);
    }
    return sendMode ? sendNow(body) : deliver(body, 'composer', images, files, boxFiles);
  };
  // A message with its own id (a page comment batch's) from outside this composer: a side panel's (pageComments/sendBatch.ts
  // CommentsChat). Text only, never steered or held with others, and the composer's draft is left as it is.
  const sendAside = (body: string, sendId: string) => deliver(body, 'aside', [], [], [], false, sendId);
  // A held message the box refused comes back to its sender's composer, text and images, with why (#971).
  // The first of their tabs to ask takes it off the orchestrator, once; the others see it gone.
  const takenBack = useRef(new Set<string>());
  textNow.current = text;
  // A take-back whose images won't fit the composer (MAX_CHAT_IMAGES, counting imagesComing) waits
  // on the orchestrator, shown with why, until there is room, rather than coming back without them.
  useEffect(() => {
    for (const m of continuation?.held ?? []) {
      if (!m.error || !m.mine || takenBack.current.has(m.id) || takingBack.has(m.id)) continue;
      // While a queued edit is open the message stays on the orchestrator — that copy is the durable
      // one, and taking it now would leave it only in memory (or in a store that keeps no attachment
      // bytes). It comes back to the composer when the edit is done; the effect reruns on its end.
      if (heldEditNow.current != null) continue;
      const count = m.images?.length ?? 0;
      if (count > 0 && imagesRef.current.length + imagesComing.current + count > MAX_CHAT_IMAGES) continue;
      takenBack.current.add(m.id);
      takingBack.add(m.id);
      imagesComing.current += count;
      const forChat = chatId;
      chatApi.takeHeld(project.id, workstream, m.id).finally(() => { imagesComing.current -= count; takingBack.delete(m.id); }).then(back => {
        // Into the page's store, not this view: whichever view shows the chat next applies it (below).
        takenBackFor.set(forChat, [...(takenBackFor.get(forChat) ?? []), { id: m.id, ...back }]);
        takenBackListeners.forEach(l => l());
      }, err => {
        // 404: another tab took it back. Anything else (the network, a 5xx): ask again on the next look.
        if ((err as { response?: { status?: number } } | null)?.response?.status === 404) return;
        takenBack.current.delete(m.id);
        setTimeout(() => setPoll(n => n + 1), CONTINUATION_POLL_MS);
      });
    }
  }, [continuation, project.id, workstream, chatId, images.length, heldEdit == null]); // eslint-disable-line react-hooks/exhaustive-deps
  // What was taken back for this chat goes into its composer: now, or when the chat shows again.
  const [takeBackTick, setTakeBackTick] = useState(0);
  useEffect(() => {
    const l = () => setTakeBackTick(n => n + 1);
    takenBackListeners.add(l);
    return () => { takenBackListeners.delete(l); };
  }, []);
  useEffect(() => {
    const list = takenBackFor.get(chatId);
    if (!list?.length) return;
    // An edit still open holds the composer, and its buffer is not where a recovery goes: it waits here
    // until the edit is done and goes in then. In memory, since its server copy left when the take was
    // made — the durability gate is the collection above, which leaves refused messages on the
    // orchestrator while an edit is open.
    if (heldEditNow.current != null) return;
    takenBackFor.delete(chatId);
    for (const back of list) {
      // Several can come back at once: each joins what the ones before it left, not the last render's text.
      // Its text files go back into the composer as files (chat/chatTextFiles.ts).
      const split = splitTextFiles(back.text);
      const edit = heldEditNow.current;
      const imgs = back.images.map((i, n) => ({
        id: `held-${back.id}-${n}`, mediaType: i.mediaType, data: i.data, src: `data:${i.mediaType};base64,${i.data}`, name: 'image',
      }));
      const fileChips = split.files.length ? heldTextFiles(split.files, `held-${back.id}`) : [];
      const boxChips = split.boxFiles ? heldBoxFiles(split.boxFiles!, `held-${back.id}`) : [];
      const joined = [textNow.current.trim(), split.text.trim()].filter(Boolean).join('\n\n');
      textNow.current = joined;
      setText(joined);
      if (fileChips.length) setFiles(prev => [...prev, ...fileChips]);
      if (boxChips) setBoxFiles(prev => [...prev, ...boxChips]);
      setImages(prev => [...prev, ...imgs]);
      setSendError(`Not sent: ${back.error}`);
    }
    setPoll(n => n + 1);
  }, [takeBackTick, chatId, setText, heldEdit == null]); // eslint-disable-line react-hooks/exhaustive-deps

  // The context popover's actions (POST …/chat/context), with no confirm.
  // Clear and Resume answer with what changed, and this view folds it in at
  // once; the box's own frame does the same in every other open view, and is
  // the same divider here. Compact is a turn: its events arrive as any turn's do.
  const runContextAction = useCallback(async (action: ContextAction) => {
    if (contextBusyRef.current || sendingRef.current || recovery) return;
    recordChatAction(action);
    contextBusyRef.current = true;
    setContextBusy(action);
    setSendError(null);
    // A compact is a turn: its answer comes before its turn-start frame, and
    // until that frame the chat looks idle. Stay busy until the turn is seen.
    let compacting = false;
    // What a send waits on (deliver): settled only once this action's answer is
    // folded in (the divider drawn), so the send's bubble goes in after it.
    let settle = () => {};
    const applied = new Promise<void>(resolve => { settle = resolve; });
    contextPendingRef.current = applied;
    try {
      const r = await chatApi.context(project.id, workstream, action);
      compacting = action === 'compact' && r.compacting === true;
      if (action === 'clear' && r.reset && r.at) setChat(s => applyEvent(s, { type: 'context-cleared', at: r.at }));
      if (action === 'resume' && r.resumed) setChat(s => applyEvent(s, { type: 'context-resumed', at: r.at, resumedAt: r.resumedAt, sessionId: r.sessionId }));
      jumpToBottom();
    } catch (err) {
      const e = errorOf(err, action === 'compact' ? 'Could not compact the context' : action === 'resume' ? 'Could not resume the previous context' : 'Could not clear the context');
      if (refusalFromSend(e.code)) setHold(h => ({ ...h, refused: true }));
      else setSendError(e.text);
    } finally {
      if (contextPendingRef.current === applied) contextPendingRef.current = null;
      settle();
      if (compacting) setCompactStarting({ dividers: compactedDividers(chatRef.current.items) });
      else {
        contextBusyRef.current = false;
        setContextBusy(null);
      }
    }
  }, [project.id, workstream, recovery, jumpToBottom]);

  // Hand off: the write turn is the box's; its turn-start draws the divider, and its end the clear.
  // As a compact (runContextAction): the context is busy from the click until the write turn is seen, since its answer
  // comes before its turn-start frame and until then the chat looks idle; a send meanwhile waits for the answer
  // (contextPendingRef), then queues behind the turn on the box (Bugbot, #2323).
  const startHandoff = useCallback(async ({ mode = 'clear', note, model = null, effort = null }: { mode?: 'clear' | 'restart'; note: string; model?: ChatModelId | null; effort?: ChatEffortWire | null }) => {
    if (contextBusyRef.current || sendingRef.current || recovery) return;
    recordChatAction('handoff');
    contextBusyRef.current = true;
    setHandoffBusy(true);
    setHandoffError(null);
    let settle = () => {};
    const applied = new Promise<void>(resolve => { settle = resolve; });
    contextPendingRef.current = applied;
    let started = false;
    try {
      const r = await chatApi.handoff(project.id, workstream, { mode, ...(note.trim() ? { note: note.trim() } : {}), ...(mode === 'restart' ? { model, effort } : {}) });
      setHandoffOpen(false);
      if (r.completed) {
        setPoll(n => n + 1);
      } else {
        started = true;
        setHandoffStarting({ id: r.handoff });
      }
      jumpToBottom();
      // A Restart opens its new session at once (the rule: the transition, never a wait on a button); it says it
      // waits for the handoff until its first turn comes.
      // The sidebar learns of the new session now, as other new-session paths make it (Bugbot, #2340).
      if (mode === 'restart' && r.workstream) {
        // The effort picked goes with the new session's first message, as New session's does: that one's composer sends
        // it (the box sends nothing for the owner there, Security Agent #2339).
        // Written whatever it is: Default clears a pick an earlier session of that name left (Bugbot, #2340). And its model,
        // as New session writes both, so no leftover pick of that name sends Continue on another (Bugbot, #2340).
        writeEffortPick(`${project.id}|${r.workstream}`, effort ?? 'default');
        writeModelPick(`${project.id}|${r.workstream}`, model);
        void reloadProjects().catch(() => {});
        navigate(chatHref(project.id, r.workstream));
      }
    } catch (err) {
      const e = errorOf(err, 'Could not start the handoff');
      if (refusalFromSend(e.code)) setHold(h => ({ ...h, refused: true }));
      setHandoffError(e.text);
    } finally {
      if (contextPendingRef.current === applied) contextPendingRef.current = null;
      settle();
      if (!started) {
        contextBusyRef.current = false;
        setHandoffBusy(false);
      }
    }
  }, [project.id, workstream, recovery, jumpToBottom, navigate, reloadProjects]);

  // A Restart's continuation waiting for its handoff: the box writes it to this chat's history, not as an event it folds,
  // so ask again every few seconds until it's there or failed (Devin, #2340). Its turn's events refetch anyway.
  // Only before its first turn: one with turns has nothing more to wait for, whatever its records say.
  const awaitingHandoff = Boolean(handoffPeers.continues) && !handoffPeers.handoffFrom && !chat.items.length;
  useEffect(() => {
    if (!awaitingHandoff) return;
    const t = setInterval(() => setPoll(n => n + 1), 4000);
    return () => clearInterval(t);
  }, [awaitingHandoff]);

  // The write turn has been seen (it runs, or its request is in the transcript): let go of the busy state, as a
  // compact's does. If no frame comes (a dropped socket), let go after a while and ask the box.
  useEffect(() => {
    if (!handoffStarting) return;
    const seen = chat.running || chat.items.some(it => it.kind === 'user' && handoffRequestOf(it.text)?.id === handoffStarting.id);
    const done = () => { setHandoffStarting(null); contextBusyRef.current = false; setHandoffBusy(false); };
    if (seen) { done(); return; }
    const t = setTimeout(() => { done(); setPoll(n => n + 1); }, COMPACT_START_MS);
    return () => clearTimeout(t);
  }, [handoffStarting, chat.running, chat.items]);

  // The compact's turn has been seen (it runs, or it already left its divider):
  // let go of the busy state; Claude running keeps the buttons disabled from here.
  // If no frame comes (a dropped socket), let go after a while and ask the box.
  useEffect(() => {
    if (!compactStarting) return;
    if (chat.running || compactedDividers(chat.items) > compactStarting.dividers) {
      setCompactStarting(null);
      contextBusyRef.current = false;
      setContextBusy(null);
      return;
    }
    const t = setTimeout(() => {
      setCompactStarting(null);
      contextBusyRef.current = false;
      setContextBusy(null);
      setPoll(n => n + 1);
    }, COMPACT_START_MS);
    return () => clearTimeout(t);
  }, [compactStarting, chat.running, chat.items]);

  // The full UI's Claude has the session. Exit it when it is really there, or
  // clear a stale hold, then send what is in the composer (images included).
  // Nothing is typed when the pane is already a shell.
  // `composed`: the composer's quote-replies with its text (as send's).
  // `keepDraft`: bring the session back and send nothing, leaving the composer as it is (a people-only draft, which is
  // never the agent's: Devin, #2800).
  const returnToChat = async (composed?: string, opts: { keepDraft?: boolean } = {}) => {
    if (reclaimingRef.current || openingRef.current || recovery) return;
    dictation.detach();
    // While a queued edit is open the composer holds the queued message's body and attachments, not a
    // message to send along: returning brings the session back and sends nothing (Devin on #2612).
    const editing = heldEditNow.current != null || opts.keepDraft === true;
    const typed = editing ? '' : (composed ?? text).trim();
    const attached = editing ? [] : images;
    const textFiles = editing ? [] : files;
    const onBox = editing ? [] : boxFiles;
    const pendingFile = onBox.find(f => !f.path);
    if (pendingFile) { setSendError(`${pendingFile.name} is still on its way to ${pendingFile.space ?? 'the box'}: send once its chip says it is there`); return; }
    // A model that takes none of these attachments holds the send in the composer (chatAttachmentsRefusal): returning to
    // the chat must not fold text files into the message or close Lab only for the send to refuse the images.
    const refused = chatAttachmentsRefusal(model, { images: attached, files: textFiles, boxFiles: onBox }, modelOptions);
    if (refused) { setSendError(refused); return; }
    const message = withTextFiles(decorated(typed, attached.length > 0 || textFiles.length > 0 || onBox.length > 0), textFiles, onBox.map(f => ({ path: f.path!, size: f.size, space: f.space, url: f.url })));
    const drafting = Boolean(message || attached.length);
    const tooLong = drafting ? messageTooLong(message) : null;
    if (tooLong) { setSendError(tooLong); return; }
    reclaimingRef.current = true;
    setReclaiming(true);
    setSendError(null);
    const pendingKey = `pending:${attached.length ? attached[0].id : 'text'}:${Date.now()}`;
    const occurrence = countSent(chatNow.current, message) + 1;
    if (drafting) {
      extra.current.onSend?.({ phase: 'sending', message, occurrence });
      setChat(s => addPending(s, message, attached.map(pendingImage), pendingKey));
      setText('');
      setImages([]);
      setFiles([]);
      setBoxFiles([]);
      setImageNote(null);
      jumpToBottom();
    }
    const restore = (why = 'Lab still has this session') => {
      if (!drafting) return;
      extra.current.onSend?.({ phase: 'unsent', error: why, typed, images: attached.length });
      setChat(s => {
        const i = attached.length ? s.items.findIndex(it => it.key === pendingKey)
          : s.items.findIndex(it => it.kind === 'user' && it.pending && it.text === message);
        return i >= 0 ? { ...s, items: [...s.items.slice(0, i), ...s.items.slice(i + 1)] } : s;
      });
      if (extra.current.keepsFailed?.() !== false) {
        setText(typed);
        setImages(attached);
        setFiles(textFiles);
        setBoxFiles(onBox);
      }
    };
    try {
      const picked = drafting ? modelPick : null;
      // The turn's backend decides the images' format, as deliver's does: a
      // Fireworks turn gets its GIF and WebP re-encoded, while the originals
      // stay in the composer for a refusal's restore.
      const sendImages = await adaptImagesForBackend(attached, chatModelWire(picked ?? model ?? '').backend);
      const res = await chatApi.reclaim(project.id, workstream, message, sendImages.map(sentImage), picked, ...effortArgs(drafting && effortInput, effort));
      if (!res.reclaimed) {
        restore();
        setHold({ held: true, refused: true });
        return;
      }
      setHold({ held: false, refused: false });
      if (res.sent) {
        noteSent?.({ projectId: project.id, workstream });
        // A turn that never started saved no pick: keep it pending (agent/chat-runner.js `notStarted`).
        if (res.notStarted !== true) {
          if (picked) modelSent(picked);
          if (effortInput) effortSent(effort);
        }
        if (!project.chatMember) activityApi.heartbeat(project.name, project.instanceId ?? null).catch(() => {});
        if (drafting) extra.current.onSend?.({ phase: 'sent' });
      } else restore();
    } catch (err) {
      const e = errorOf(err, 'Could not return this chat');
      restore(e.text);
      if (refusalFromSend(e.code)) setHold({ held: true, refused: true });
      else setSendError(e.text);
    } finally {
      reclaimingRef.current = false;
      setReclaiming(false);
    }
  };

  // The rows as they are now, and whether one's images are being read back: Discard or another Send in that wait
  // must not let the first go out twice, or lose a second row to a send that bails.
  const unsentRef = useRef(unsent);
  unsentRef.current = unsent;
  const rereadingRef = useRef(false);
  const sendUnsent = async (i: number) => {
    const row = unsent[i];
    if (!row || rereadingRef.current) return;
    if (sendingRef.current || openingRef.current || reclaimingRef.current || recovery) return;
    // Its images go again, from the box (they were kept there), before the row comes down: one that can't be read stays.
    if (row.images.length && !ready) { setSendError(`Images can be sent once ${agentName} is ready`); return; }
    let attached: PreparedImage[] = [];
    if (row.images.length) {
      rereadingRef.current = true;
      try { attached = await unsentImages(project.id, workstream, row); }
      catch (err) { setSendError(err instanceof Error ? err.message : 'Could not read the images again'); return; }
      finally { rereadingRef.current = false; }
      // Discarded, or a send began, while they were read: nothing goes out.
      if (!unsentRef.current.includes(row) || sendingRef.current || openingRef.current || reclaimingRef.current) return;
    }
    setUnsent(u => u.filter(m => m !== row));
    void deliver(row.text, 'unsent', attached);
  };

  // Trust waits for the history's answer, as the model picker does: on a switch
  // back the note is the kept one, and an answer still out would overwrite a
  // trust given meanwhile with the untrusted state it read before.
  // A session kept read only on its own (trust.sessionReadOnly) asks about itself, so the answer keeps its ceiling:
  // trusting the project is a separate step from giving the session full access (trustSession).
  const trustRepo = () => {
    if (liveChrome == null) return;
    setTrusting(true);
    chatApi.trust(project.id, trust?.sessionReadOnly ? { workstream } : undefined)
      // Full access also opens goals: ask the history again so goalControls catches up, rather than
      // leaving /goal shut until the next poll (Devin, #2205).
      .then(r => { setTrust(r.trust); setPoll(n => n + 1); })
      .catch(err => setSendError(errorOf(err, `Could not trust the ${trustNoun}`).text))
      .finally(() => setTrusting(false));
  };
  // Lifts only this session's own Read only, leaving the project's trust as it is.
  const trustSession = () => {
    if (liveChrome == null) return;
    setTrusting(true);
    chatApi.trust(project.id, { workstream, scope: 'session' })
      .then(r => { setTrust(r.trust); setPoll(n => n + 1); })
      .catch(err => setSendError(errorOf(err, 'Could not give this session full access').text))
      .finally(() => setTrusting(false));
  };

  // Stop also drops what was queued behind the turn: those bubbles come down
  // (the box's queue-dropped event does the same for every open view) and
  // come back as "Not sent" bubbles with Send and Discard. They never go back
  // into the composer, where the next message would be glued onto them.
  const stop = useCallback((scope: 'turn' | 'all' = 'all'): Promise<void> => {
    // The interrupt answers with the dropped messages’ text only; a queued message’s images (Codex’s, chat-codex-images-v1)
    // are in its pending bubble here, so take them before they come down (the box’s queue-dropped frame does that too).
    // Keyed by text, in order, as applyEvent matches the bubbles.
    const queuedImages = new Map<string, PreparedImage[][]>();
    for (const it of chatRef.current.items) {
      // A live one was already taken by the running turn (markPendingLive): its screenshot went, so it is not a
      // queued message Stop drops.
      if (it.kind !== 'user' || !it.pending || it.live === true || !it.images?.length) continue;
      const images = it.images.flatMap(i => { const p = recoveredImage(i); return p ? [p] : []; });
      if (images.length) queuedImages.set(it.text, [...(queuedImages.get(it.text) ?? []), images]);
    }
    setChat(s => applyEvent(s, { type: 'user-stop', scope }));
    return chatApi.interrupt(project.id, workstream, scope)
      .then(r => {
        const dropped = r.dropped ?? [];
        if (!dropped.length) return;
        setChat(s => applyEvent(s, { type: 'queue-dropped', texts: dropped }));
        // What the box took back, each with its images: the ones this browser still holds (its own pending bubble's),
        // else the box's references to them (a message sent from another view, or before a reload).
        const back = unsentFromStop(dropped, r.droppedMessages).map(row => {
          // The box's answer says which message had images, and how many: a browser copy goes only to the one that
          // matches (a text-only message with the same caption takes none). An older box answers texts alone.
          if (r.droppedMessages && row.images.length === 0) return row;
          const kept = queuedImages.get(row.text)?.shift();
          const fits = kept?.length && (!r.droppedMessages || kept.length === row.images.length);
          return fits ? unsentFromAttached(row.text, kept!) : row;
        }).filter(row => row.text.trim() || row.images.length);
        setUnsent(u => [...u, ...back]);
      })
      .catch(() => {});
  }, [project.id, workstream]);

  // Queue's held messages for this chat (chat/heldMessages.ts), keyed by who is signed in as well: a shared chat's
  // list is the viewer's own, and another person signing in to this browser never sees it.
  const heldKey = `${viewer?.id ?? 'anon'}|${chatId}`;
  const heldMessages = useSyncExternalStore(subscribeHeld, () => heldFor(heldKey));
  // A held message's text is what would have gone at once: decorated as the view decorates it now (the file view
  // names the file open when it was typed), so a later send doesn't name whatever is open then. deliver('held')
  // sends it as is.
  const holdText = (typed: string, attachments: boolean) => decorated(typed.trim(), attachments);
  // The message deliver would send, for the checks made before anything is stopped or queued.
  const composed = (text: string, textFiles: TextFile[], onBox: BoxFile[]) =>
    withTextFiles(text, textFiles, onBox.filter(f => f.path).map(f => ({ path: f.path!, size: f.size, space: f.space, url: f.url })));
  // Why a message (already decorated) can't go as one send: a file still on its way, more images than one message
  // takes, too long once its files are in. Null: it can.
  const heldRefusal = (text: string, attached: PreparedImage[], textFiles: TextFile[], onBox: BoxFile[]): string | null => {
    const pendingFile = onBox.find(f => !f.path);
    if (pendingFile) return `${pendingFile.name} is still on its way to ${pendingFile.space ?? 'the box'}: send once its chip says it is there`;
    if (attached.length > MAX_CHAT_IMAGES) return `One message takes at most ${MAX_CHAT_IMAGES} images: send the queued messages first (Enter on an empty composer), or remove one`;
    return messageTooLong(composed(text, textFiles, onBox));
  };
  // The steer way: a send, never a stop. A live turn reads it after its next tool call; a turn that can't
  // take it (another engine, one still starting or no longer reading) has the box hold it as the next turn, and its
  // bubble says so (the send's `live` answer). Stop stays the composer's own button.
  // `queueOnly`: go to the box as the next turn, never into one running: what Queue drains must not edit the turn an
  // earlier message of the same drain just started (Devin, #2205).
  const steerDeliver = async (text: string, from: 'composer' | 'held', attached: PreparedImage[], textFiles: TextFile[], onBox: BoxFile[], queueOnly = false) => {
    // A GPT model takes images only, and only where the box hands them to Codex, from the held list as from the
    // composer (attachmentsHeld): Queue can hold what was attached under a Claude pick, and Enter on an empty composer,
    // the list's Send now, or a turn ending on its own sends it. Refuse before the list is emptied, as the composer's
    // own note does.
    const refused = attachmentRefusal(attached, textFiles, onBox);
    if (refused) {
      setSendError(refused);
      return false;
    }
    return deliver(text, from, attached, textFiles, onBox, queueOnly);
  };
  // Everything held that can go, now, as one message, the steer way. What can't (a reload kept only that it had an
  // attachment) stays listed; if the send doesn't go, all of it goes back, ahead of anything held since.
  const sendHeldNow = async (): Promise<boolean> => {
    // Paused (an edit or a delete confirmation is open): nothing sends, however the turn ends, until it is done.
    if (heldPausedRef.current) return false;
    const list = heldFor(heldKey);
    // Until the runner answers, the list stays: the pre-ready queue (deliver) holds text alone, one message.
    if (!list.length || !ready) return false;
    const going = list.filter(heldSendable);
    if (!going.length) return false;
    // A goal command is its own send: joined with neighbouring held text, /goal stops being a command (or swallows
    // the text after it). Ordinary neighbours still go together, in order (Devin/Cursor, #2205).
    const segments = heldSegments(going);
    setHeld(heldKey, list.filter(m => !heldSendable(m)));
    for (let i = 0; i < segments.length; i++) {
      const joined = joinHeld(segments[i]);
      // The first segment may go in as a steer; later ones must not: the first can start a turn (a goal always does),
      // and the next would then be taken as a live edit of that turn, interrupting it (Devin, #2205).
      if (!await steerDeliver(joined.text, 'held', joined.images, joined.files, joined.boxFiles, i > 0)) {
        // What did not go comes back, ahead of anything held since.
        const back = segments.slice(i).flat();
        setHeld(heldKey, [...back, ...heldFor(heldKey).filter(m => !back.some(l => l.id === m.id))]);
        return false;
      }
    }
    return true;
  };
  const removeHeld = (id: string) => setHeld(heldKey, heldFor(heldKey).filter(m => m.id !== id));
  // The held list's pencil: the message comes back into the composer, and the queue pauses (heldPausedRef)
  // until the edit is saved or cancelled. What the composer held before comes back at either end.
  const editHeld = (id: string) => {
    const m = heldFor(heldKey).find(x => x.id === id);
    if (!m || heldEditNow.current) return;
    // An upload still going would finish into the edit's attachment list, not the draft's (sendFile
    // replaces its chip by id in the list the view holds now), and the restored draft would keep a chip
    // that never gets its path. Wait, then edit.
    if (uploading) { setSendError('A file is still on its way: wait for its chip, then edit the queued message'); return; }
    setSendError(null);
    setHeldEdit({ id, token: ++heldEditSeq, text: m.text, saved: { text, images, files, boxFiles } });
    heldEditNow.current = { id, token: heldEditSeq, text: m.text, saved: { text, images, files, boxFiles } };
    setImages(m.images);
    setFiles(m.files);
    setBoxFiles(m.boxFiles);
    textNow.current = m.text;
    composer.current?.focus();
  };
  // Escape, or the Cancel edit button above the input: the queue comes back as it was, the message unedited.
  const cancelHeldEdit = () => {
    const e = heldEditNow.current;
    if (!e) return;
    heldEditNow.current = null;
    setHeldEdit(null);
    setSendError(null);
    setText(e.saved.text);
    // A bubble's replace is text-only, and the composer's chips stayed the draft's own live ones through
    // the edit (an upload finishing during it kept its path, a chip removed stayed removed): only the
    // text comes back.
    if (e.boxSendId == null) {
      setImages(e.saved.images);
      setFiles(e.saved.files);
      setBoxFiles(e.saved.boxFiles);
    }
  };
  // Sending the edit (the composer's own Send, or Enter): the message in the queue becomes what the composer
  // now holds, in its place, and the queue unpauses. Nothing goes to the chat. False, with why, if it can't.
  // A queued bubble's edit (chat-queue-edit-v1, boxSendId) goes to the box instead: queueReplace, and the
  // bubble's text is set here to what the box took, so it reads the edit at once.
  const updateHeldEdit = async (body: string): Promise<boolean> => {
    const e = heldEditNow.current;
    if (!e) return false;
    // One box edit at a time (Bugbot on #2618): a second save while one is on
    // the wire would clear the busy ref when the first settles, releasing the
    // lease while the second is still out. The first save settles the edit.
    if (queueEditBusy.current) return false;
    const restore = () => { // what the composer held before the edit began, whatever way it ends
      heldEditNow.current = null;
      setHeldEdit(null);
      setText(e.saved.text);
      // A bubble's replace is text-only: the composer's chips stayed the draft's own live ones through
      // the edit, so only the text comes back (Bugbot on #2618).
      if (e.boxSendId == null) {
        setImages(e.saved.images);
        setFiles(e.saved.files);
        setBoxFiles(e.saved.boxFiles);
      }
    };
    if (e.boxSendId != null) {
      if (!body.trim()) { setSendError('The edited queued message has nothing to send: type something, or cancel the edit'); return false; }
      // Whether this save's edit still holds the composer: by its token, not the object's
      // identity — setText renews the object with every keystroke (Bugbot on #2618), and a
      // keystroke while the save is under way must not strand the edit. What ends it — a
      // cancel, another edit's beginning, a chat switch — leaves no edit of this token up.
      const editEnded = () => heldEditNow.current?.token !== e.token;
      // The save holds the lease's release off while it is under way, as a drop's does (dropQueued): a
      // cancel or a chat switch mid-save would run the lease effect's queueHold(0), and an idle box
      // releases into starting the very message still unedited, before the replace reaches the box
      // (Bugbot on #2618). A view gone mid-save leaves the lease to expire instead, as a drop's does.
      queueEditBusy.current = true;
      try {
        try {
          await chatApi.queueReplace(project.id, workstream, e.boxSendId, body);
        } catch (err) {
          // The edit may have ended under the save (a cancel, a chat switch): its
          // composer and bubble belong to whoever holds them now — settle nothing.
          if (editEnded()) return false;
          const errText = errorOf(err, 'the box refused the edit');
          if (errText.code === 'gone' || errText.code === 'taken') { restore(); return false; } // the message went in or away
          setSendError(errText.text);
          return false;
        }
        if (editEnded()) return false; // the edit ended under the save
        setSendError(null);
        const nextText = body;
        // The bubble goes by its send id, not the `pending:N` key the edit began
        // with: a history refresh while the edit is open re-adds the waiting
        // messages under fresh keys, and the key match would then update nothing
        // (Bugbot on #2618) — the id the box knows it by cannot change.
        setChat(s => ({ ...s, items: s.items.map(it => (it.kind === 'user' && it.pending && it.sendId === e.boxSendId ? { ...it, text: nextText } : it)) }));
        restore();
        return true;
      } finally {
        queueEditBusy.current = false;
      }
    }
    const list = heldFor(heldKey);
    if (!list.some(m => m.id === e.id)) { restore(); return false; } // the row went (another view): nothing to update
    const prev = list.find(m => m.id === e.id)!;
    // The body as it is: the row's text was decorated when it was held (the file view's "(viewing …)"
    // line), so decorating the edit would add the file this view shows now — not the one the message
    // came from (Devin on #2612). A reload's lost attachments stay lost: the edit changed the words,
    // not what a reload kept (Bugbot on #2612).
    const next: HeldMessage = {
      id: e.id, text: body.trim(), images, files, boxFiles,
      ...(prev.lost ? { lost: prev.lost } : {}),
    };
    if (!heldSendable(next)) { setSendError('The edited queued message has nothing to send: type something, or cancel the edit'); return false; }
    // The same checks holding the message made, over the message it will go as part of (heldSegments): the
    // list goes as one per segment, so an edit must not make its segment too long or too many.
    const nextList = list.map(m => (m.id === e.id ? next : m));
    const segment = heldSegments(nextList.filter(heldSendable)).find(seg => seg.some(m => m.id === e.id));
    const joined = segment ? joinHeld(segment) : null;
    const refusal = joined ? heldRefusal(joined.text, joined.images, joined.files, joined.boxFiles) : null;
    if (refusal) { setSendError(refusal); return false; }
    setSendError(null);
    setHeld(heldKey, nextList);
    restore();
    return true;
  };
  // The trash asks first: the queue pauses while the confirmation is open, and the deletion happens
  // only on it — the dialog's Cancel, or this view going away, leaves the list as it was.
  const confirmHeldDelete = (id: string) => { if (!heldEditNow.current) setHeldConfirm(id); };
  /** The confirmation's end, either way: the pause lifts with it. */
  const cancelHeldDelete = () => setHeldConfirm(null);
  // A queued bubble's pencil (the transcript's "queued · sent after this turn", chat-queue-edit-v1): the
  // message comes back into the composer, the box's queue is held by the lease (the effect above), and the
  // browser's held list pauses with it. Saving goes to the box (updateHeldEdit's boxSendId).
  const editQueued = (item: { key: string; text: string; sendId?: string }) => {
    if (!item.sendId || heldEditNow.current || !chat.queueEdit) return;
    setSendError(null);
    const edit: HeldEdit = { id: item.key, token: ++heldEditSeq, text: item.text, boxSendId: item.sendId, saved: { text, images, files, boxFiles } };
    heldEditNow.current = edit;
    setHeldEdit(edit);
    textNow.current = item.text;
    composer.current?.focus();
  };
  // The queued bubble's trash: the same confirmation, over the message the box still holds.
  const confirmQueuedDelete = (item: { key: string; text: string; sendId?: string }) => {
    if (!item.sendId || heldEditNow.current || !chat.queueEdit) return;
    const first = item.text.trim().split('\n')[0] ?? '';
    setQueuedConfirm({ key: item.key, sendId: item.sendId, preview: first.length > 80 ? `${first.slice(0, 79)}…` : first });
  };
  /** The bubble's confirmation, either way: the pause lifts with it (the lease's effect releases). */
  const cancelQueuedDelete = () => setQueuedConfirm(null);
  // On the confirmation's Delete: the box drops the message, and the bubble comes down here at once —
  // the history read would show it gone too, but not before its next poll.
  const dropQueued = async () => {
    const c = queuedConfirm;
    if (!c) return;
    // One queue edit at a time (Bugbot on #2618): a second drop while one is
    // on the wire would clear the busy ref when the first settles, releasing
    // the lease while the second is still out.
    if (queueEditBusy.current) return;
    const forChat = chatId;
    try {
      // The drop goes first, and the dialog's pause lifts only once the box has taken it: releasing the
      // lease before the drop could start the very message the person just deleted (an idle box's release
      // calls startNext at once). While the drop is under way no renewal goes either (the lease effect
      // reads queueEditBusy), so nothing sent after the drop can re-pause the queue under a dead dialog.
      queueEditBusy.current = true;
      await chatApi.queueDrop(project.id, workstream, c.sendId);
      // The chat may have switched while the drop was under way: this hook's setters then act on the chat
      // now open, whose bubbles hold per-chat keys (`pending:N`) another chat's can share. The bubble goes
      // by its send id — unique — and nothing settles on a chat this drop no longer belongs to (Bugbot on
      // #2618).
      if (chatIdNow.current !== forChat) return;
      setChat(s => ({ ...s, items: s.items.filter(it => !(it.kind === 'user' && it.pending && it.sendId === c.sendId)) }));
    } catch (err) {
      const e = errorOf(err, 'the box refused the delete');
      if (chatIdNow.current !== forChat) return;
      if (e.code !== 'gone' && e.code !== 'taken') setSendError(e.text);
    } finally {
      queueEditBusy.current = false;
      // Only this drop's dialog comes down: one opened since (here, or after a
      // switch) keeps its own pause.
      setQueuedConfirm(cur => (cur?.sendId === c.sendId ? null : cur));
    }
  };
  // A row the confirmation was on that went (another view took it off the list) ends the confirmation,
  // and with it the pause: a dialog with nothing behind it must not hold the queue for good.
  useEffect(() => {
    if (heldConfirm != null && !heldMessages.some(m => m.id === heldConfirm)) setHeldConfirm(null);
  }, [heldConfirm, heldMessages]);
  // Enter, the person's way. Queue while the agent works: what's typed joins the list, and an empty composer sends the
  // list now. Otherwise (Steer, or nothing running) anything held goes first, with what's typed, as one message.
  const sendNow = async (body = text): Promise<boolean> => {
    const typed = body.trim() !== '' || images.length > 0 || files.length > 0 || boxFiles.length > 0;
    const list = heldFor(heldKey);
    // Before the runner is ready, a message waits in the pre-ready queue, as it always has (deliver).
    if (!ready) return deliver(body, 'composer', images, files, boxFiles);
    if (!typed) return list.some(heldSendable) ? sendHeldNow() : false;
    if (sendMode !== 'queue' || !chatRef.current.running) {
      if (!list.some(heldSendable)) return steerDeliver(body, 'composer', images, files, boxFiles);
    }
    const next: HeldMessage = { id: heldId(), text: holdText(body, images.length > 0 || files.length > 0 || boxFiles.length > 0), images, files, boxFiles };
    // It goes with the messages either side of the next goal, not with all of them: heldSegments splits there, so
    // refuse here what each message that will actually be sent could not carry. Joining everything would refuse a
    // draft the browser never sends as one (say an image on each side of a goal; Devin, #2205).
    for (const segment of heldSegments([...list.filter(heldSendable), next])) {
      const joined = joinHeld(segment);
      const refusal = heldRefusal(joined.text, joined.images, joined.files, joined.boxFiles);
      if (refusal) { setSendError(refusal); return false; }
    }
    setSendError(null);
    setText(''); setImages([]); setFiles([]); setBoxFiles([]); setImageNote(null);
    setHeld(heldKey, [...list, next]);
    if (sendMode === 'queue' && chatRef.current.running) return true;
    // Not working (or Steer): the held ones and this go now, in order.
    return sendHeldNow();
  };
  // Queue: when this view sees the turn end on its own, what was held goes, as the box's queue would have sent it.
  // Only on a fresh turn-end frame that wasn't a stop (here, or from another view: lastTurnEnd), between two answered
  // states. A turn that ended unseen (a poll settled it, an error, a remembered "running" the first history answer
  // corrects) leaves the list for Enter.
  const turnSeen = useRef({ chatId, running: chat.running, stopped: false, ready, end: chat.lastTurnEnd });
  useEffect(() => {
    const was = turnSeen.current;
    turnSeen.current = { chatId, running: chat.running, stopped: chat.stopRequested === true, ready, end: chat.lastTurnEnd };
    if (was.chatId !== chatId || !was.ready || !ready || !was.running || chat.running || was.stopped) return;
    if (!chat.lastTurnEnd || chat.lastTurnEnd === was.end || chat.lastTurnEnd.stopped) return;
    // Paused (an edit or a delete confirmation open): the list waits; sending is sendHeldNow's to refuse.
    if (heldPausedRef.current) return;
    if (sendMode && heldFor(heldKey).some(heldSendable)) void sendHeldNow();
    // sendHeldNow reads the list and the chat when it runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, chat.running, chat.stopRequested, chat.lastTurnEnd, sendMode, ready]);

  // Stopping everything ends Claude's background tasks (it kills them as it
  // exits), and a turn-only stop still ends its subagents, so either asks
  // first when it would end something running in the background.
  const background = chat.background ?? [];
  const subagents = background.filter(t => t.subagent);
  const control = stopControl(chat, stopsTurn);
  const [confirmStop, setConfirmStop] = useState<'turn' | 'all' | null>(null);
  const [stopMenu, setStopMenu] = useState(false);
  const requestStop = useCallback((scope: 'turn' | 'all') => {
    setStopMenu(false);
    if (scope === 'turn' ? subagents.length : background.length) setConfirmStop(scope);
    else stop(scope);
  }, [background.length, subagents.length, stop]);
  const mainStop = useCallback(() => requestStop(control === 'split' ? 'turn' : 'all'), [control, requestStop]);
  // The chrome refresh's Stop (ComposerStop.tsx) is one button: it stops at
  // once, as far as the turn allows, or opens its menu when background
  // commands would be kept or ended. The menu's choice is the confirmation.
  const { refresh } = useChatChrome();
  const choices = refresh ? stopChoices(background, control, agentName) : [];
  const asks = refresh ? choices.length > 0 : control === 'split';
  const pressStop = useCallback(() => {
    if (!refresh) mainStop();
    else if (asks) setStopMenu(true);
    else stop(control === 'split' ? 'turn' : 'all');
  }, [refresh, asks, control, mainStop, stop]);

  // Escape stops a running turn (the Stop button's own action), unless a
  // dialog is open (Escape closes that) or the stop menu is (Escape closes it).
  const running = chat.running && !recovery;
  useEffect(() => { if (!running) { setConfirmStop(null); setStopMenu(false); } }, [running]);
  // A turn that ends may have written files (an agent's report to My files): the Files tool and an open file look
  // again (chat/spaceFileLive.ts recheckFiles; only what's on screen under project-files-enabled listens).
  const ranTurn = useRef(false);
  useEffect(() => {
    if (running) { ranTurn.current = true; return; }
    if (ranTurn.current) { ranTurn.current = false; recheckFiles(); }
  }, [running]);
  useEffect(() => { if (!asks) setStopMenu(false); }, [asks]);
  useEffect(() => {
    if (!running) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (extra.current.escapeAnywhere === false && !composer.current?.closest('.chat-bottom')?.contains(document.activeElement)) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      if (stopMenu) setStopMenu(false);
      else pressStop();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [running, pressStop, stopMenu]);
  const stopSplit = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The refresh's menu is LaunchPad's, which closes itself on a click outside it.
    if (!stopMenu || refresh) return;
    const onDown = (e: PointerEvent) => {
      if (!stopSplit.current?.contains(e.target as Node)) setStopMenu(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [stopMenu, refresh]);

  // Open in full UI continues this session in the agent pane, then goes
  // there; a turn still running is refused, and says so here. One at a time,
  // and nothing is sent from here meanwhile: the pane is about to own the session.
  // `from` is the way out it was opened by, for lab.opened (chat/labOpened.ts).
  const openFull = async (from: LabOpenedFrom) => {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      await chatApi.openInTerminal(project.id, workstream);
    } catch (err) {
      const e = errorOf(err, 'Could not continue this session in Lab');
      // Refusals that leave the chat where it is: a running turn, an ask's chat, a desktop thread's
      // (no pane of its own: backend services/threadChat.ts), another engine's (Cursor's) session.
      if (agentName === 'Codex' || e.code === 'turn-running' || e.code === 'ask-chat' || e.code === 'thread-chat' || e.code === 'engine-no-terminal') {
        setSendError(e.text);
        openingRef.current = false;
        setOpening(false);
        return;
      }
    }
    recordLabOpened(from);
    navigate(fullUiHref(project.id, workstream));
  };

  const setupFailed = steps.some(s => s.state === 'failed');
  // A failed clone step, or a project whose setup failed with no repository to show a step for (cloneTile: 'setup failed').
  const setupDead = setupFailed || setup.phase === 'failed';
  // The status line says why the composer sends when ready: a stored chat's box that is down, until a send asks for it.
  const boxDownNote = boxDown && !startAsked;
  // The view's Start box: the owner's box (only theirs is in the list), down and startable, not asked yet.
  const startBox = wakeOn && boxDownNote && box && canStartBox(box) ? askStart : null;
  // A box that parked under a chat open live (the idle stop, the Boxes list): the history was read while it was up, so
  // it isn't `stored` and nothing offers the start. Read it again once the box list says it's down, so it answers from
  // the store and Start box shows (Devin on #2379).
  // Asleep only, not `stopping`: a box still going down can answer live, and the read would be spent (Bugbot on #2379).
  const asleepBox = boxIsDown(box) && (box!.status === 'stopped' || box!.status === 'hibernated');
  const parkedUnder = wakeOn && answered && !stored && !recovery && asleepBox;
  useEffect(() => { if (parkedUnder) setPoll(n => n + 1); }, [parkedUnder]);
  // A chat with nothing stored yet answers that read with the offline error, so there is no stored chat to ask the
  // start of: Start box starts the box itself (StartBoxNotice's own start), and the read narrates it coming up once
  // the list says `starting` (historyComingUp) (Devin on #2379).
  const startBoxDirect = !startBox && parkedUnder && loadError?.code === 'offline' && box != null && canStartBox(box);
  const activeStep = steps.find(s => s.state === 'active' || s.state === 'failed');
  const showHold = (hold.held || hold.refused) && !recovery;
  // The desktop app's thread on this session's turn, while this chat's own runner rests.
  const desktopSession = statusMap?.[statusKey(project.instanceId, sessionName(project.ownerUsername ?? viewer?.unixUsername ?? '', project.name, 'agent', workstream))];
  const desktopTurn = chat.running ? null : desktopTurnStatus(desktopSession);
  // That turn writes the session file, not this chat's runner, so no chat frame
  // shows it here: each of its steps reads the history again, at most every
  // DESKTOP_RELOAD_MS, and its last (the stop) brings the reply.
  const desktopStep = chat.running ? null : desktopTurnStep(desktopSession);
  const shownDesktopStep = useRef<{ chatId: string; step: string | null } | null>(null);
  const lastDesktopReload = useRef(0);
  useEffect(() => {
    const due = desktopStepReloads(shownDesktopStep.current, chatId, desktopStep);
    if (!due) {
      if (shownDesktopStep.current?.chatId !== chatId) shownDesktopStep.current = { chatId, step: desktopStep };
      return;
    }
    const wait = Math.max(0, lastDesktopReload.current + DESKTOP_RELOAD_MS - Date.now());
    const id = setTimeout(() => {
      shownDesktopStep.current = { chatId, step: desktopStep };
      lastDesktopReload.current = Date.now();
      loadReason.current = 'desktop';
      setPoll(n => n + 1);
    }, wait);
    return () => clearTimeout(id);
  }, [chatId, desktopStep]);
  // Every line leads with a status word (chat/statusWords.ts) that agrees with its tone: working
  // reads Working, idle Idle, error Needs you, and a box that is down Not running. The loading
  // placeholder is the view's, not the session's, and is never published to the sidebar.
  const status = statusBesideHold(showHold, chat.running, recovery
    ? { tone: 'error' as const, text: statusText('Needs you', recovery.message) }
    : loading ? { tone: 'idle' as const, text: 'Loading the conversation…' }
    // Its owner's send is bringing it back: a new box, or the stopped one.
    : continuationStatus(continuation, box?.name ?? opts.boxName) ?? (boxDownNote && box ? { tone: 'off' as const, text: boxDownLine(box.status) }
    // Asked for: a box still stopping is started once it has stopped.
    : stored && startAsked && !startSent.current && box && (box.status === 'stopping' || box.status === 'hibernating') ? { tone: 'working' as const, text: statusText('Working', `${asDetail(boxDownText(box.status))}, it starts once it has stopped`) }
    // Under box-wake-on-action-enabled it names the box, as every view's wake does (chat/startBox.ts).
    : awaitingBox ? { tone: 'working' as const, text: statusText('Working', wakeOn && box ? `waking ${box.name}…` : 'starting the box…') }
    // Setup that failed for good never finishes: it is not working, so the row shows no spinner and Archive moves it.
    : showSteps && !runnerReady && !loadError && setupDead
    ? { tone: 'off' as const, text: statusText('Not running', (held ? setup.label : activeStep?.text.toLowerCase()) ?? 'setup failed') }
    : showSteps && !runnerReady && !loadError
    ? { tone: 'working' as const, text: statusText('Working', `setting up · ${(held ? setup.label : activeStep?.text.toLowerCase()) ?? `starting ${agentName}`}`) }
    : loadError ? { tone: 'error' as const, text: statusText('Needs you', loadError.text) }
    // The desktop app's thread holds the session and is on a turn: this chat's own runner is idle.
    : desktopTurn ?? chatStatus(chat, sendsLive)));
  // The desktop app's thread waits on the person: the line says so with a working tone (a send here
  // is refused), so the row reads the status pipeline's Needs you rather than this line's tone.
  const desktopWaits = desktopTurn !== null && desktopSession?.status === 'waiting' && status.text === desktopTurn.text;
  // A turn that only waits on its background tasks is open, but Claude is idle: the header's dot says so, as the status line does.
  const claudeWorking = (chat.running && chat.phase !== 'waiting') || (desktopTurn !== null && desktopSession?.status === 'working');
  // Before the runner is ready a message is queued: on main, and on any thread with box-wake-on-action-enabled.
  // Only the owner continues a chat whose box is gone or down: anyone else reads it.
  // A shared Self-hosted chat runs its turns on the owner's own box, and the backend refuses a sharee's send there
  // (routes/chat.ts turnTarget: "Self-hosted runs in personal chats on your managed Termag box"): read it, with the
  // composer saying why, rather than letting every send fail (#2271).
  const selfhostOwnerOnly = project.role === 'collaborator' && isSelfhostModel(chrome.model);
  const sendRefusal = continuation?.sendRefusal
    ?? (selfhostOwnerOnly ? { code: 'selfhost-owner-only', reason: 'Only the owner can send in a Self-hosted chat' } : null);
  const canSend = !opening && !reclaiming && !recovery && !setupFailed && !loadError && !sendRefusal && (ready || takesQueue);
  // Held messages not already on screen (the send's pending bubble, or delivered as the newest message).
  const lastUser = [...chat.items].reverse().find(it => it.kind === 'user' && !it.pending);
  const heldShown = heldToShow(continuation, [
    ...chat.items.flatMap(it => (it.kind === 'user' && it.pending ? [it.text] : [])),
    ...(continuation?.held?.length && lastUser?.kind === 'user' ? [lastUser.text] : []),
  // This viewer's refused ones on their way back to the composer; one waiting for room stays shown.
  ]).filter(m => !(m.error && m.mine && takenBack.current.has(m.id)));
  const total = chatCostTotal(chat);
  const actionState = recovery ? null : contextActions({
    offered: contextOffer, agentName, refusals: contextRefusals, runnerReady, running: chat.running, held: showHold,
    sessionId: chat.sessionId, items: chat.items,
  });
  // A source already handed off (a Restart) is kept to read: nothing to hand off again from it (Devin, #2340).
  useEffect(() => { if (chat.handedOff) liveHandedOff.current = { chatId, value: chat.handedOff }; }, [chat.handedOff, chatId]);
  const handedOffSource = chat.handedOff ?? handoffPeers.handedOff ?? null;
  const handoff = recovery || handedOffSource ? null : handoffAction({
    offered: handoffOffer, agentName, runnerReady, running: chat.running, held: showHold, busy: contextBusy != null || handoffBusy, sessionId: chat.sessionId,
  });
  const openHandoff = useCallback(() => { setHandoffError(null); setHandoffOpen(true); }, []);
  // Clear, compact and hand-off are the chat owner's: a multiplayer chat's member has none (the context route 404s them).
  const ringActions: ContextControls | null = actionState && !project.chatMember
    // A handoff on its way holds Compact and Clear too, as a compact does, until its write turn shows (Bugbot, #2323).
    ? { ...actionState, busy: contextBusy ?? (handoffBusy ? 'handoff' : null), onAction: a => { void runContextAction(a); }, ...(handoff ? { handoff, onHandoff: openHandoff } : {}) }
    : null;
  // Resume on the divider too: the newest one, while it is on offer.
  const resumeKey = actionState?.resume ? [...chat.items].reverse().find(it => it.kind === 'divider')?.key ?? null : null;
  const replies = Object.keys(chat.costs).length;
  // A first message of attachments alone has no text to echo: its turn shows its images.
  const echoText = echo == null ? null : echo === sentFirst.current?.queued ? sentFirst.current.shown : echo;
  // Held on the orchestrator, it shows as held (with its note) rather than twice.
  const echoShown = Boolean(echoText) && !queued && !chat.items.some(it => it.kind === 'user' && it.text === echoText)
    && !(continuation?.held ?? []).some(m => m.text.trim() === echoText?.trim());
  const settingUp = showSteps && !runnerReady && !loadError && !recovery;
  const retry = retryMessage(chat);
  // Images go straight to the box, while text alone can wait in this browser's
  // queue: offer them only when a send with them would be accepted, which is
  // what `deliver` checks (not before the history answered on a restored
  // chat, and not for a box that is down unless the backend holds the send).
  const canSendAttachments = ready && !(boxDown && continuation?.takesSends !== true) && canSend;
  const takesImages = imageInput && canSendAttachments;
  // Text files go in the message text, so they need neither the upload surface nor the box's image input; a model
  // that takes files offers them even where a Codex chat's runner can't take images (Cursor on #2837). Until the
  // history names the model, nothing is offered here: the control stays a reserved place, not a live one.
  const offersFiles = canUploadFiles || (model != null && chatModelTakesFiles(model));
  const takesFiles = offersFiles && canSendAttachments;
  // The attach control itself shows from the moment the model takes something (text files ride in the message, while
  // images and box files need the box's surface), and only enables once a send would take them (takesImages /
  // takesFiles), so it never pops in and out as a turn starts or ends.
  const takesAttachments = (boxAttachments && takesModelImages) || offersFiles;
  const onResumeCleared = () => { void runContextAction('resume'); };
  const onRetryLast = () => { if (retry) void deliver(retry.text, 'retry', retry.images.map((im, k) => ({ ...im, id: `retry${k}`, name: 'image' }))); };
  // Send shows only once there is something to send: text, or attachments where the model takes them.
  const hasDraft = text.trim() !== '' || (takesImages && images.length > 0)
    || (canSendAttachments && chatModelTakesFiles(model) && (files.length > 0 || boxFiles.length > 0));
  const dropHandlers = (takesImages || takesFiles) ? attachments.dropHandlers(() => composer.current?.focus()) : {};

  // The sidebar row shows exactly this status line and Claude's last words.
  const liveKey = chatLiveKey(project.id, workstream);
  const preview = useMemo(() => lastAssistantText(chat.items), [chat.items]);
  const liveTone = settingUp && !setupDead ? 'setup' : status.tone;
  // While the history loads, the row keeps its own line rather than a placeholder's.
  useEffect(() => {
    publishChatStatus(liveKey, loading || desktopWaits ? null : { tone: liveTone, text: status.text, preview });
  }, [liveKey, loading, desktopWaits, liveTone, status.text, preview]);
  useEffect(() => () => publishChatStatus(liveKey, null), [liveKey]);

  // Opening the chat (and the composer opening once setup is done) puts the cursor in it.
  useEffect(() => {
    if (canSend && extra.current.autoFocus !== false) composer.current?.focus();
  }, [chatId, canSend, composer]);

  // A Restart's continuation: Continue reads the box afresh first, and sends only on its word that it still
  // holds the handoff (held). A read that fails or doesn't say, as an agent restart may answer, sends nothing (Bugbot,
  // Devin, #2340); one that says it forgot shows the offer to put it in the message. The box's history version follows
  // `held`, so that read can't answer notModified over it. While it reads, Continue is busy (handoffChecking), and a draft
  // typed or attached meanwhile is the owner's to send: it is left as it is (Devin, Bugbot, #2340).
  const [handoffChecking, setHandoffChecking] = useState(false);
  const attachedNow = useRef(0);
  attachedNow.current = images.length + files.length + boxFiles.length;
  const continueFromHandoff = async (): Promise<boolean> => {
    if (handoffChecking) return false;
    setHandoffChecking(true);
    try {
      const fresh = await chatApi.history(project.id, workstream).catch(() => null) as { handoffFrom?: { held?: boolean } } | null;
      if (fresh?.handoffFrom?.held !== true) {
        if (!fresh) setSendError("Couldn't check the handoff is still here; try Continue again.");
        setPoll(n => n + 1);
        return false;
      }
      if (textNow.current.trim() || attachedNow.current > 0) return false;
      return await send(undefined, CONTINUE_TEXT);
    } finally {
      setHandoffChecking(false);
    }
  };

  return {
    contextBusy,
    onResumeCleared,
    resumeKey,
    ringActions,
    // Hand off: the ⋯ menu's item and the dialog both trigger (the popover's button and the menu) open.
    // A Restart's two sessions: the one this continues, and where this one went (live, else the history's).
    handoffPeers: { ...handoffPeers, handedOff: chat.handedOff ?? handoffPeers.handedOff },
    handoff: handoff ? { agentName, modes: handoffModes, action: handoff, open: handoffOpen, busy: handoffBusy, error: handoffError, onOpen: openHandoff, onClose: () => setHandoffOpen(false), onStart: (opts: { mode?: 'clear' | 'restart'; note: string; model?: ChatModelId | null; effort?: ChatEffortWire | null }) => { void startHandoff(opts); } } : null,
    claudeWorking,
    navigate,
    location,
    setupCtx,
    setup,
    held,
    boxes,
    box,
    recovery,
    reopenNav,
    comingUp,
    restart,
    setRestart,
    powerRestart,
    chat,
    setChat,
    headingStore,
    history,
    setHistory,
    checkoutReady,
    setCheckoutReady,
    sendsLive,
    codexWorking,
    setSendsLive,
    sendMode,
    heldMessages,
    removeHeld,
    sendHeldNow,
    sendAside,
    // The held list's pencil and trash (HeldMessages.tsx): edit in the composer with the queue paused,
    // and a delete that asks first. heldConfirm is the row the dialog is on, with its preview for it.
    heldPaused,
    heldEditingId: heldEdit?.id ?? null,
    heldConfirm: heldConfirm == null ? null : (row => (row ? { id: heldConfirm, preview: heldPreview(row, 80) } : null))(heldMessages.find(m => m.id === heldConfirm) ?? null),
    editHeld,
    cancelHeldEdit,
    confirmHeldDelete,
    cancelHeldDelete,
    // A queued bubble's pencil and trash (the transcript's "queued · sent after this turn",
    // chat-queue-edit-v1): the same pause and composer edit, held on the box by the lease.
    editQueued,
    confirmQueuedDelete,
    cancelQueuedDelete,
    dropQueued,
    queuedConfirm,
    stopsTurn,
    setStopsTurn,
    liveChrome,
    setLiveChrome,
    remembered,
    chrome,
    trust,
    canTrust,
    imageInput,
    pdfInput,
    effortInput,
    keptEffort,
    setTrust,
    reviewBypass,
    setReviewBypass,
    reviewApprovals,
    reviewApprovalsOn,
    effortInputRef,
    loadError,
    setLoadError,
    poll,
    setPoll,
    trustNoun,
    stored,
    setStored,
    boxDown,
    // A send now waits in the browser's pre-ready queue for the box (not held by the orchestrator, which starts it).
    boxSendQueues: boxDown && continuation?.takesSends !== true,
    startBox,
    startBoxDirect,
    trusting,
    setTrusting,
    model,
    sessionModel,
    modelPick,
    modelReady,
    chooseSessionModel,
    reportModel,
    modelSent,
    modelOpen,
    setModelOpen: changeModelOpen,
    vercelBox,
    modelOptions,
    effort,
    chooseSessionEffort,
    effortSent,
    effortPending,
    chooseModel,
    chooseEffort,
    cursor,
    liveDuringLoad,
    lastFrameAt,
    turnId,
    noteSent,
    sendQueued,
    opening,
    setOpening,
    openingRef,
    queued,
    // New session's images waiting with the queued first message (chat/firstImages.ts).
    // The queued message's text as it is shown, without New session's attachments-only stand-in.
    queuedText: queued == null ? null : firstMessageText(browserStore(), queueKey(project.id, workstream), queued),
    queuedImages: queued ? firstImages(browserStore(), queueKey(project.id, workstream)).images : [],
    echo: echoText,
    queueError,
    enqueue,
    retryQueued,
    narrated,
    runnerReady,
    ready,
    pollHistory,
    showSteps,
    loading,
    reserve,
    eta,
    narratedBox,
    steps,
    wakeFailed,
    text,
    setText,
    composer,
    dictation,
    sendError,
    setSendError,
    hold,
    setHold,
    reclaiming,
    setReclaiming,
    reclaimingRef,
    retrying,
    setRetrying,
    sendingRef,
    unsent,
    setUnsent,
    images,
    setImages,
    files,
    boxFiles,
    uploading,
    removeAttachment: attachments.remove,
    imageNote,
    setImageNote,
    dragging,
    setDragging,
    onPasteImages: attachments.onPaste,
    imagesRef,
    deliver,
    send,
    continueFromHandoff,
    handoffChecking,
    sendGoal: (message: string) => deliver(message, 'goal'),
    // The composer's text as of the last render, for a caller that awaited a send and needs to see what it left.
    textNow,
    returnToChat,
    attach,
    sendUnsent,
    trustRepo,
    trustSession,
    stop,
    background,
    subagents,
    control,
    confirmStop,
    setConfirmStop,
    stopMenu,
    setStopMenu,
    requestStop,
    mainStop,
    pressStop,
    stopChoices: choices,
    running,
    stopSplit,
    openFull,
    setupFailed,
    activeStep,
    showHold,
    status,
    canSend,
    sendRefusal,
    heldShown,
    continuation,
    approvalsYou,
    total,
    replies,
    echoShown,
    settingUp,
    retry,
    takesImages,
    takesFiles,
    takesAttachments,
    attachmentsHeld,
    onRetryLast,
    hasDraft,
    dropHandlers,
    liveKey,
    preview,
    liveTone,
    chatId,
    repo,
    jumpToBottom,
    earlier,
    // Whether this transcript's first item is the chat's first: this chat's paging state, with no earlier page left
    // on the box and none given up on (a page that can't load stops paging with history still missing).
    startLoaded: earlier.for === chatId ? !earlier.more && !earlier.stopped : restored?.pages?.more !== true && restored?.pages?.stopped !== true,
    loadEarlier,
    loadToolResult,
  };
}

export type SdkChat = ReturnType<typeof useSdkChat>;
