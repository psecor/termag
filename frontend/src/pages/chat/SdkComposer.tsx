// The composer under an SDK chat: the status line, the sign-in and trust
// notes, the message box with its images, model, effort, context ring,
// dictation and Send or Stop, and the notes under it (above it in the chrome
// refresh, with the refresh's Stop, ComposerStop). Moved here from
// SdkChatView unchanged; its state is useSdkChat's.
import { HandedOffNote } from './HandoffTranscript';
import { CONTINUE_TEXT } from '../../chat/handoff';
import { chatHref } from '../../chat/simpleChat';
import { ringIsCodex } from '../../chat/contextReading';
import { HandoffDialog } from './HandoffDialog';
import { Button } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import type React from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { isSendKey } from '../../chat/compose';
import { TerminalHoldNotice } from '../../chat/TerminalHoldNotice';
import { chatCostSplit, costSinceCleared, currentReading, sendGoesLive, stopTitle } from '../../chat/sdkChat';
import { modelPrices } from '../../chat/modelPrices';
import type { ModelPrices } from '../../chat/sessionUsage';
import { FLAGS, useFlag } from '../../flags';
import { chatProvider } from '../../chat/simpleChat';
import { DictationButton, DictationNote } from '../../chat/DictationButton';
import { ModelPicker } from '../../chat/ModelPicker';
import { chatAgentName, chatEffortLabel, isCodexModel, type ChatEffortId } from '../../chat/composer';
import { ComposerImages } from '../../chat/ChatImages';
import { ContextRing } from '../../chat/ContextRing';
import { estimatedFireworksCost, estimatedFireworksUsd, sessionUsage } from '../../chat/sessionUsage';
import { latestContextBreakdown } from '../../chat/contextBreakdown';
import { isAgentTool } from '../../chat/subagents';
import { SendIcon, StopIcon } from '../../chat/ComposerIcons';
import { ComposerAttach } from '../../chat/ComposerAttach';
import { FeedbackButton } from '../../chat/FeedbackButton';
import { ClaudeLoginCard } from '../../chat/ClaudeLoginCard';
import { claudeSignInFor } from '../../chat/claudeLogin';
import type { Project } from '../../types';
import { MAX_TEXT, type SdkChat } from './useSdkChat';
import { ReviewBypassControl } from './ReviewBypassControl';
import { reviewApprovalsNow, showsTrustNote } from '../../chat/composerChrome';
import { useChatChrome } from './chatChrome';
import { ComposerStop } from './ComposerStop';
import { useSessionRefDrop } from '../../chat/useSessionRefDrop';
import { steerWay, workingHint, type SendMode } from '../../chat/heldMessages';
import { HeldMessages } from './HeldMessages';
import { CommentCards, CommentOffer, QuoteCards } from './QuoteReply';
import { quotesComeBack, type QuoteReplies } from '../../chat/quoteComposer';
import { composeQuoted } from '../../chat/quoteReply';
import { ChatGoalControl } from './ChatGoalControl';
import { ComposerTip } from '../../chat/tips/ComposerTip';
import { useAuth } from '../../contexts/AuthContext';
import { firstName } from '../../chat/chatPeople';
import { useChatPeopleContext, useTypingPresence } from '../../chat/useChatPeople';
import { FireworksKeyLink } from '../../chat/fireworksKey';
import { TypingLine } from './ChatTranscriptPeople';
import { PEOPLE_TEXT_MAX, peopleOnlyPlaceholder, usePeopleOnlyContext } from '../../chat/peopleOnly';
import { RecipientChip } from './PeopleOnly';
import type { ComposerCard, ComposerOffer } from './CommentsCard';

const QUEUE_SHORTCUT = /mac|iphone|ipad/i.test(typeof navigator === 'undefined' ? '' : navigator.platform)
  ? 'Shift+Option+Enter' : 'Shift+Alt+Enter';

/** What the composer's input says before anything is typed, in order of who it answers: a queued edit's
 *  (Enter saves, Esc cancels), the send's refusal, a setup that failed, a runner still coming up, or —
 *  while the chat runs — the message's prompt with where this send will go (heldMessages workingHint).
 *  With the chat idle it is the message's prompt alone. */
function composerPlaceholder(o: {
  editing: string | null;
  refusalReason: string | null;
  setupFailed: boolean;
  runnerReady: boolean;
  loading: boolean;
  running: boolean;
  messagePrompt: string;
  runningHint: string;
}): string {
  if (o.editing) return 'Editing a queued message — Enter saves it back to the queue, Esc cancels';
  if (o.refusalReason) return o.refusalReason;
  if (o.setupFailed) return 'Setup failed';
  if (!o.runnerReady && !o.loading) return `${o.messagePrompt} (sent when it is ready)`;
  if (o.running) return o.runningHint;
  return o.messagePrompt;
}


export function SdkComposer({ tips, s, project, workstream, unseen = false, onJump = () => {}, className, above, barStart, statusLine, statusEnd, placeholderWho, placeholder, noReserve, drawer, claudeCode = true, picksModel = claudeCode, agentName = 'Claude', quotes, goals = false, card, offer }: {
  s: SdkChat; project: Project; workstream: string;
  goals?: boolean;
  /** The transcript has output below the fold: the conversation's "↓ new output". */
  unseen?: boolean; onJump?: () => void;
  /** For a view other than the conversation (the file view): a class on the root, what goes above the status line, and what leads the bar. */
  className?: string; above?: React.ReactNode; barStart?: React.ReactNode;
  /** The file view: one fixed-height line in place of the status line, which says everything it has to say there. */
  statusLine?: React.ReactNode;
  /** At the status line's end, on its row: the conversation's repo pill (SessionRepoPill.tsx). Not with statusLine. */
  statusEnd?: React.ReactNode;
  /** Who the placeholder names ("Message <who>…"); the conversation's is the model the picker shows (chat/composer.ts chatAgentName). */
  placeholderWho?: string;
  /** The chat's agent is Claude Code (chat/simpleChat.ts chatAgentOf): another engine's offers no Claude model or effort. */
  claudeCode?: boolean;
  /** It offers the model picker: Claude Code's, and Codex's (chatAgentOf picksModel). */
  picksModel?: boolean;
  /** What the composer's notices call the chat's agent (chatAgentOf), Claude unless another engine runs it. */
  agentName?: string;
  /** The whole placeholder, where the session says what it's for (a review session). */
  placeholder?: string;
  /** No reserved space for the trust note while the history loads (under a file, a row that comes and goes). */
  noReserve?: boolean;
  /** On the composer's top edge, under the status line: the chat's subagents (Subagents.tsx AgentsDrawer). */
  drawer?: React.ReactNode;
  /**
   * Page comment threads the message carries (CommentsCard.tsx): cards in the quote stack, after the quotes. They make
   * the composer something to send even when nothing is typed, and Send (or Enter) hands the quotes and what's typed
   * to `send`, which sends the whole message, or false when it didn't go.
   */
  card?: ComposerCard;
  /** The file's open threads not in the message yet, and Add for all of them (CommentsCard.tsx). */
  offer?: ComposerOffer;
  /** The conversation's quote-replies: the quotes in the message, each with its reply. */
  quotes?: { replies: QuoteReplies; onJump: (q: { text: string; key: string }) => void; hot?: string | null; onHover?: (id: string | null) => void };
  /** The conversation's tip card above the composer; `phone` for the phone layout. Not in the file view. */
  tips?: { phone: boolean };
}) {
  const jumpToBottom = onJump;
  const { refresh = false } = useChatChrome();
  // Multiplayer chat: tell the others this person is typing (nothing in a chat with only its owner).
  useTypingPresence(useChatPeopleContext(), s.text);
  const {
    ringActions,
    box,
    recovery,
    chat,
    sendsLive,
    codexWorking,
    liveChrome,
    remembered,
    trust,
    canTrust,
    effortInput,
    keptEffort,
    loadError,
    trustNoun,
    stored,
    trusting,
    model,
    sessionModel,
    modelPick,
    modelReady,
    modelOpen,
    setModelOpen,
    vercelBox,
    modelOptions,
    effort,
    effortPending,
    chooseModel,
    chooseEffort,
    opening,
    runnerReady,
    showSteps,
    loading,
    reserve,
    text,
    setText,
    composer,
    dictation,
    sendError,
    reclaiming,
    images,
    files,
    boxFiles,
    removeAttachment,
    imageNote,
    onPasteImages,
    send,
    returnToChat,
    attach,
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
    running,
    stopSplit,
    openFull,
    setupFailed,
    showHold,
    status,
    canSend,
    total,
    settingUp,
    takesImages,
    takesFiles,
    takesAttachments,
    attachmentsHeld,
    hasDraft,
    repo,
    sendMode,
    heldMessages,
    removeHeld,
    sendHeldNow,
    heldEditingId,
    heldConfirm,
    editHeld,
    cancelHeldEdit,
    confirmHeldDelete,
    cancelHeldDelete,
    editQueued,
    confirmQueuedDelete,
    cancelQueuedDelete,
    dropQueued,
    queuedConfirm,
    reviewBypass,
    setReviewBypass,
    reviewApprovals,
    reviewApprovalsOn,
  } = s;
  // A shared chat's recipient chip (chat/peopleOnly.ts): People only posts to the people here and starts
  // nothing, so none of a turn's Steer or Queue apply. A card (the file view's page comments) always goes to the agent,
  // and so does a queued edit.
  const po = usePeopleOnlyContext();
  const chipShown = !!po?.shown;
  const toPeople = chipShown && po!.recipient === 'people' && !card && !heldEditingId;
  const [peopleNote, setPeopleNote] = useState<string | null>(null);
  useEffect(() => { setPeopleNote(null); }, [toPeople, project.id, workstream]);
  const chip = useRef<HTMLButtonElement>(null);
  // A people-only post on its way: Enter again waits for it.
  const peoplePosting = useRef(false);
  // Whether this composer is still the chat's: one unmounted while a post was on its way leaves the saved draft to the
  // composer that took over (Devin, #2800).
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [indent, setIndent] = useState(0);
  // The input's first line starts after the chip: indented by its width, measured as its label changes.
  useLayoutEffect(() => {
    const el = chip.current;
    if (!chipShown || !el) { setIndent(0); return undefined; }
    const measure = () => setIndent(Math.max(0, el.offsetLeft + el.offsetWidth + 8 - 16));
    measure();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [chipShown, po?.recipient, card != null]);
  // Queue holds a message sent while the agent works (chat/heldMessages.ts).
  const canSteer = !toPeople && codexWorking && sendGoesLive(chat, sendsLive) && !chat.stopRequested && !chat.compacting;
  const queues = !toPeople && chat.running && (sendMode === 'queue' || (codexWorking && !canSteer));
  const primary = queues ? 'Queue' : canSteer ? 'Steer' : 'Send';
  const codexPrimaryHint = queues ? (canSteer ? 'Enter queues · Steer sends now' : 'Enter queues for the next turn') : 'Enter steers';
  const codexHint = `${codexPrimaryHint} · ${QUEUE_SHORTCUT} queues`;
  const queueLabel = `Queue for the next turn (${QUEUE_SHORTCUT})`;
  const primaryLabel = codexWorking && queues ? queueLabel : primary;
  // A session dragged in from the sidebar goes into the message as a reference to it (chat/sessionRef.ts).
  const refDrop = useSessionRefDrop({ input: composer, text, setText: t => { dictation.onEdit(); setText(t); }, max: MAX_TEXT });
  // Claude's own breakdown for the context ring, from the chat's latest /context (chat/contextBreakdown.ts).
  const breakdown = useMemo(() => latestContextBreakdown(chat.items), [chat.items]);
  // Whether the chat ran subagents, whose calls Claude's total (the ring's cost) includes.
  const withSubagents = useMemo(() => chat.items.some(it => it.kind === 'tool' && isAgentTool(it.name)), [chat.items]);
  // The main thread's own cost beside the total, once every turn's record says it (a box agent with #2058).
  const split = chatCostSplit(chat);
  // Claude's breakdown after every reply: the box sends it when the flag is on, so the ring's hint says it's coming.
  const autoBreakdown = useFlag(FLAGS.chatContextBreakdown, false);
  // The ring's Usage rows: turns, tokens and the last turn's cost, from the turns' records and turn-ends.
  // The price rows (GET /api/usage/prices) let an engine-unpriced turn (a Fireworks Auto one) show its
  // token-priced estimate, labeled ≈, instead of the "no cost" note.
  // Only a turn the engine didn't cost needs a price row, so the rows are asked for once such a turn is in the
  // chat — a composer mounted on a priced session (or in a test) never makes the request.
  const needPrices = useMemo(() => [...Object.values(chat.costs), ...(chat.lastTurn ? [chat.lastTurn] : [])]
    .some(t => t.costUsd == null && t.tokens != null && typeof t.model === 'string' && t.model.length > 0), [chat.costs, chat.lastTurn]);
  const [prices, setPrices] = useState<ModelPrices | null>(null);
  useEffect(() => {
    if (!needPrices) return;
    let on = true;
    modelPrices().then(p => { if (on) setPrices(p); }).catch(() => { /* the note stays */ });
    return () => { on = false; };
  }, [needPrices]);
  const session = useMemo(() => sessionUsage(chat, chat.usage?.model ?? null, prices), [chat.costs, chat.extraUsage, chat.lastTurn, chat.usage?.model, prices]);
  // The chat-wide total carries the same estimates its ≈ label promises: the engine-unpriced
  // turns' token prices, added to Claude's dollars and to the main-thread share (an estimate is
  // the turn's main thread's), so a mixed chat's total is never lower than its Last turn row.
  const estimatesUsd = useMemo(() => estimatedFireworksUsd(chat, prices), [chat.costs, prices]);
  const chatUsd = total == null ? (estimatesUsd > 0 ? estimatesUsd : null) : total + estimatesUsd;
  const ringSplit = split && (estimatesUsd > 0 ? { mainUsd: split.mainUsd + estimatesUsd, totalUsd: split.totalUsd + estimatesUsd } : split);
  // The model the picker shows (the remembered one until history reports), which the placeholder names.
  const shownModel = model ?? (modelReady ? null : remembered?.model ?? null);
  // The ring's breakdown, only while the session it measured is the chat's (a clear, another engine's session, a Resume).
  const reading = currentReading(chat);
  // With neither a reading nor a /context answer, a GPT pick for the next message makes it a Codex context: Codex's line,
  // not Claude's /context hint; a breakdown Claude gave stays until a Codex turn runs (Devin, #2298).
  const who = placeholderWho ?? chatAgentName(shownModel, modelOptions);
  const quoted = quotes?.replies.quotes ?? [];
  // With quotes in it, the main box is for what goes after them.
  const messagePrompt = card ? card.prompt : toPeople ? peopleOnlyPlaceholder(po!) : quoted.length ? 'Anything else…' : placeholder ?? (who ? `Message ${who}…` : 'Message…');
  // What the input says with the chat running: the prompt, and where this send will go — the Codex
  // pick's hint when one is up, else the working hint the send mode names.
  const runningHint = `${messagePrompt} (${codexWorking ? codexHint : workingHint(sendMode, steerWay(chat, sendsLive), sendGoesLive(chat, sendsLive), claudeCode ? null : agentName)})`;
  // Something to send: what's typed and attached, a quote, or a card.
  const drafting = toPeople ? text.trim().length > 0 || quoted.length > 0 : hasDraft || quoted.length > 0 || !!card;
  const goalKey = `${project.id}/${workstream}`;
  // A Restart's source: the person chose to send here anyway, for this view.
  const [sendAnyway, setSendAnyway] = useState(false);
  // Another session (FileChat and a space file keep this composer) starts with the handed-off note again (Bugbot, #2340).
  useEffect(() => { setSendAnyway(false); }, [project.id, workstream]);
  const [openGoal, setOpenGoal] = useState<{ key: string; trigger: 'chip' | 'icon' } | null>(null);
  const goalTrigger = openGoal?.key === goalKey ? openGoal.trigger : null;
  const setGoalOpen = (trigger: 'chip' | 'icon', open: boolean) => {
    setOpenGoal(previous => {
      if (open) return { key: goalKey, trigger };
      return previous?.key === goalKey && previous.trigger === trigger ? null : previous;
    });
  };
  // Whether Claude's sign-in card is drawn (it hides itself once signed in), so a tip waits behind it.
  const [signInShows, setSignInShows] = useState(false);
  // goalEditing is goalControls plus "the save would run": a Codex chat with Codex off still refuses
  // `/goal` attachments (goalControls), but offers no editor whose Save would come back codex-off.
  const canEditGoal = Boolean((chat.goalEditing ?? chat.goalControls) && canSend && !chat.readOnly);
  const showGoalIcon = goals && canEditGoal && isCodexModel(sessionModel);
  // A send takes the quotes out and goes as one message with what's typed after them (chat/quoteReply.ts
  // composeQuoted); if it doesn't go, they come back, and the main box keeps only what was typed there.
  // The composer holds the whole message while it goes, so what's left after tells a refused or failed send (the
  // message back in the box) from one that left it (Queue holds it, quotes and all), which keeps them out.
  // With page comments in it (`card`), Enter sends what's typed, then the comments' own text, which the card's send gets
  // from the server. The quotes wait, kept and unchanged, for the next message (Devin, Bugbot, #2745): folding them into
  // a send that first marks the threads found a new mid-send edge each round (#2745, #2803).
  const sendWithComments = (mode?: Parameters<typeof send>[0]) => (card && canSend && !card.busy ? card.send(text, mode, text) : Promise.resolve(false));
  const sendQuoted = async (mode?: Parameters<typeof send>[0]) => {
    // A queued edit is open (the held list's pencil): the composer's text is the edit's body, not a
    // message. The draft's quote replies stay in the draft they belong to, and an exact "/goal" is
    // text to save, not the goal dialog (Bugbot and Devin on #2612).
    if (heldEditingId) return send(mode);
    if (card) return sendWithComments(mode);
    if (toPeople) return sendToPeople();
    if (goals && (canEditGoal || chat.goal) && !quoted.length && !images.length && !s.files.length && !s.boxFiles.length && text.trim() === '/goal') {
      setText('');
      setGoalOpen(showGoalIcon ? 'icon' : 'chip', true);
      return true;
    }
    if (!quotes || !quoted.length) return send(mode);
    if (!canSend) return false;
    const tail = text;
    const taken = quotes.replies.take();
    const composed = composeQuoted(taken, tail);
    setText(composed);
    const went = await send(mode, composed);
    if (!went && quotesComeBack(s.textNow.current, composed)) { quotes.replies.restore(taken); setText(tail); }
    return went;
  };
  // People only: the words (quotes and all) post to the people here; attachments are the agent's alone.
  const sendToPeople = async () => {
    if (images.length || s.files.length || s.boxFiles.length) {
      setPeopleNote(`People-only messages are text only. Switch to ${po!.agentName} to send attachments.`);
      return false;
    }
    if (peoplePosting.current) return false;
    const taken = quotes && quoted.length ? quotes.replies.take() : null;
    const body = taken ? composeQuoted(taken, text) : text;
    if (!body.trim()) { if (taken) quotes!.replies.restore(taken); return false; }
    if (body.trim().length > PEOPLE_TEXT_MAX) {
      if (taken) quotes!.replies.restore(taken);
      setPeopleNote(`People-only messages are up to ${PEOPLE_TEXT_MAX.toLocaleString()} characters. Shorten it, or switch to ${po!.agentName}.`);
      return false;
    }
    setPeopleNote(null);
    // The words stay in the composer while they post, so a failed post loses nothing (Devin, #2800). Once posted, only
    // what was sent comes out: anything typed meanwhile, after it, stays (Devin, #2800).
    const submitted = text;
    peoplePosting.current = true;
    const went = await po!.post(body.trim()).finally(() => { peoplePosting.current = false; });
    // A failed post's quotes go back to their chat's draft even once the composer has gone, as the words stay in
    // its saved draft (Devin, #2800).
    if (!went) { if (taken) quotes!.replies.restore(taken); return false; }
    if (!mounted.current) return true;
    dictation.onEdit();
    const now = s.textNow.current;
    setText(now.startsWith(submitted) ? now.slice(submitted.length).replace(/^\s+/, '') : now);
    return true;
  };
  // Back from Lab's hold, the message goes as a send's would, quotes and all.
  const returnQuoted = async () => {
    // With a queued edit open the composer is the edit's, not a message: nothing to send along, and the
    // draft's quotes stay where they are (returnToChat sends nothing while an edit is open).
    // A people-only draft is never the agent's: returning brings the session back and leaves the draft (Devin, #2800).
    if (toPeople) { await returnToChat(undefined, { keepDraft: true }); return; }
    if (heldEditingId || !quotes || !quoted.length) { await returnToChat(); return; }
    const tail = text;
    const taken = quotes.replies.take();
    const composed = composeQuoted(taken, tail);
    setText(composed);
    await returnToChat(composed);
    // A hold that wouldn't let go puts the message back in the main box (useSdkChat's restore): the quotes come back.
    if (quotesComeBack(s.textNow.current, composed)) { quotes.replies.restore(taken); setText(tail); }
  };
  const notes = (
    <>
      <DictationNote dictation={dictation} />
      {(takesImages || takesFiles || attachmentsHeld) && imageNote && <div className="chat-composer-note" data-error="">{imageNote}</div>}
      {attachmentsHeld && <div className="chat-composer-note" data-error="" role="status">{attachmentsHeld}</div>}
      {showHold && (
        <TerminalHoldNotice agentName={agentName} busy={reclaiming || opening} onReturn={() => { void returnQuoted(); }} onFullUi={() => { void openFull('terminal-hold'); }} refresh={refresh} />
      )}
      {sendError && <div className="chat-composer-note" data-error="">{sendError}<FireworksKeyLink text={sendError} /></div>}
      {toPeople && (peopleNote ?? po!.error) && <div className="chat-composer-note" data-error="">{peopleNote ?? po!.error}</div>}
      {refDrop.note && <div className="chat-composer-note" data-error="">{refDrop.note}</div>}
      {/* A multiplayer chat's member: what they send runs as its owner (until a send carries its sender's own tokens). */}
      {project.chatMember && (
        <div className="chat-composer-note mpc-runs-as-note">
          {`Messages here run as ${firstName(project.chatMember.ownerName)}: ${firstName(project.chatMember.ownerName)}'s box, GitHub and model spend.`}
        </div>
      )}
      {reviewBypass && <ReviewBypassControl projectId={project.id} workstream={workstream} on={reviewBypass.on} onChange={setReviewBypass} cursor={chatProvider(project, workstream) === 'cursor-chat'} />}
    </>
  );
  // Hand off with Restart, here so every view with this composer (a space file's too) gets it (Bugbot, #2340):
  // a source the box says has handed off is kept to read; a continuation waits for the handoff before its first turn
  // (Devin, #2340), and says so if it never came.
  const peers = s.handoffPeers;
  const wentTo = peers.handedOff ? { workstream: peers.handedOff.to.workstream, title: peers.continuedIn?.workstream === peers.handedOff.to.workstream ? peers.continuedIn.title : null } : null;
  const awaiting = Boolean(peers.continues) && !peers.handoffFrom && !chat.items.length;
  // Written, and nothing sent yet: the first turn is the owner's to send, Continue or their own words (the box sends
  // nothing for them, Security Agent #2339). Only Continue's own text: a draft goes with Send, and starts from it too.
  const written = Boolean(peers.continues) && Boolean(peers.handoffFrom) && !peers.handoffFrom?.failed && !chat.items.length && !chat.running;
  const ready = written && project.role !== 'collaborator';
  // Anyone else waits for the owner to start it: the box refuses their first message (handoff-waiting, Devin #2339).
  // A space file's agent picker stays in reach on both notes, so its reader can pick another agent (Devin, #2340).
  const picker = barStart ? <div className="chat-handed-off-picker">{barStart}</div> : null;
  // A tip shows only with nothing else asking for the person. The read-only trust
  // note is information, not a request, so a tip shows beside it.
  const { user, updatePreferences: savePreferences } = useAuth();
  const tipBlocked = Boolean(peers.handoffFrom) || signInShows || heldMessages.length > 0
    || status.tone === 'approval' || Boolean(loadError || settingUp || showHold || recovery || stored);
  const tipCtx = useMemo(() => (tips && user ? { user, project, chat, trust: trust ?? null, claudeCode, savePreferences } : null), [tips, user, project, chat, trust, claudeCode, savePreferences]);
  if (wentTo && !sendAnyway) {
    return (
      <div className={className ? `chat-bottom ${className}` : 'chat-bottom'}>
        <HandedOffNote to={wentTo} onOpen={() => s.navigate(chatHref(project.id, wentTo.workstream))} onSendAnyway={() => setSendAnyway(true)} />
        {picker}
      </div>
    );
  }
  if (awaiting || (written && !ready)) {
    return (
      <div className={className ? `chat-bottom ${className}` : 'chat-bottom'}>
        <div className="chat-handed-off" role="status"><div className="chat-handed-off-text">
          {project.role !== 'collaborator'
            ? <><b>Waiting for the handoff.</b><div>Once it's written, this session starts from it when you send.</div></>
            : <><b>Waiting for its owner.</b><div>This session starts from the handoff with its owner's first message.</div></>}
        </div></div>
        {picker}
      </div>
    );
  }
  return (
    <div className={className ? `chat-bottom ${className}` : 'chat-bottom'}>
      {above}
      {tips && <ComposerTip ctx={tipCtx} blocked={tipBlocked} phone={tips.phone} />}
      {ready && peers.handoffFrom?.held !== false && (
        <div className={`chat-handoff-ready ${LP_THEME}`} role="status">
          <div className="chat-handed-off-text"><b>The handoff is ready.</b><div>This session starts from it with your first message: Continue, or say what to do first.</div></div>
          {/* Continue's own text only: a draft (its words or its attachments) goes with Send, and starts from it too (Devin, #2340). */}
          <Button variant="primary" size="small" className="chat-handoff-continue" isDisabled={!canSend || s.handoffChecking || Boolean(s.text.trim()) || images.length + files.length + boxFiles.length > 0} onPress={() => { void s.continueFromHandoff(); }}>Continue</Button>
        </div>
      )}
      {ready && peers.handoffFrom?.held === false && peers.handoffFrom.body && (
        // The box's agent restarted before the first turn, and forgot the handoff (it reads in only what it kept itself):
        // the owner can send it as their own words instead, seen before it goes (Devin, #2339).
        <div className={`chat-handoff-ready ${LP_THEME}`} role="status">
          <div className="chat-handed-off-text"><b>The box no longer holds the handoff.</b><div>Its agent restarted, so your first message won't include it. Put it in the message to start from it.</div></div>
          <Button variant="primary" size="small" className="chat-handoff-continue" isDisabled={!canSend || Boolean(s.text.trim())} onPress={() => setText(`${CONTINUE_TEXT}\n\n${peers.handoffFrom!.body}`)}>Put it in the message</Button>
        </div>
      )}
      {unseen && <button type="button" className="chat-jump" onClick={jumpToBottom}>↓ new output</button>}
      {/* By the engine the next message runs on: none for a GPT pick (Codex, on Bedrock through termag's gateway), and Claude's
          for a Claude pick in a Codex chat. A chat member's turns run on the owner's login, which only the owner can sign in
          (the claude-login routes answer 404 to a member), so a member never sees the card. */}
      {!project.chatMember && claudeSignInFor(chatProvider(project, workstream), shownModel) && (
        // A stored transcript reads without the box; its sign-in waits for a send.
        <ClaudeLoginCard projectId={project.id} instanceId={project.instanceId} owner={project.role !== 'collaborator'} enabled={!stored} box={box?.status}
          hostShowsBox={Boolean(loadError || settingUp || showHold || recovery)} authFailure={chat.authFailure} onShown={setSignInShows} />
      )}
      {/* A live turn's tier counts for the owner only: a sharee's own turns stay read-only, whatever the owner's ran. */}
      {showsTrustNote({ reserve, noReserve, trust, reviewApprovals: reviewApprovalsNow(reviewApprovals, chat.reviewTier, project.role !== 'collaborator', reviewApprovalsOn) }) && (
        // A session kept read only on its own says so: from a fresh fetch it stays
        // so; else, once its project is trusted, its owner gives this session full access, a step of its own.
        <div className="chat-trust" role={reserve ? undefined : 'note'} aria-hidden={reserve || undefined} data-reserved={reserve || undefined}>
          {trust?.sessionReadOnly === 'fetched' ? (
            <span>{agentName} can read {repo ?? 'this project'} but can't run commands or edit files: this session started read only from freshly fetched code, and stays read only.</span>
          ) : trust?.sessionReadOnly === 'picked' && trust.projectTrusted ? (
            <>
              <span>{agentName} can read {repo ?? 'this project'} but can't run commands or edit files: this session is kept read only.</span>
              {canTrust
                ? (
                  // LaunchPad's Button (a new control); the note's older Trust button beside the other case is hand-rolled.
                  <Button variant="default" size="small" className={LP_THEME} onPress={trustSession} isDisabled={trusting || liveChrome == null}>
                    {/* An orchestrator kept on the session (or its project's) starts with full access: the lift says so. */}
                    {trusting ? 'Giving it full access…' : trust.orchestratorOnLift ? 'Give this session full access and turn on the orchestrator' : 'Give this session full access'}
                  </Button>
                )
                : <span className="chat-trust-note">Only the project's owner can change it.</span>}
            </>
          ) : (
            <>
              <span>{agentName} can read {repo ?? 'this project'} but can't run commands or edit files in this session until the {trustNoun} is trusted.</span>
              {canTrust || (reserve && project.role !== 'collaborator')
                ? <button type="button" className="btn-tiny" onClick={trustRepo} disabled={trusting || liveChrome == null} tabIndex={reserve ? -1 : undefined}>{trusting ? 'Trusting…' : `Trust this ${trustNoun}`}</button>
                : <span className="chat-trust-note">Only the project's owner can trust it.</span>}
            </>
          )}
        </div>
      )}
      {/* The chrome refresh's notes sit above the composer, past its rounded corner; none, no line. */}
      {refresh && <div className="chat-composer-notes" data-above="">{notes}</div>}
      {/* Who else is typing, on its own line above the agent's status (multiplayer chat). */}
      <TypingLine />
      {statusLine ?? (
        <div className="chat-status-row">
          <div className="chat-status" data-tone={status.tone === 'idle' || status.tone === 'off' ? status.tone : status.tone === 'error' || status.tone === 'approval' ? 'offline' : showSteps && !runnerReady ? 'setup' : 'working'} role="status" aria-live="polite" title={status.text}>
            {!recovery && chat.running && status.tone === 'working' && <span className="sdk-spinner" aria-hidden="true" />}{status.text}
          </div>
          {statusEnd}
        </div>
      )}
      {drawer}
      <HeldMessages held={heldMessages} running={chat.running} editing={s.heldEditingId} confirming={s.heldConfirm?.id ?? null} canEdit={canSend}
        onEdit={editHeld} onDelete={confirmHeldDelete} onCancelEdit={cancelHeldEdit} onSendNow={() => { void sendHeldNow(); }} />
      {/* One surface: the images, the text, and a bar with the model on the left and
          attach, dictate and send (or stop) on the right. Send shows once there is
          something to send. */}
      <form className="chat-composer" onSubmit={e => { e.preventDefault(); void sendQuoted(); }} {...(canSend ? refDrop.handlers : {})} data-ref-drop={refDrop.over || undefined} data-people-only={toPeople || undefined}>
        {/* With page comments up (`card`), Enter sends them alone: the quotes wait, kept and unchanged, for the next message
            (Devin, Bugbot, #2745). The comments are cards shaped as quotes are, a stack of their own, under the file's offer. */}
        {quotes && <QuoteCards replies={quotes.replies} onJump={quotes.onJump} hot={quotes.hot ?? null} onHover={quotes.onHover} onSend={() => { void sendQuoted(); }} main={composer} disabled={!canSend || !!card} />}
        {offer && <CommentOffer count={offer.count} inMessage={offer.inMessage} onAdd={offer.onAdd} disabled={!!card?.busy} />}
        {card && <CommentCards comments={card.comments} disabled={card.busy} />}
        {card?.error && <div className="chat-composer-note" data-error="" role="alert">{card.error}</div>}
        {(takesImages || takesFiles || attachmentsHeld || images.length > 0 || files.length > 0 || boxFiles.length > 0) && <ComposerImages images={images} files={files} boxFiles={boxFiles} onRemove={removeAttachment} />}        {(() => { const input = (<textarea
          ref={composer}
          className="chat-input"
          style={chipShown && indent ? { textIndent: indent } : undefined}
          value={text}
          onChange={e => { dictation.onEdit(); setText(e.target.value.slice(0, MAX_TEXT)); }}
          onPaste={takesImages || takesFiles ? onPasteImages : undefined}
          onKeyDown={e => {
            // Editing a queued message (the held list's pencil): Escape cancels the edit, before anything
            // else here reads the key, and the queue comes back as it was.
            if (heldEditingId && e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); cancelHeldEdit(); return; }
            if (dictation.onKeyDown(e)) return;
            // Some IMEs report key code 229 even when isComposing is false.
            if (codexWorking && e.key === 'Enter' && e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey
              && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              if (drafting) void sendQuoted('queue');
              return;
            }
            // ↑ at the very start goes up to the last quote's reply.
            if (quoted.length && e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
              const replies = e.currentTarget.form?.querySelectorAll<HTMLTextAreaElement>('.chat-quote-reply');
              const last = replies?.[replies.length - 1];
              if (last) { e.preventDefault(); last.focus(); last.setSelectionRange(last.value.length, last.value.length); return; }
            }
            if (isSendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void sendQuoted(); }
          }}
          placeholder={toPeople ? messagePrompt : composerPlaceholder({ editing: heldEditingId, refusalReason: s.sendRefusal?.reason ?? null, setupFailed, runnerReady, loading, running: chat.running, messagePrompt, runningHint })}
          title={codexWorking && !toPeople ? codexHint : undefined}
          rows={1}
          // People only posts whatever the box is doing (asleep, setting up), so only the agent's send can be shut.
          disabled={toPeople ? false : !canSend}
        />);
          // A shared chat: who the message goes to, inline at the start of the text (PeopleOnly.tsx).
          return chipShown ? (
            <div className="pom-field">
              <RecipientChip chipRef={chip} recipient={card || heldEditingId ? 'agent' : po!.recipient} agentName={po!.agentName} disabled={!!card || !!heldEditingId}
                onChange={r => po!.setRecipient(r)} onClosed={() => { setTimeout(() => composer.current?.focus(), 0); }} />
              {input}
            </div>
          ) : input; })()}
        <div className="chat-composer-bar">
          {barStart}
          {/* A multiplayer chat's member sends on the chat's model, which only its owner picks. */}
          {picksModel && project.chatMember && (
            <span className="chat-composer-note mpc-model-note" title="Only the chat's owner changes its model">
              {modelOptions.find(o => o.id === (s.chrome.model ?? shownModel))?.label ?? agentName}
            </span>
          )}
          {picksModel && !project.chatMember && (
            <ModelPicker model={shownModel} options={modelOptions} onChange={chooseModel} open={modelOpen} onOpenChange={setModelOpen} disabled={!modelReady}
              effort={effortInput ? effort : null} onEffortChange={chooseEffort} switchNote vercelBox={vercelBox} />
          )}
          {(modelPick || (effortInput && effortPending)) && <span className="chat-composer-note">From your next message</span>}
          {/* An ask thread's kept effort (termag ask --effort): its asks run at it; this composer's own effort is per message. */}
          {keptEffort && !modelPick && <span className="chat-composer-note">Asks here run at {chatEffortLabel(keptEffort as ChatEffortId)} effort</span>}
          <div className="chat-compose-actions">
            {/* Feedback about termag, to the team, not the agent. */}
            <FeedbackButton projectId={project.id} workstream={workstream} />
            <ContextRing usage={chat.usage} costUsd={chatUsd} sinceClearedUsd={costSinceCleared(chat, t => (t ? estimatedFireworksCost(t, prices) ?? 0 : 0))} compactedFrom={chat.compactedFrom ?? null}
              breakdown={breakdown} claudeCode={claudeCode} reading={reading} autoBreakdown={autoBreakdown} codex={ringIsCodex({ contextFrom: chat.usage?.contextFrom, reading: reading != null, breakdown: breakdown != null, codexPick: isCodexModel(shownModel) })}
              withSubagents={withSubagents} split={ringSplit} session={session} actions={ringActions} autoCompacts={claudeCode} />
            {(takesAttachments || reserve) && (
              <ComposerAttach onFiles={picked => { void attach(picked); }} disabled={!(takesImages || takesFiles)} reserved={!(takesImages || takesFiles) && !takesAttachments} />
            )}
            {showGoalIcon && <ChatGoalControl key={goalKey} goal={chat.goal} running={chat.running} canEdit iconOnly
              open={goalTrigger === 'icon'} onOpen={open => setGoalOpen('icon', open)} send={s.sendGoal} />}
            <DictationButton dictation={dictation} disabled={!canSend} />
            {/* Stop and Send share one slot that is never narrower than a button, so neither one
                coming or going moves the ring and its popover. */}
            <div className="chat-compose-end">
            {running && refresh && <ComposerStop s={s} />}
            {running && !refresh && control === 'split' && (
              <div className="chat-stop-split" ref={stopSplit}>
                <button type="button" className="chat-stop-btn chat-stop-main" onClick={mainStop} aria-label="Stop" title={stopTitle(background, 'split', agentName)}>
                  <StopIcon />
                </button>
                <button
                  type="button"
                  className="chat-stop-caret"
                  aria-label="More ways to stop"
                  aria-haspopup="menu"
                  aria-expanded={stopMenu}
                  onClick={() => setStopMenu(m => !m)}
                ><span className="chat-compose-caret" aria-hidden="true" /></button>
                {stopMenu && (
                  <div className="chat-stop-menu" role="menu">
                    <button type="button" role="menuitem" onClick={() => requestStop('all')}>
                      <span className="chat-stop-menu-label">Stop everything</span>
                      <span className="chat-stop-menu-hint">{background.length ? `Also ends ${background.length === 1 ? 'the background task' : `the ${background.length} background tasks`}` : 'Ends the turn and anything it starts in the background'}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            {running && !refresh && control === 'background' && (
              <button type="button" className="chat-stop-btn chat-stop-wide" onClick={mainStop} title={stopTitle(background, control, agentName)}>
                <StopIcon /><span>Stop background work</span>
              </button>
            )}
            {running && !refresh && control === 'plain' && (
              <button type="button" className="chat-stop-btn" onClick={mainStop} aria-label="Stop" title={stopTitle(background, control, agentName)}>
                <StopIcon />
              </button>
            )}
            {drafting && canSteer && (
              <Button type="button" size="small" variant="default" className={`${LP_THEME} chat-delivery-btn`} onPress={() => void sendQuoted(queues ? 'steer' : 'queue')} isDisabled={!canSend}
                aria-label={queues ? 'Steer the running turn' : queueLabel}>{queues ? 'Steer' : 'Queue'}</Button>
            )}
            {drafting && (canSteer ? (
              <Button type="submit" size="small" variant="primary" className={`${LP_THEME} chat-delivery-btn`} aria-label={primaryLabel}
                isDisabled={!canSend}>{primary}</Button>
            ) : (
              <button type="submit" className="chat-send-btn" aria-label={toPeople ? 'Send to people only' : primaryLabel} title={toPeople ? 'Send to people only (Enter)' : queues ? 'Queue: sent when this turn ends (Enter)' : `${primary} (Enter)`} disabled={toPeople ? false : !canSend}>
                <SendIcon />
              </button>
            ))}
            </div>
          </div>
        </div>
      </form>
      {goals && <ChatGoalControl key={goalKey} goal={chat.goal} running={chat.running} canEdit={canEditGoal}
        open={goalTrigger === 'chip'} onOpen={open => setGoalOpen('chip', open)} send={s.sendGoal} />}
      {/* Hand off: here, beside the ring that opens it, so every view with this composer has it (a space file's
          too); the session's ⋯ menu opens the same one (Bugbot, Devin, #2323). */}
      {s.handoff?.open && (
        <HandoffDialog agentName={s.handoff.agentName} modes={s.handoff.modes} busy={s.handoff.busy} error={s.handoff.error} onStart={s.handoff.onStart} onClose={s.handoff.onClose}
          // Restart's pick is the composer's own model and effort picker, with its options (11-24).
          // The chat's own model, not an unsent pick (that one is a valid destination: Devin, #2340); the destination's
          // effort shown whatever this chat takes.
          // The chat's own model, whatever the composer has picked for the next message: Restart is for another (Bugbot, #2340).
          picker={{ options: modelOptions, current: s.chrome.model ?? (modelPick ? null : shownModel), effort: effortInput ? effort : 'default', vercelBox }} />
      )}
      {confirmStop && createPortal(
        <ConfirmDialog
          message={confirmStop === 'turn' ? <>
            Stop {agentName}? Background commands keep running, but {subagents.length === 1 ? 'the background subagent ends' : `the ${subagents.length} background subagents end`} with the stop:
            <ul className="chat-stop-tasks">{subagents.map((t, i) => <li key={i}>{t.description}</li>)}</ul>
          </> : <>
            Stop {agentName}? This ends the turn now, and with it {background.length === 1 ? 'the background task' : `the ${background.length} background tasks`} it started:
            <ul className="chat-stop-tasks">{background.map((t, i) => <li key={i}>{t.description}</li>)}</ul>
            A <code>termag ask</code> among them stops waiting, but the ask keeps running on its box (its commits still open a draft PR); its reply won't come back to this session.
          </>}
          confirmLabel={confirmStop === 'turn' ? 'Stop' : 'Stop everything'}
          onConfirm={() => { const scope = confirmStop; setConfirmStop(null); stop(scope); }}
          onCancel={() => setConfirmStop(null)}
        />,
        document.body,
      )}
      {/* Deleting a queued message asks first (the held list's trash can): while the dialog is open the
          queue is paused — nothing sends, however the turn ends — until it is accepted or cancelled.
          Closing the tab lifts the pause with it; the list itself is kept (chat/heldMessages.ts). */}
      {heldConfirm && createPortal(
        <ConfirmDialog
          message={<>Delete the queued message “{heldConfirm.preview}”? This can't be undone.</>}
          confirmLabel="Delete"
          onConfirm={() => { const id = heldConfirm.id; cancelHeldDelete(); removeHeld(id); }}
          onCancel={() => cancelHeldDelete()}
        />,
        document.body,
      )}
      {/* A queued bubble's delete (the transcript's queued message, chat-queue-edit-v1): the same
          confirmation, with the box's queue held by the lease while it is open. On Delete the box
          drops the message and the bubble comes down. */}
      {queuedConfirm && createPortal(
        <ConfirmDialog
          message={<>Delete the queued message “{queuedConfirm.preview}”? This can't be undone.</>}
          confirmLabel="Delete"
          onConfirm={() => { void dropQueued(); }}
          onCancel={() => cancelQueuedDelete()}
        />,
        document.body,
      )}
      {/* A line kept under the composer for its notes, so one appearing doesn't push it up. */}
      {!refresh && <div className="chat-composer-notes">{notes}</div>}
    </div>
  );
}
