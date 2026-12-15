// One SDK chat in the simple UI: a workstream whose Claude runs in the box's
// chat runner (agent/chat-runner.js). History comes from Claude's session
// file on the box (GET …/chat), live events from the status socket
// (chat/chatEvents.ts); both go through one reducer (chat/sdkChat.ts) into
// markdown bubbles, tool cards and one status line. While the chat comes up
// it narrates the box, the clone and Claude (chat/newChat.ts setupSteps), and
// a first message waits in the same storage-backed queue the pane chat uses
// (chat/useQueuedMessage.ts) until the runner can take it. The chat's state
// is useSdkChat's and its composer SdkComposer, shared with the file view.
import { HandoffCard, HandoffRequestLine, HandoffStartCard } from './HandoffTranscript';
import { handoffGroups, handoffShown, type HandoffTurn } from '../../chat/handoff';
import { HeadingStoreContext } from '../../chat/toolGroupHeadings';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import { Button, IconButton } from '@launchpad-ui/components';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { StartBoxNotice } from '../../components/StartBoxNotice';
import { Dialog } from '../../components/Dialog';
import { announceChatsChanged, archiveBoxNotice, clearRunningBox, dismissRunningBoxNotice, dropLastActiveProject, parkedPowerError, runningBoxFromNotice, saveRunningBox, stillRunningWorkspaceHref } from '../../chat/archive';
import { LAST_ACTIVE_PROJECT_KEY, useProjects } from '../../contexts/ProjectContext';
import { chatsApi, heldImageUrl, instancesApi, projectsApi, visitsApi } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import { GithubRefContext } from '../../chat/githubRefs';
import { Markdown } from '../../chat/Markdown';
import { CodeFenceContext } from '../../chat/codeFence';
import { GenUiChatContext, GenUiItemContext, renderGenUiFence, type GenUiChat } from '../../chat/genui/SpecFence';
import { ActionBubble } from '../../chat/genui/ActionBubble';
import { parseActionMessage, sentSurfaces } from '../../chat/genui/action';
import { preLaunchTail } from '../../chat/newChat';
import { parsePane } from '../../chat/paneChat';
import { commandLine, formatCost, groupTurns, loadsEarlier, chatGroupKey, earlierStart, TRANSCRIPT_WINDOW, transcriptWindow, windowStart, windowStartAfterPage, type ChatGroup, type ChatItem, type ChatState, tasksLine } from '../../chat/sdkChat';
import { modelPrices } from '../../chat/modelPrices';
import type { ModelPrices } from '../../chat/sessionUsage';
import { SetupSteps } from '../../chat/SetupSteps';
import { isRunName } from '../../utils/workstreamChoices';
import { groupToolRuns } from '../../chat/toolRuns';
import { SkillCard, ToolCard, ToolResultContext, ToolRun } from './ToolCards';
import { MessageStamp, ReplyMeta, replyStamp, replyStampTimes, userStamp, useStampLayout } from './ChatTimes';
import { ChatError, HotBoxNotice, UnsentMessages } from './TranscriptNotices';
import { ApprovalCard, ChatApprovalNotesContext, ChatOwnerContext } from './ApprovalCard';
import { QuestionCard } from './QuestionCard';
import { dismissHotBoxNotice, readHotBoxNotice } from '../../chat/hotBoxNotice';
import { ReadOnlyChip, ReadOnlyTurnLine, ReadOnlyTurnLineFor, type ReadOnlyAgent } from './ReadOnlyTurnNotice';
import { chatNoticeAgentName } from '../../chat/composer';
import { chatAgentOf, chatHref, chatProvider, fullUiHref, repoSlug } from '../../chat/simpleChat';
import { parseSessionMessage } from '../../chat/sessionMessage';
import { SessionMessageBubble } from './SessionMessageBubble';
import { AskCompletionLinks, AskCompletionNotice, askCompletionLinks, parseAskCompletion } from './AskCompletionNotice';
import { recordLabOpened, type LabOpenedFrom } from '../../chat/labOpened';
import { useIsPhoneDevice } from '../../chat/useIsPhoneDevice';
import { desktopSessionHref, expectDesktopOpen, openDesktopLink } from '../../chat/desktopLinks';
import { useCapture } from '../../chat/useCapture';
import { FollowBottomContext, useFollowBottom } from '../../chat/useFollowBottom';
import { useTranscriptFocus } from '../../chat/transcriptFocus';
import { MessageImages, MessageTextFiles } from '../../chat/ChatImages';
import { chatCostEstimated } from '../../chat/sessionUsage';
import { splitTextFiles } from '../../chat/chatTextFiles';
import type { Project } from '../../types';
import { FLAGS, useFlag } from '../../flags';
import { ChatHistoryButton, ChatMoreButton, SidePanelButton, useChatChrome } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { useProvideScreenCommands } from '../../chat/screenCommands';
import { ProjectCrumb, SessionHeader, useOwnProject } from './SessionHeader';
import { headerCostFigure, SessionSpend, spendMenuAction, useSessionSpendOn, useSessionSpendView } from './SessionSpend';
import { BoxResizeLaunchPad } from './BoxResizeLaunchPad';
import { currentSizeLabel, offersResize, resizeBadge } from '../../utils/boxResize';
import { useResizeSizes } from '../../hooks/useBoxResize';
import { useReviewOf, useReviewsData } from './reviewsData';
import { renderReviewFence, ReviewCardContext, type ReviewCardSession } from './ReviewCard';
import { PostControl } from './PostReviewDialog';
import { FollowUpCard } from './FollowUpCard';
import { FollowUpStrip } from './FollowUpStrip';
import { catchUpCheckout } from '../../chat/reviewCheckout';
import { REVIEW_DIFF_MARK, REVIEW_FORMAT_MARK, TERMAG_NOTE } from '../../chat/reviewCard';
import { FollowUpdateEvent, splitFollowUpdate } from '../../chat/followUpdate';
import { approvedSince, type PostedRound } from '../../chat/reviews';
import type { CodeFence } from '../../chat/codeFence';
import { SessionContextCard } from './SessionContextCard';
import { CardAgentsSection } from './CardAgents';
import { AgentsNeedYou } from './AgentsNeedYou';
import { useChatAgents } from '../../chat/useChatAgents';
import { waitingOpensAs, withWaitingState } from '../../chat/agentsWaiting';
import type { InboxRow } from '../../mobile/inbox';
import { useSimpleDataIfAny } from './simpleData';
import type { MenuAction } from './ContextMenu';
import { AgentIcon } from './OpenItems';
import { workstreamTip } from '../../chat/explorerAgents';
import { branchChip, sessionTitle, workstreamTitle } from '../../chat/sessionTitle';
import { useDocumentTitle } from '../../chat/useDocumentTitle';
import { ChatSpaceChip } from './SpaceSwatch';
import { ChatBoxTag } from './ChatBoxTag';
import { SdkComposer } from './SdkComposer';
import { useBesideChatHandle } from './CommentsCard';
import { SessionRepoPill } from './SessionRepoPill';
import { errorOf, useSdkChat } from './useSdkChat';
import { UserMessageText } from '../../chat/UserMessageText';
import { QuoteJumpContext } from '../../chat/BubbleQuote';
import { QUOTE_KEY_ATTR } from '../../chat/quoteReply';
import { useQuoteJump } from '../../chat/useQuoteJump';
import { useQuoteMarks } from '../../chat/useQuoteMarks';
import { useQuoteReplies } from '../../chat/quoteComposer';
import { useQuoteSelection } from '../../chat/useQuoteSelection';
import { QuoteChip, QuoteMarks } from './QuoteReply';
import { formatTokens } from '../../chat/contextUsage';
import { recentSubagents, subagentsOf, type SubagentView } from '../../chat/subagents';
import { subagentStore, useShownSubagent } from '../../chat/subagentStore';
import { AgentsCardSection, AgentsDrawer, SubagentsContext, type SubagentsUi } from './Subagents';
import { AsksCardSection, AsksContext, AsksDrawer } from './Asks';
import { useAsksUi } from '../../chat/useChatAsks';
import { askStore, askTabId, askThreadOf } from '../../chat/askStore';
import { askAgentName, recentAsks, type AskView } from '../../chat/asks';
import { ChatPeopleContext, ChatSendersContext, useChatPeople, useChatSenders } from '../../chat/useChatPeople';
import { PeopleOnlyContext, usePeopleOnly, usePeopleOnlyContext, withPeopleOnly } from '../../chat/peopleOnly';
import { AlsoReadLine, PeopleOnlyTag } from './PeopleOnly';
import { boxLineShows, ChatBoxLine, ChatOnBox, chatBoxState, heldNote, MessageHead, senderHead, unnamedOthers, userHead } from './ChatTranscriptPeople';
import { keepDraftAtLoss } from '../../chat/chatUnsent';
import { onChatRemoved, reloadChatMemberships } from '../../chat/chatMemberships';
import { boxWords } from './ChatPeople';
import { answersApprovals, chatHasOthers, firstName, watchedApprovalStatus } from '../../chat/chatPeople';
import { useAuth } from '../../contexts/AuthContext';
import { FireworksKeyLink } from '../../chat/fireworksKey';
import { ChatPeopleControls } from './ChatPeople';
import { ReplyFileChips } from './ReplyFileChips';
import { SummarySeedCard, SummarySourceContext } from './InviteFromSummary';
import { seedKeyOf, summarySeedNameOf, summarySeedOf } from '../../chat/summarySeed';

let lastVisitedProjectId: string | null = null;

// Where an existing chat's transcript will be while its history loads: a few
// prompt and reply shapes in the transcript's own layout, so nothing moves
// when the real one arrives and nothing says the chat is being set up.
function TranscriptSkeleton() {
  return (
    <div className="chat-skeleton" aria-hidden="true">
      {[[62, 88, 74, 40], [48, 92, 66]].map((reply, i) => (
        <React.Fragment key={i}>
          <div className="sdk-user"><div className="chat-skeleton-bubble" /></div>
          <div className="chat-skeleton-reply">
            {reply.map((w, j) => <div key={j} className="chat-skeleton-line" style={{ width: `${w}%` }} />)}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}

const NO_ASKS: ReadonlyMap<string, AskView> = new Map();

/** The chip a review session's first message shows for the card format it asks for (the text after the mark). */
function ReviewFormatChip({ text }: { text: string | null | undefined }) {
  if (!text?.includes(REVIEW_FORMAT_MARK)) return null;
  // The card's format is the chip's tooltip; a review chat's diff after it (reviewDiffBlock) is only named.
  const [format, diff] = text.split(REVIEW_FORMAT_MARK)[1].split(REVIEW_DIFF_MARK);
  return <div className="rv-format-chip" title={format}>and the findings as a review card{diff !== undefined ? ", with the PR's diff" : ''}</div>;
}

/**
 * A queued bubble's edit and delete (chat-queue-edit-v1): a message the box holds behind the turn,
 * addressed by the send id it went with, while the box's agent takes it. The view provides the two
 * handlers; nothing here renders where they are absent (an older box, the ask tab's own bubbles).
 */
const QueuedEditContext = React.createContext<{ edit: (item: { key: string; text: string; sendId?: string }) => void; confirmDelete: (item: { key: string; text: string; sendId?: string }) => void } | null>(null);

function QueuedEditButtons({ item }: { item: Extract<ChatItem, { kind: 'user' }> }) {
  const acts = React.useContext(QueuedEditContext);
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  if (!acts) return null;
  const name = item.text.trim().split('\n')[0] ?? '';
  const label = name.length > 60 ? `${name.slice(0, 59)}…` : name;
  return (
    // The lp-theme class maps LaunchPad's colour tokens to the theme's (the held list's
    // section carries it too): without it the icons' fill has no token and falls back to
    // the sprite's default black — black on the bubble's dark background (the person, on #2618).
    <div className={`sdk-user-queued-acts ${LP_THEME}`}>
      <IconButton icon="edit" size="small" variant="minimal" className="sdk-queued-edit"
        aria-label={`Edit queued message: ${label}`} onPress={() => acts.edit(item)} />
      <IconButton icon="delete" size="small" variant="minimal" className="sdk-queued-delete"
        aria-label={`Delete queued message: ${label}`} onPress={() => acts.confirmDelete(item)} />
    </div>
  );
}

export function ItemView({ item, onRetry, onResume, projectId, workstream, showStamp = true, readOnlyAgent }: {
  item: ChatItem; onRetry?: () => void; onResume?: () => void; projectId: string; workstream: string;
  /** Whether a message shows its stamp (ChatTimes.tsx): off for the desktop (Mac) thread view, which the stamp work left alone. */
  showStamp?: boolean;
  /** Who a read-only turn's line names; absent, the workstream's engine names it (ReadOnlyTurnLineFor). */
  readOnlyAgent?: ReadOnlyAgent;
}) {
  // With subagents on, a background agent's end is its row's to say (Subagents.tsx).
  const agents = React.useContext(SubagentsContext);
  // A generative-UI answer (chat/genui/action.ts) reads as what was done, not as its payload.
  const action = React.useContext(GenUiChatContext) && item.kind === 'user' ? parseActionMessage(item.text) : null;
  // When it was sent, beside it on hover or focus (chat.css .sdk-stamp); a message with no time of its own has none.
  // Memoized so a transcript streaming into its last reply, which redraws every group, keeps MessageStamp memoized too.
  const stamp = React.useMemo(() => (showStamp && item.kind === 'user' ? userStamp(item) : null), [item, showStamp]);
  // Multiplayer chat: who sent it, from the runner's sender line: named as People names them now, or by the line's own
  // name for someone no longer in it (removed, or left), whose messages keep their name. The line is the runner's alone:
  // the orchestrator defuses a typed one (#2688), as it names a held message's sender.
  const senders = React.useContext(ChatSendersContext);
  const seedCtx = React.useContext(SummarySourceContext);
  const head = item.kind === 'user' ? userHead(senders, item) : null;
  // Who the "also read" line names: the chat's agent (chat/peopleOnly.ts).
  const po = usePeopleOnlyContext();
  const peopleAgent = po?.agentName ?? 'The agent';
  // The also-read line points at people-only messages above it, so it waits for them: not before the list has come in,
  // and never for a viewer who can't see them (Termy, 2026-12-10 spot check).
  const peopleShown = (po?.messages.length ?? 0) > 0;
  switch (item.kind) {
    case 'user': {
      // A chat started from a summary: its seed, the owner's first message (seedKeyOf), is the summary card.
      const seed = seedCtx.seedKey != null && item.key === seedCtx.seedKey ? summarySeedOf(item.text) : null;
      if (seed) return <SummarySeedCard summary={seed} told={summarySeedNameOf(item.text)} head={head} senders={senders} />;
      // An automatic ask completion also uses the generic termag note prefix.
      const notice = item.images?.length ? null : parseAskCompletion(item.text ?? '');
      if (notice) return <AskCompletionNotice notices={notice} queued={item.pending && item.queued} />;
      // termag's own note into a review session (Check the fixes) reads as an event, not as the user's words.
      if (item.text?.startsWith(TERMAG_NOTE)) {
        // A session follow's update (chat/followUpdate.tsx): its line, and what the agent was told folded under it.
        const follow = splitFollowUpdate(item.text.slice(TERMAG_NOTE.length));
        if (follow) return <FollowUpdateEvent headline={follow.headline} body={follow.body} />;
        return <div className="rv-event" role="note">{item.text.slice(TERMAG_NOTE.length).split(REVIEW_FORMAT_MARK)[0]}</div>;
      }
      // Text files the message carries (chat/chatTextFiles.ts) show as chips, live and from the history alike.
      const { text, files, boxFiles } = splitTextFiles(item.text ?? '');
      // A message another of the person's sessions sent with `termag send`: its own bubble,
      // once confirmed against the whole turn's text. `termag send` attaches nothing, so a turn with images, text
      // files or box files is a typed one, whatever its text says: plain, so nothing rides under a confirmed sender.
      const attached = !!item.images?.length || files.length > 0 || !!boxFiles;
      const sent = action || attached ? null : parseSessionMessage(item.text);
      // A people-only message (chat/peopleOnly.ts): to the people here, never the agent's, in its own plain bubble.
      if (item.peopleOnly) {
        return (
          <div className="sdk-user mpc-user" data-people-only="" data-others={(head && !head.mine) || undefined}>
            {head && <MessageHead head={head} at={item.at} tag={<PeopleOnlyTag />} />}
            <div className="sdk-user-bubble"><UserMessageText text={item.text} /></div>
          </div>
        );
      }
      return (
        <div className={head || unnamedOthers(senders, item) ? 'sdk-user mpc-user' : 'sdk-user'} data-pending={item.pending || undefined} data-others={(head && !head.mine) || unnamedOthers(senders, item) || undefined}>
          {head && <MessageHead head={head} at={item.at} />}
          {item.images?.length || files.length || boxFiles ? <MessageImages images={item.images ?? []} files={files} boxFiles={boxFiles} projectId={projectId} workstream={workstream} /> : null}
          {/* The bubble is quotable (chat/quoteReply.ts QUOTE_KEY_ATTR): a quote-reply can quote the person's own words. */}
          {sent ? <SessionMessageBubble text={item.text ?? ''} message={sent} projectId={projectId} workstream={workstream} quoteKey={item.key} />
            : action ? <ActionBubble payload={action} /> : text && <div className="sdk-user-bubble" {...{ [QUOTE_KEY_ATTR]: item.key }}><UserMessageText text={text.split(REVIEW_FORMAT_MARK)[0]} from={item.key} /></div>}
          <ReviewFormatChip text={text} />
          {stamp && <MessageStamp stamp={stamp} />}
          {!item.pending && item.asides && peopleShown ? <AlsoReadLine agentName={peopleAgent} n={item.asides} /> : null}
          {item.pending && <div className="sdk-user-note">{item.live ? 'sent · it reads this at its next step' : item.queued ? 'queued · sent after this turn' : item.sending ? 'sending' : 'queued'}</div>}
          {/* Not on one already in the turn's inbox (`inbox`): the queue edit refuses it as taken. */}
          {item.pending && item.queued && item.sendId && !item.inbox && <QueuedEditButtons item={item} />}
        </div>
      );
    }
    case 'text':
      return (
        <div className="sdk-text" data-streaming={item.streaming || undefined} {...{ [QUOTE_KEY_ATTR]: item.key }}>
          <GenUiItemContext.Provider value={{ key: item.key, streaming: item.streaming }}>
            <Markdown text={item.text} streaming={item.streaming} />
          </GenUiItemContext.Provider>
          {item.streaming && <span className="sdk-caret" aria-hidden="true" />}
        </div>
      );
    case 'tool':
      return <ToolCard item={item} />;
    case 'skill':
      return <SkillCard name={item.name} text={item.text} />;
    case 'error':
      return <ChatError text={item.text} onRetry={onRetry} />;
    case 'approval':
      return <ApprovalCard item={item} projectId={projectId} workstream={workstream} />;
    case 'question':
      return <QuestionCard item={item} projectId={projectId} workstream={workstream} />;
    case 'note':
      return <div className="sdk-note">{item.text}</div>;
    case 'readonly':
      // Said once where it starts or changes; the composer's Read-only chip has it on every turn.
      return item.repeat ? null : readOnlyAgent
        ? <ReadOnlyTurnLine reason={item.reason} fix={item.fix} agent={readOnlyAgent} />
        : <ReadOnlyTurnLineFor projectId={projectId} workstream={workstream} reason={item.reason} fix={item.fix} />;
    case 'command':
      return <div className="sdk-note" data-command={item.name}>{commandLine(item)}</div>;
    case 'divider': {
      // A clear, a compact, or a clear Resume took back; the newest clear offers Resume until the next message.
      const at = item.at ? new Date(item.at) : null;
      const when = at && !Number.isNaN(at.getTime()) ? at.toLocaleString() : null;
      const compacted = item.variant === 'compacted';
      const switched = item.engineSwitch;
      const switchLabel = switched ? `Switched to ${switched.to === 'codex' ? 'Codex' : 'Claude Code'} · new thread · ${switched.carriedText ? 'recent text only' : 'no text carried over'}` : null;
      const title = switched ? 'The earlier conversation stays visible. Context carried forward is limited to 12 recent messages and 3,000 characters of text.' : compacted
        ? `Compacted${item.preTokens != null ? ` from ${formatTokens(item.preTokens)} tokens` : ''}${when ? ` · ${when}` : ''}. The session continues from a summary of the earlier messages.`
        : item.undone ? 'This clear was undone: the context above carried on.'
        : item.handoff ? `Handed off${when ? ` ${when}` : ''}: the next turn starts from the handoff above, with nothing else of the earlier context.`
        : when ? `Cleared ${when}` : undefined;
      return (
        <div className="sdk-divider" data-variant={item.variant} data-undone={item.undone || undefined} data-handoff={item.handoff && !item.undone ? '' : undefined} title={title}>
          <span className="sdk-divider-label" role="separator" aria-label={switchLabel ?? (compacted ? 'Context compacted' : item.undone ? 'Context cleared, then resumed' : item.handoff ? 'Handed off' : 'Context cleared')}>
            {switchLabel ?? (compacted ? 'Context compacted' : item.handoff && !item.undone ? 'Handed off · fresh context, continues below' : 'Context cleared')}
          </span>
          {item.undone && <span>· resumed</span>}
          {onResume && !switched && <button type="button" className="btn-tiny" onClick={onResume}>Resume previous context</button>}
        </div>
      );
    }
    case 'tasks': {
      const ended = agents ? item.ended.filter(t => !t.agent) : item.ended;
      if (!ended.length) return null;
      const line = tasksLine(ended === item.ended ? item : { ...item, ended });
      return <div className="sdk-note sdk-tasks" data-warn={line.warn || undefined} title={line.text}><span aria-hidden="true">{line.mark} </span>{line.text}</div>;
    }
  }
}

/**
 * One prompt, or one reply with its tool runs and cost line. Memoized: when
 * scrolling up brings in earlier groups, or a turn streams into the last
 * one, the groups already drawn are not drawn again (a long chat's markdown
 * and tool cards made each load stall the page for a frame or more).
 * `onRetry` goes to the reply's last item; only the last group gets one.
 */
/** A reply's finished text blocks, in order: what its file chips read (ReplyFileChips.tsx). */
function replyTexts(items: readonly ChatItem[]): string[] {
  return items.flatMap(it => (it.kind === 'text' && !it.streaming ? [it.text] : []));
}

export const TranscriptGroup = React.memo(function TranscriptGroup({ group: g, projectId, workstream, cost, onRetry, onResume, open = false, asks = false, handoff = null, readOnlyAgent, prices = null }: {
  group: ChatGroup; projectId: string; workstream: string; cost: ChatState['costs'][string] | undefined; onRetry?: () => void; onResume?: () => void;
  /** The model rate rows a reply's footnote names an unpriced Fireworks turn's model from and prices its ≈ estimate with (chat/modelPrices.ts). */
  prices?: ModelPrices | null;
  /** A handoff's write turn: its prompt is a line, and its reply the handoff's card. */
  handoff?: HandoffTurn | null;
  /** The last group while a turn runs: its last tool run can still grow, so it isn't settled. */
  open?: boolean;
  /** The running turn's box asks Haiku for its tool-group headings (its turn-start's `headings`), so its runs may wait for one. */
  asks?: boolean;
  /** Who a read-only turn's line names (ItemView); absent, the workstream's engine names it. */
  readOnlyAgent?: ReadOnlyAgent;
}) {
  // groupTurns makes a new group object for every group on each streamed update, so this memo (and MessageStamp's)
  // can't rely on prop identity: keep the reply stamp's Intl work off that path, keyed on its times alone. Scanning
  // the items for the first own time is a string check; formatting is the expensive part.
  const times = React.useMemo(() => (g.kind === 'reply' ? replyStampTimes(g.items, cost?.endedAt) : null), [g.kind === 'reply' ? g.items : null, cost?.endedAt]);
  const stamp = React.useMemo(() => (times && g.kind === 'reply' ? replyStamp(g.items, cost?.endedAt) : null), [times?.at, times?.end, times?.began]);
  if (g.kind === 'user' && handoff) return <HandoffRequestLine writing={open && !handoff.failed} failed={handoff.failed} />;
  if (g.kind === 'user') return <ItemView item={g.item} projectId={projectId} workstream={workstream} readOnlyAgent={readOnlyAgent} />;
  if (g.kind === 'divider') return <ItemView item={g.item} projectId={projectId} workstream={workstream} onResume={onResume} readOnlyAgent={readOnlyAgent} />;
  // A handoff's write turn: its text is the card; anything else it did (a tool run, a note) is drawn as any reply's is,
  // above it, so nothing it ran goes unseen (Security Agent, #2323).
  const shown = handoff ? handoffShown(g.items) : g.items;
  const grouped = groupToolRuns(shown);
  const card = handoff ? <HandoffCard items={g.items} turn={handoff} streaming={open} /> : null;
  if (handoff && !grouped.length) return card;
  return (
    <>
    <div className="sdk-reply">
      {grouped.map((e, i) => (e.kind === 'tools'
        ? <ToolRun key={e.key} runKey={e.key} tools={e.tools} leadIn={e.leadIn}
            settled={i < grouped.length - 1 || !open} live={open} asks={asks} />
        : <ItemView key={e.item.key} item={e.item} projectId={projectId} workstream={workstream} readOnlyAgent={readOnlyAgent}
            onRetry={i === grouped.length - 1 ? onRetry : undefined} />))}
      {/* The space pages the reply links to with open comments, once it's done. */}
      {!handoff && !open && <ReplyFileChips texts={replyTexts(shown)} />}
      {!handoff && <ReplyMeta cost={cost} stamp={stamp} prices={prices} />}
    </div>
    {card}
    </>
  );
});

/** A route's refusal as its own words, else the fallback. */
function apiErrorText(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
}

export function SdkChatView({ project, workstream }: { project: Project; workstream: string }) {
  // The chat's own space (chat/chatSpaces.ts chatHomeSpace) is the header chip's, and the server loads its memory.
  const wsRow = project.workstreams.find(w => w.name === workstream);
  const { projects, settleProjectClone, reloadProjects } = useProjects();
  const completionLinks = useMemo(() => askCompletionLinks(projects ?? [], project), [projects, project]);
  const chatId = `${project.id}|${workstream}`;
  const repo = repoSlug(project.repoUrl);
  // The repositories this chat's GitHub references resolve against (chat/githubRefs.ts): the project's, else its one repo.
  const repoKeysJoined = (project.repoKeys?.length ? project.repoKeys : repo ? [repo.toLowerCase()] : []).join(' ');
  const refScope = useMemo(() => ({ repos: repoKeysJoined ? repoKeysJoined.split(' ') : [] }), [repoKeysJoined]);
  const follow = useRef<() => void>(() => {});
  // Multiplayer chat (chat-multiplayer-enabled): who's in it, read once for the header, transcript and composer.
  const chatPeople = useChatPeople(project.id, workstream);
  const s = useSdkChat(project, workstream, follow, { boxName: chatPeople?.people?.owner.boxName ?? null, boxStatus: chatPeople?.people?.owner.boxStatus ?? null });
  const { user: viewer } = useAuth();
  // A chat whose others have all gone (removed, or left) keeps its heads while the transcript holds their messages.
  const othersSent = useMemo(() => s.chat.items.some(it => it.kind === 'user' && it.from != null && it.from.id !== viewer?.id), [s.chat.items, viewer?.id]);
  const senders = useChatSenders(chatPeople, viewer?.id, othersSent);
  // The viewer's own head, over the bubbles this view draws before the box takes them (the echo, the browser's queue).
  const ownHead = senderHead(senders, senders?.viewerId, 'You');
  // Why Retry or Start on a new box didn't work, for a session whose box wouldn't wake.
  const [wakeActionError, setWakeActionError] = useState('');
  // Runs on: Auto's note for a session started on a hot box (chat/hotBoxNotice.ts), until it's dismissed.
  const hotStore = typeof localStorage !== 'undefined' ? localStorage : null;
  const [hotBox, setHotBox] = useState(() => readHotBoxNotice(hotStore, chatId));
  useEffect(() => { setHotBox(readHotBoxNotice(hotStore, chatId)); }, [chatId]); // eslint-disable-line react-hooks/exhaustive-deps
  const {
    contextBusy,
    onResumeCleared,
    resumeKey,
    claudeWorking,
    navigate,
    setup,
    held,
    box,
    recovery,
    restart,
    chat,
    headingStore,
    history,
    trust,
    trustNoun,
    opening,
    queued,
    echo,
    queueError,
    retryQueued,
    runnerReady,
    ready,
    showSteps,
    loading,
    steps,
    wakeFailed,
    composer,
    setSendError,
    retrying,
    setRetrying,
    unsent,
    setUnsent,
    dragging,
    sendUnsent,
    openFull,
    canSend,
    total,
    replies,
    echoShown,
    retry,
    onRetryLast,
    dropHandlers,
    deliver,
  } = s;
  // The echo's and the queued message's text files show as chips, as a sent one's do (chat/chatTextFiles.ts).
  const echoed = splitTextFiles(echo ?? '');
  const queuedParts = splitTextFiles(s.queuedText ?? '');

  // A chat someone invited this person into (multiplayer chat): one chat of someone else's project, so no Lab,
  // desktop thread, side panel, context card or visit of theirs (types Project.chatMember).
  const member = project.chatMember != null;
  useEffect(() => {
    if (member) return;
    visitsApi.record({ projectId: project.id, previousProjectId: lastVisitedProjectId, workstream });
    lastVisitedProjectId = project.id;
  }, [project.id, workstream, member]);

  const { mode: chromeMode, sidePanel, refresh } = useChatChrome();
  // A reply's ```spec fence drawn as UI; off, it is a code block.
  const generativeUi = useFlag(FLAGS.chatGenerativeUi, false);
  const generativeUiOn = generativeUi;
  // A review session: its PR is the one under review, in the panel.
  const review = useReviewOf(project.id, workstream);
  // Claude, or another engine's agent (a Cursor review chat): what the chat calls it, and whether its composer offers Claude's model and effort.
  const agent = chatAgentOf(project, workstream);
  // A read-only turn's notice names who the turn runs as: another backend's model by its family ("Kimi"), never
  // "Claude" for a chat that isn't (chat/composer.ts chatNoticeAgentName, as the composer's placeholder) — the
  // session's model, never an unsent pick of another (Cursor Bugbot, #2522).
  // Memoized: TranscriptGroup's memo keeps a streamed turn from redrawing settled groups only while
  // this prop keeps its identity (SdkChatView.window.test.tsx).
  const readOnlyAgent = useMemo<ReadOnlyAgent>(
    () => ({ name: chatNoticeAgentName(s.sessionModel, s.modelOptions, agent), readTier: agent.readTier }),
    [s.sessionModel, s.modelOptions, agent.name, agent.readTier, agent.claudeCode], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const reviews = useReviewsData();
  // A reply's footnote prices an engine-unpriced turn's ≈ estimate (chat/modelPrices.ts): the rows are read once
  // per page and cached, and a failed read only leaves the footnote without a cost. Only a turn the engine didn't
  // cost needs a row, so they are asked for once such a turn is in the chat — including a chat reopened on a fixed
  // model whose history holds earlier Auto turns (Devin's review on #2750). The effect keys on how many such turns
  // there are, not on whether there are any: a failed read clears the module cache, and a later unpriced turn must
  // ask again (vadim-korolik's review on #2750).
  const [prices, setPrices] = useState<ModelPrices | null>(null);
  const unpricedTurns = useMemo(() => [...Object.values(chat.costs), ...(chat.lastTurn ? [chat.lastTurn] : [])]
    .filter(t => t.costUsd == null && t.tokens != null && typeof t.model === 'string' && t.model.length > 0).length, [chat.costs, chat.lastTurn]);
  useEffect(() => {
    if (!unpricedTurns) return;
    let on = true;
    modelPrices().then(p => { if (on) setPrices(p); }).catch(() => { /* the footnote says no cost */ });
    return () => { on = false; };
  }, [unpricedTurns]);
  // Its reviewer answers with a ```review fence, drawn as the review card.
  const drawFence = useMemo(() => {
    if (!reviews.on) return generativeUiOn ? renderGenUiFence : null;
    return (block: CodeFence, position: string) => renderReviewFence(block) ?? (generativeUiOn ? renderGenUiFence(block, position) : null);
  }, [reviews.on, generativeUiOn]);
  const reviewSession = useMemo<ReviewCardSession | null>(() => (review ? {
    projectId: project.id, workstream, repo: review.repo, number: review.number, viewer: reviews.queue.viewer,
    showLine: () => sidePanel?.show?.('pr'),
    posted: (reviews.prs && reviews.prs.connected ? (reviews.prs as { reviewRounds?: PostedRound[] }).reviewRounds ?? [] : [])
      .find(r => r.repo.toLowerCase() === review.repo.toLowerCase() && r.number === review.number) ?? null,
    postSlot: (findings, cardId) => <PostControl review={findings} cardId={cardId} repo={review.repo} number={review.number} viewer={reviews.queue.viewer} author={review.author} />,
    followUp: (fence, text) => <FollowUpCard fence={fence} fenceText={text} projectId={project.id} workstream={workstream} repo={review.repo} number={review.number} viewer={reviews.queue.viewer}
      approvedOnServer={approvedSince((reviews.prs && reviews.prs.connected ? (reviews.prs as { reviewRounds?: PostedRound[] }).reviewRounds ?? [] : []), review.repo, review.number, fence.head)} review={review} />,
  } : null), [review, project.id, workstream, reviews.queue.viewer, reviews.prs, sidePanel]);
  // A review of someone else's PR is read-only, so its reviewer can't fetch a head the author pushed after it began:
  // while the session is open and idle, termag brings its checkout to the PR's head (chat/reviewCheckout.ts),
  // on opening it, when the queue learns of a new head, and as a turn ends. The box moves only a PR's own checkout.
  const reviewHead = review?.round?.now?.headSha ?? null;
  const reviewRepo = review?.repo ?? null;
  const reviewNumber = review?.number ?? null;
  useEffect(() => {
    if (!reviewRepo || reviewNumber == null || loading || chat.running) return;
    void catchUpCheckout(reviewRepo, reviewNumber, { projectId: project.id, workstream }, reviewHead);
  }, [reviewRepo, reviewNumber, project.id, workstream, reviewHead, loading, chat.running]);
  const phone = chromeMode === 'drawer';
  // The conversation's tip card, in the phone's layout on the phone; one object, so the composer's memo holds.
  const tipsFor = React.useMemo(() => ({ phone }), [phone]);
  // A phone has no termag desktop (its link would only fail); a narrow desktop window does.
  const isPhoneDevice = useIsPhoneDevice();
  // Subagents: an Agent call is a row that opens its transcript in the
  // panel's agent tab, which reads them from here (chat/subagentStore.ts). Only with the panel's tabs.
  const subagentsOn = useFlag(FLAGS.chatSubagents, false);
  const showAgent = refresh && !phone ? sidePanel?.showAgent : undefined;
  const subagentList = useMemo<readonly SubagentView[]>(
    () => (subagentsOn ? subagentsOf(chat) : []),
    [subagentsOn, chat.items, chat.subagents, chat.running],
  );
  useEffect(() => {
    if (!subagentsOn) return undefined;
    // None until the history is in: the agent tab says it is loading, not that its subagent is gone.
    subagentStore.publish(chatId, loading ? null : subagentList);
    return undefined;
  }, [subagentsOn, chatId, subagentList, loading]);
  useEffect(() => () => subagentStore.publish(chatId, null), [chatId]);
  const shownAgent = useShownSubagent(chatId);
  const agentsUi = useMemo<SubagentsUi | null>(() => (subagentsOn && showAgent ? {
    byId: new Map(subagentList.map(v => [v.id, v])),
    open: (v: SubagentView) => showAgent({ chat: chatId, id: v.id, title: v.description }),
    shownId: sidePanel?.open ? shownAgent : null,
  } : null), [subagentsOn, showAgent, subagentList, chatId, shownAgent, sidePanel?.open]);
  // Asks: a `termag ask` call is the row of the ask it sent, where
  // subagents have theirs, read from GET …/chat/asks. A row opens its tab, an agent tab whose id names its
  // thread, which reads the views from here (chat/askStore.ts).
  const openAsk = useCallback((v: AskView) => {
    if (showAgent) showAgent({ chat: chatId, id: askTabId(v.thread), title: v.title });
    else if (v.chat) navigate(chatHref(v.chat.projectId, v.chat.workstream));
  }, [showAgent, chatId, navigate]);
  const asksUi = useAsksUi({
    on: agentsUi != null, owner: project.role !== 'collaborator', projectId: project.id, workstream, items: chat.items, open: openAsk,
    shownThread: sidePanel?.open ? askThreadOf(shownAgent) : null,
    agent: askAgentName(chatProvider(project, workstream)),
  });
  // None while the history loads (the tab says it is loading); once it is in, the chat's asks, none at all
  // included, so a tab whose ask is gone says so rather than waiting.
  useEffect(() => { askStore.publish(chatId, loading ? null : asksUi?.views ?? NO_ASKS); }, [chatId, asksUi, loading]);
  useEffect(() => () => askStore.publish(chatId, null), [chatId]);
  // Kept in view beside the subagents: any still going, and those its calls named since the last message.
  const keptAsks = useMemo(() => (asksUi ? recentAsks(chat.items, asksUi.byCall, asksUi.views) : []), [asksUi, chat.items]);
  // Those Claude started since the last message, and any still running: in the context card while it
  // shows, else in the drawer on the composer (chrome.css hides the drawer while the card shows).
  const keptAgents = useMemo(() => (agentsUi ? recentSubagents(chat.items, subagentList) : []), [agentsUi, chat.items, subagentList]);
  // chat-agents-panel-enabled: the sidebar no longer lists the chat's asks or the
  // sessions it spawned, so the card lists them all in one Agents, with their dollars, beside its subagents.
  const agentsPanelOn = useFlag(FLAGS.chatAgentsPanel, false);
  const agentsRead = useChatAgents(project.id, workstream, chat.running, agentsPanelOn && project.role !== 'collaborator', true);
  // One whose own chat waits on you reads Needs you in the card, as the strip above the composer says.
  const simpleRows = useSimpleDataIfAny()?.rows;
  const agentsPage = useMemo(() => (agentsRead ? { ...agentsRead, agents: withWaitingState(agentsRead.agents, simpleRows) } : null), [agentsRead, simpleRows]);
  // The asks drawer's line opens the panel's Agents tab, where every agent of the session is a row — the same
  // ledger its count reads. Only where the panel is there to open (the chrome refresh's, an owner's, flag on).
  const showPanel = sidePanel?.show;
  const openAgents = agentsPanelOn && project.role !== 'collaborator' && showPanel ? () => showPanel('agents') : undefined;
  // An agent of this session that waits on you shows above the composer, answerable there (AgentsNeedYou.tsx).
  const needsYouOn = agentsPanelOn && project.role !== 'collaborator';
  // An ask this chat sent opens its tab even when the transcript doesn't name it (AskTab reads it on its own). The
  // panel draws agent tabs only with subagents on (SidePanel.tsx agentChat); without, it opens the ask's chat.
  const agentTabsOn = subagentsOn && showAgent != null;
  const openWaiting = useCallback((r: InboxRow) => {
    const to = waitingOpensAs(r, chatId, agentTabsOn);
    if ('askThread' in to) showAgent?.({ chat: chatId, id: askTabId(to.askThread), title: asksUi?.views.get(to.askThread)?.title ?? sessionTitle(r) });
    else navigate(chatHref(to.chat.projectId, to.chat.workstream));
  }, [asksUi, showAgent, agentTabsOn, chatId, navigate]);

  // A checkout still running in the pane (a box that clones there) may stop
  // on a credential prompt: its last lines show under the steps.
  const paneClone = !held && !restart && !runnerReady && project.setupStatus === 'none' && Boolean(repo);
  const capture = useCapture({ projectId: project.id, role: 'agent', workstream, status: 'working', statusUpdatedAt: undefined, enabled: paneClone });
  const boxSays = useMemo(() => (paneClone && capture.content != null
    ? preLaunchTail(parsePane(capture.content, { provider: 'claude', role: 'agent' }).blocks)
    : []), [paneClone, capture.content]);

  // Who answers an approval: the owner, and a member whose Can approve is on (chatPeople.ts answersApprovals); the rest
  // watch. Questions stay the owner's (ChatOwnerContext).
  const answersApprovalsNow = answersApprovals(s.approvalsYou, chatPeople?.people?.you, project.role !== 'collaborator');
  // What follows the bottom: the transcript, and what's drawn under it from the orchestrator (held messages, and the
  // box line a member's send wakes the box with), which otherwise came in below the fold. Can approve turning
  // on grows a pending card by its Allow and Deny, so who answers is followed too.
  const heldKey = s.heldShown.map(m => m.id).join(',');
  const wakeAt = s.continuation?.wake?.at ?? null;
  // A shared chat's people-only messages (chat/peopleOnly.ts), among the transcript by when they were sent. They're followed too, so
  // one arriving alone scrolls into view or marks the chat unseen (Devin, #2800).
  const peopleOnly = usePeopleOnly(chatPeople, viewer?.id, agent.name);
  const shownItems = useMemo(() => withPeopleOnly(chat.items, peopleOnly?.messages ?? [], chatPeople?.people ?? null), [chat.items, peopleOnly?.messages, chatPeople?.people]);
  const followed = useMemo(() => ({ items: shownItems, heldKey, wakeAt, answersApprovalsNow }), [shownItems, heldKey, wakeAt, answersApprovalsNow]);
  const { scroller, onScroll, unseen, jumpToBottom, release: leaveBottom, stay: stayAtBottom } = useFollowBottom(followed, chatId);
  follow.current = jumpToBottom;

  // Only the newest groups are drawn at first (chat/sdkChat.ts windowStart);
  // scrolling up to the top brings in the next earlier ones (loadsEarlier),
  // anchored so what is on screen stays where it was. The window's start is
  // fixed to a group, so a new prompt or reply appends and never pushes the
  // oldest drawn one out. The button above them is the fallback: for the
  // keyboard, and for a transcript too short to scroll.
  // A handoff's write turns, by group key: the prompt and its reply are drawn as the handoff, and a message
  // sent while it wrote comes after its reply (chat/handoff.ts handoffGroups).
  const continuedBy = s.handoffPeers.handedOff?.id ?? null;
  const { groups, turns: handoffs } = useMemo(() => handoffGroups(groupTurns(shownItems), continuedBy), [shownItems, continuedBy]);
  // A Restart's source: where it went, from the server (with its title) or the box's live word; and whether
  // the person chose to send here anyway, for this view.
  // A session with no title of its own reads as the sidebar names it: main is the project.
  const peerNamed = (p: { workstream: string; title: string | null }, projectName: string) => ({ ...p, title: p.title || (p.workstream === 'main' ? projectName : null) });
  // A chat started from a summary opens on its summary card, which links back for its owner, rather than a
  // Restart's handoff card.
  // Only once the chat's start is loaded: with earlier pages still on the box, the first item shown isn't its first.
  const seedKey = useMemo(() => (s.startLoaded ? seedKeyOf(chat.items) : null), [chat.items, s.startLoaded]);
  const summaryChat = seedKey != null;
  const summarySource = useMemo(() => {
    const from = s.handoffPeers.continues;
    // The link back is the owner's alone (a member's history never has `continues` either).
    const source = from && project.role === 'owner' ? (() => {
      const named = peerNamed(from, project.name);
      return { name: named.title || named.workstream, onOpen: () => navigate(chatHref(project.id, from.workstream)) };
    })() : null;
    return { seedKey, source };
  }, [seedKey, s.handoffPeers.continues, project.name, project.id, project.role]); // eslint-disable-line react-hooks/exhaustive-deps

  // A write turn's line and card are still writing while it runs: no clear yet, and nothing after it has started.
  const handoffOpen = (g: ChatGroup, gi: number, all: readonly ChatGroup[]): boolean | null => {
    const turn = handoffs.get(g.kind === 'reply' ? g.key : g.item.key);
    if (!turn) return null;
    return chat.running && !turn.written && !turn.failed && !all.slice(gi + 1).some(x => x.kind === 'user' && !x.item.pending && !x.item.queued);
  };
  const groupKeys = useMemo(() => groups.map(chatGroupKey), [groups]);
  const [windowFrom, setWindowFrom] = useState<string | null>(null);
  useEffect(() => { setWindowFrom(null); }, [chatId]);
  // A page of older history the box was asked for (useSdkChat loadEarlier):
  // how many groups were from the window's start on, and the distance from
  // the bottom to keep. Once it lands, the window takes in the groups it brought;
  // an ask that ends without a page (`settled`) lets it go. Neither is a history
  // load: one that runs while the page is on its way leaves it waiting.
  const fetching = useRef<{ tail: number; loaded: number; settled: number; fromBottom: number | null } | null>(null);
  const landed = fetching.current != null && s.earlier.loaded !== fetching.current.loaded ? fetching.current : null;
  const start = landed ? earlierStart(windowStartAfterPage(groupKeys, windowFrom, landed.tail)) : windowStart(groupKeys, windowFrom);
  const windowed = transcriptWindow(groups, start);
  // Inline quote-replies: a sent quote's way back to its source, opening the window to it.
  const revealGroup = useCallback((i: number) => { if (i < start && groupKeys[i]) setWindowFrom(groupKeys[i]); }, [start, groupKeys]);
  const quoteJump = useQuoteJump({ chatKey: chatId, scroller, items: chat.items, groups, reveal: revealGroup, release: leaveBottom });
  // The composer's quotes, kept with the chat's draft; a selection in the transcript offers Reply (and R) to add one.
  const quoteReplies = useQuoteReplies(chatId);
  const quoteSelection = useQuoteSelection({ root: scroller, onQuote: quoteReplies.add });
  // Each quote's source as an inline comment, linked both ways to its card: hover lights the other, a click focuses its reply.
  const transcriptInner = useRef<HTMLDivElement>(null);
  // Where the messages' hover stamps go: beside the column when it has room, else in each reply's footnote (ChatTimes.tsx).
  const stampLayout = useStampLayout(scroller);
  const [hotCard, setHotCard] = useState<string | null>(null);
  const [hotSpan, setHotSpan] = useState<string | null>(null);
  const quoteHot = hotCard ?? hotSpan;
  const pickQuote = quoteReplies.focus;
  const quoteMarks = useQuoteMarks({ scroller, inner: transcriptInner, quotes: quoteReplies.quotes, hot: quoteHot,
    onHover: setHotSpan, onPick: pickQuote, deps: [chat.items, start, windowed.groups.length] });
  const jumpTo = quoteJump.jump;
  const composerQuotes = useMemo(() => (jumpTo
    ? { replies: quoteReplies, onJump: (q: { text: string; key: string }) => jumpTo(q.text, null, q.key), hot: quoteHot, onHover: setHotCard }
    : undefined), [jumpTo, quoteReplies, quoteHot]);
  // Fix the start once there are groups, and again if its group went away.
  useEffect(() => {
    if (groupKeys.length && groupKeys[start] !== windowFrom) setWindowFrom(groupKeys[start]);
  }, [groupKeys, start, windowFrom]);
  // Distance from the bottom while earlier groups are on their way; null otherwise.
  const fromBottom = useRef<number | null>(null);
  // The first group drawn before the load and its offset: the fraction of a
  // pixel the whole-pixel scrollHeight leaves out is corrected from it.
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  const lastScrollTop = useRef<number | null>(null);
  const showEarlier = () => {
    const el = scroller.current;
    if (fromBottom.current != null) return;
    fromBottom.current = el ? el.scrollHeight - el.scrollTop : null;
    const first = el?.querySelector('.sdk-transcript > .sdk-user, .sdk-transcript > .sdk-reply');
    anchor.current = first ? { el: first, top: first.getBoundingClientRect().top } : null;
    // Drawn and anchored now, inside the scroll event: left to React's own
    // schedule, the next frame's scroll would land between the measure above
    // and the correction, which then took that step back (one frame stood still).
    flushSync(() => setWindowFrom(groupKeys[earlierStart(start)] ?? null));
  };
  const fetchEarlier = () => {
    if (fetching.current || s.earlier.loading || !s.earlier.more) return;
    const el = scroller.current;
    fetching.current = { tail: groups.length - start, loaded: s.earlier.loaded, settled: s.earlier.settled, fromBottom: el ? el.scrollHeight - el.scrollTop : null };
    if (!s.loadEarlier()) fetching.current = null;
  };
  const onTranscriptScroll = () => {
    onScroll();
    const el = scroller.current;
    if (!el) return;
    const prev = lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (fetching.current) fetching.current.fromBottom = el.scrollHeight - el.scrollTop;
    if (loadsEarlier({ scrollTop: el.scrollTop, prevScrollTop: prev, hidden: windowed.hidden, pending: fromBottom.current != null })) showEarlier();
    else if (windowed.hidden === 0 && loadsEarlier({ scrollTop: el.scrollTop, prevScrollTop: prev, hidden: s.earlier.more ? 1 : 0, pending: fetching.current != null })) fetchEarlier();
  };
  const [canScroll, setCanScroll] = useState(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const f = fetching.current;
    if (f && (s.earlier.loaded !== f.loaded || s.earlier.settled !== f.settled)) {
      fetching.current = null;
      if (s.earlier.loaded !== f.loaded) {
        if (f.fromBottom != null) el.scrollTop = el.scrollHeight - f.fromBottom;
        setWindowFrom(groupKeys[start] ?? null);
      }
    } else if (f) {
      f.fromBottom = el.scrollHeight - el.scrollTop;
    }
    if (fromBottom.current != null) {
      el.scrollTop = el.scrollHeight - fromBottom.current;
      fromBottom.current = null;
      const a = anchor.current;
      anchor.current = null;
      if (a?.el.isConnected) {
        const off = a.el.getBoundingClientRect().top - a.top;
        if (off !== 0 && Math.abs(off) < 2) el.scrollTop += off;
      }
    }
    // The anchoring jump is not the reader scrolling: judge the next event from here.
    lastScrollTop.current = el.scrollTop;
    setCanScroll(el.scrollHeight > el.clientHeight + 1);
  }, [start, groups, groupKeys, scroller, s.earlier]);

  // Generative UI's answers go as messages (chat/genui/action.ts); a surface is sent once its message is in the transcript.
  // Never into the pre-ready queue: it is this browser's only, and the surface locks from the transcript.
  // `ready`, not `runnerReady`: a restored transcript draws before the box has answered, and its surfaces must not send on that.
  const genUiSend = useCallback((message: string) => (ready ? deliver(message, 'retry') : Promise.resolve(false)), [deliver, ready]);
  const genUiSent = useMemo(() => (generativeUi ? sentSurfaces(chat.items) : null), [generativeUi, chat.items]);
  const genUiDrafts = useMemo(() => new Map<string, Record<string, unknown>>(), [chatId]);
  const genUiChat = useMemo<GenUiChat | null>(
    () => (genUiSent ? { send: genUiSend, sent: genUiSent, ready, drafts: genUiDrafts } : null),
    [genUiSend, genUiSent, ready, genUiDrafts],
  );

  // Archive moves the chat off the live list and into Archived. The box
  // stops or hibernates when this chat is the only one on it. A box that
  // stays up is remembered, so this view and a later open show Stop/Hibernate
  // instead of a history 404. The row stays archived.
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [stoppingBox, setStoppingBox] = useState(false);
  const [archiveDialog, setArchiveDialog] = useState(false);
  const archiveNotice = recovery
    ? { message: recovery.message, retry: recovery.retry }
    : null;
  // `leaving` runs once the reload is done, just before the navigation: a reload that fails leaves the chat where it is.
  const leaveArchived = async (to: string, leaving?: () => void) => {
    setArchiveDialog(false);
    await reloadProjects();
    leaving?.();
    navigate(to);
  };
  // The archived project is absent from the live list and session access
  // 404s it, so the full UI opens at the workspace home, where the box menu
  // can stop the box. Forget this chat as last-active or that home restores
  // `/labs?project=` for it. The recovery stays, so opening the chat again still
  // offers Stop/Hibernate.
  const openRunningBox = async (from: LabOpenedFrom) => {
    dropLastActiveProject(project.id, typeof localStorage === 'undefined' ? null : localStorage, LAST_ACTIVE_PROJECT_KEY);
    await leaveArchived(stillRunningWorkspaceHref(), () => recordLabOpened(from));
  };
  const dismissArchiveDialog = () => {
    setArchiveDialog(false);
    if (recovery?.announced) dismissRunningBoxNotice(project.id);
  };
  const archive = async () => {
    setConfirmArchive(false);
    setArchiving(true);
    try {
      const res = await chatsApi.archive(project.id);
      announceChatsChanged();
      void boxFeed.reload();
      const notice = archiveBoxNotice(res.box);
      if (!notice.leave) {
        saveRunningBox(runningBoxFromNotice(project, notice));
        setArchiveDialog(true);
        setSendError(notice.message);
        await reloadProjects().catch(() => {});
        setArchiving(false);
        return;
      }
      clearRunningBox(project.id);
      // Off the chat before the list reloads: the reload drops it, and the route would show "This session is not in
      // your project list" until the navigation.
      navigate('/');
      await reloadProjects().catch(() => {});
    } catch (err) {
      setSendError(errorOf(err, 'Could not archive the session').text);
      setArchiving(false);
    }
  };
  const retryBoxPower = async () => {
    if (!archiveNotice?.retry || !project.instanceId) return;
    setStoppingBox(true);
    try {
      if (archiveNotice.retry === 'hibernate') await instancesApi.hibernate(project.instanceId);
      else await instancesApi.stop(project.instanceId);
      announceChatsChanged();
      void boxFeed.reload();
      await leaveArchived('/');
      clearRunningBox(project.id);
    } catch (err) {
      const text = errorOf(err, 'The box did not stop').text;
      if (parkedPowerError(text)) {
        await leaveArchived('/');
        clearRunningBox(project.id);
        return;
      }
      const notice = archiveBoxNotice({ action: archiveNotice.retry, error: text });
      if (!notice.leave) {
        saveRunningBox({ ...runningBoxFromNotice(project, notice), announced: false });
        setSendError(notice.message);
      }
    } finally {
      setStoppingBox(false);
    }
  };

  // And so does a click in the transcript (chat/transcriptFocus.ts).
  const transcriptFocus = useTranscriptFocus(composer, canSend);

  const canArchive = project.role !== 'collaborator' && workstream === 'main';
  // boxFeed lists only the person's own boxes, so a box here is theirs to resize.
  const [resizing, setResizing] = useState(false);
  const resizeSizes = useResizeSizes(box && project.role !== 'collaborator' ? box.id : null);
  const resizeMenu = box && project.role !== 'collaborator' && offersResize(box) ? {
    hint: resizeBadge(box) ?? currentSizeLabel(box, resizeSizes),
    onOpen: () => setResizing(true),
  } : null;
  // An ask thread's chat is called by the thread's title; its id stays in the tooltip.
  const askThread = project.workstreams?.find(w => w.name === workstream)?.askThread;
  const askNamed = { workstream, askTitle: askThread?.title, askThreadId: askThread?.id };
  // The session's one title: the sidebar row's, the header's and the browser tab's (chat/sessionTitle.ts).
  const title = workstreamTitle(project, workstream, wsRow);
  const branch = branchChip(project, workstream);
  // Under user-projects-enabled, the checkout's project leads the one-row header: project ▸ title (SessionHeader.tsx).
  const ownProject = useOwnProject(project.id);
  useDocumentTitle(title);
  const archiveLabel = archiving ? 'Archiving…' : archiveNotice ? 'Archived' : 'Archive';
  const desktopHref = desktopSessionHref({ projectId: project.id, workstream, shared: project.role === 'collaborator' });
  // A chat whose total includes a Bedrock estimate (a managed Ergo turn) marks it with ≈, as the ring and a reply's
  // own cost do (chat/sessionUsage.ts).
  const totalEstimated = chatCostEstimated(chat);
  // Under session-spend-enabled the ledger's month to date replaces that total in the header and the phone's ⋯
  // (one per-chat dollar figure, not two); the ring keeps its own.
  const ledgerSpend = useSessionSpendView(wsRow);
  const costFigure = headerCostFigure(useSessionSpendOn(), ledgerSpend, total);
  const phoneActions: MenuAction[] = member ? [] : [
    ...(costFigure === 'ledger' && ledgerSpend ? [spendMenuAction(ledgerSpend)]
      : costFigure === 'total' && total != null ? [{ label: `${totalEstimated ? '≈' : ''}${formatCost(total)} so far`, disabled: true, onSelect: () => {} }] : []),
    ...(canArchive ? [{ label: archiveLabel, disabled: archiving || chat.running || archiveNotice != null, onSelect: () => setConfirmArchive(true) }] : []),
    archiveNotice
      ? { label: 'Open in Lab', onSelect: () => { void openRunningBox('session-menu'); } }
      : { label: opening ? 'Opening…' : 'Open in Lab', disabled: opening, onSelect: () => { void openFull('session-menu'); } },
    ...(desktopHref && !isPhoneDevice ? [{ label: 'Open in termag desktop', onSelect: () => openDesktopLink(desktopHref) }] : []),
    ...(sidePanel ? [{ label: sidePanel.open ? 'Hide tools' : 'Show tools', onSelect: sidePanel.toggle }] : []),
  ];
  // This chat's ⌘K commands under the refresh, beside the sidebar's (chat/screenCommands.ts, chatCommands.ts).
  useProvideScreenCommands(refresh && !member ? [
    {
      id: 'open-in-lab', label: !archiveNotice && opening ? 'Opening…' : 'Open in Lab', icon: 'arrow-up-right', keywords: ['full ui', 'workspace'],
      disabled: !archiveNotice && opening, suggested: true, run: () => { void (archiveNotice ? openRunningBox('command-menu') : openFull('command-menu')); },
    },
    ...(desktopHref ? [{
      id: 'open-in-desktop', label: 'Open in termag desktop', icon: 'device-desktop', keywords: ['desktop', 't3'],
      detail: 'A new thread in this project there, with its chats to import', run: () => openDesktopLink(desktopHref),
    }] : []),
    ...(canArchive ? [{
      id: 'archive', label: archiving ? 'Archiving…' : 'Archive session', icon: 'archive-outline', keywords: ['close'],
      detail: chat.running ? 'Wait for the turn to end' : archiveNotice ? 'Archived; its box is still running' : undefined,
      disabled: archiving || chat.running || archiveNotice != null, run: () => setConfirmArchive(true),
    }] : []),
  ] : null);

  const peopleControls = chatPeople ? <ChatPeopleControls title={title} boxName={box?.name ?? null} /> : null;
  // In a chat with others in it, the box pill says whose box it is and whether it's asleep or waking.
  // A member's box feed hasn't the owner's box: People says its name and state (owner.boxStatus).
  const ownerPerson = chatPeople?.people?.owner;
  // Only while others are in it: ChatOnBox draws nothing otherwise, and the owner's own pill must stay (Bugbot, #2687).
  const onBox = senders && chatHasOthers(chatPeople?.people ?? null) ? <ChatOnBox instanceId={project.instanceId} boxName={box?.name ?? ownerPerson?.boxName ?? null} state={chatBoxState(s.continuation, box?.status ?? ownerPerson?.boxStatus)} /> : null;
  const people = chatPeople?.people ?? null;
  const viewerOwns = !!people && people.owner.id === viewer?.id;
  const ownerBox = people ? boxWords(people, viewer?.id, box?.name) : '';
  // Their draft as they leave the chat: a removal they hear of on another page shows it on the removed view when they
  // come back, and one they sent or wiped isn't shown (Devin and Bugbot, #2692).
  useEffect(() => {
    if (!(member && viewer?.id)) return undefined;
    const id = viewer.id;
    return () => keepDraftAtLoss(id, chatId);
  }, [member, viewer?.id, chatId]);
  // The member lost the chat: People answered 404 after answering before, or the chat's own read failed (one opened
  // from Shared with me after a removal never had a People answer: Bugbot, #2692). The memberships say how (ChatRoute's
  // removed view); their draft is kept for it now, while it's still the one on their screen.
  const lost = member && (chatPeople?.gone === true || s.loadError != null);
  useEffect(() => {
    if (!lost) return;
    if (viewer?.id) keepDraftAtLoss(viewer.id, chatId);
    void reloadChatMemberships();
  }, [lost]); // eslint-disable-line react-hooks/exhaustive-deps
  // The memberships saying it first (the owner removed them while this chat is open): the removed view takes this
  // chat's place as soon as the lists change, so the draft is kept on the word, before they do.
  useEffect(() => (member && viewer?.id
    ? onChatRemoved(e => { if (`${e.projectId}|${e.workstream}` === chatId) keepDraftAtLoss(viewer.id, chatId); })
    : undefined), [member, viewer?.id, chatId]);
  const approvalNotes = useMemo(() => (people && senders && !viewerOwns
    ? { answers: answersApprovalsNow, allow: `Allow runs it on ${ownerBox} as ${firstName(people.owner.name)}.`, wait: `Waiting for ${firstName(people.owner.name)} to answer.` }
    : null), [people, senders, viewerOwns, ownerBox, answersApprovalsNow]);
  // A side panel beside this chat showing a file: its composer sends that file's comments to this chat through this
  // chat's handle (page-comments-send-enabled, CommentsCard.tsx useBesideChatHandle, PanelComposer.tsx).
  useBesideChatHandle(s, { projectId: project.id, workstream, name: title });
  // Someone who only watches an approval isn't who it needs: the status line says whose it is.
  const watching = approvalNotes && people ? { ...s, status: watchedApprovalStatus(s.status, approvalNotes.answers, people.owner.name) } : s;
  return (
    <ChatPeopleContext.Provider value={chatPeople}>
    <PeopleOnlyContext.Provider value={peopleOnly}>
    <ChatSendersContext.Provider value={senders}>
    <GithubRefContext.Provider value={refScope}>
    <div className="chat-view">
      <section className="chat-conv" {...dropHandlers}>
        {dragging && <div className="chat-drop-overlay" aria-hidden="true">Drop files to attach</div>}
        <header className={phone ? 'chat-header chat-header-agent' : 'chat-header'}>
          <ChatHistoryButton />
          <ChatNavButtons />
          {/* The chrome refresh's header on a desktop width (SessionHeader.tsx); the phone keeps its one row. */}
          {refresh && !phone && (
            <SessionHeader project={project} workstream={workstream} repo={repo} box={box} working={claudeWorking} agentName={agent.name}
              opening={opening} onOpenFull={() => { void (archiveNotice ? openRunningBox('session-menu') : openFull('session-menu')); }}
              archive={canArchive ? {
                label: archiveLabel,
                disabled: archiving || chat.running || archiveNotice != null,
                hint: chat.running ? 'Wait for the turn to end' : archiveNotice ? 'Its box is still running' : 'The box stops when this is its only session',
                onArchive: () => setConfirmArchive(true),
              } : null}
              resize={resizeMenu} people={peopleControls} boxTag={onBox}
              handoff={s.handoff ? { disabled: !s.handoff.action.enabled, hint: s.handoff.action.reason ?? 'Have the agent write a handoff, then start fresh from it', onOpen: s.handoff.onOpen } : null} />
          )}
          {resizing && box && <BoxResizeLaunchPad box={box} onClose={() => setResizing(false)} onChanged={() => { void boxFeed.reload(); }} />}
          {!(refresh && !phone) && <div className="chat-title">
            {phone
              ? <AgentIcon status={claudeWorking ? 'working' : 'idle'} />
              : <span className="chat-glyph" data-status={claudeWorking ? 'working' : 'idle'} aria-hidden="true">{claudeWorking ? '●' : '○'}</span>}
            {ownProject && <ProjectCrumb project={ownProject} />}
            <span className="chat-title-name" title={workstreamTip({ ...askNamed, projectName: project.name }) ?? title}>{title}</span>
            {/* The project and a non-default branch beside the title, as SessionHeader's chips say them; the project, when it leads, says the rest. */}
            {!ownProject && <ChatSpaceChip place={{ instanceId: project.instanceId ?? null, spaceId: wsRow?.spaceId, spaceFixed: wsRow?.spaceFixedAt != null }} />}
            {!ownProject && title !== project.name && <span className="chat-title-repo" title="Project">{project.name}</span>}
            {!ownProject && repo && <span className="chat-title-repo" title={project.repoUrl ?? undefined}>{repo}</span>}
            {branch && <span className="chat-title-repo" title="Branch">{branch}</span>}
            {onBox ?? <ChatBoxTag project={project} box={box} />}
          </div>}
          {!(refresh && !phone) && <div className="chat-header-actions">
            {peopleControls}
            {phone ? (member ? null : <ChatMoreButton label={`${project.name}: actions`} actions={phoneActions} />) : member ? null : <>
            {costFigure === 'ledger' ? <SessionSpend workstream={wsRow} /> : costFigure === 'total' && total != null && (
              <span className="sdk-cost-total" title={`${totalEstimated ? 'An estimate of what this chat has cost' : 'What this chat has cost'} so far, across context clears, over ${replies} ${replies === 1 ? 'reply' : 'replies'}. Hover a reply for its own.`}>
                {totalEstimated ? '≈' : ''}{formatCost(total)} total
              </span>
            )}
            {project.role !== 'collaborator' && workstream === 'main' && (
              <button type="button" className="btn-ghost" disabled={archiving || chat.running || archiveNotice != null} onClick={() => setConfirmArchive(true)}
                title={chat.running ? 'Wait for the turn to end' : archiveNotice ? 'This session is archived. Its box is still running.' : 'Archive the session. The box stops when this session is the only one on it.'}>
                {archiving ? 'Archiving…' : archiveNotice ? 'Archived' : 'Archive'}
              </button>
            )}
            {archiveNotice
              ? (
                <button type="button" className="btn-ghost chat-full-ui" onClick={() => { void openRunningBox('header'); }}>
                  <span className="chat-full-ui-long">Open in Lab</span>
                  <span className="chat-full-ui-short">Lab</span>
                </button>
              )
              : (
                <button type="button" className="btn-ghost chat-full-ui" onClick={() => { void openFull('header'); }} disabled={opening}
                  title={chat.sessionId ? 'Continues this session in the Lab terminal' : 'Opens this session in Lab'}>
                  {opening ? 'Opening…' : (
                    <>
                      <span className="chat-full-ui-long">Open in Lab</span>
                      <span className="chat-full-ui-short">Lab</span>
                    </>
                  )}
                </button>
              )}
            {desktopHref && (
              <a className="btn-ghost" href={desktopHref} onClick={() => expectDesktopOpen(desktopHref)} title="A new thread in this project in termag desktop, with its chats to import">Desktop</a>
            )}
            <SidePanelButton />
            </>}
          </div>}
          {confirmArchive && createPortal(
            <ConfirmDialog
              tone="primary"
              message={<>Archive <strong>{project.name}</strong>? The box stops when this session is the only one on it, and then it costs only storage. If the box stays up, this session says so. Reopen it from Archived any time: the session stays on the box.</>}
              confirmLabel="Archive"
              onConfirm={() => { void archive(); }}
              onCancel={() => setConfirmArchive(false)}
            />,
            document.body,
          )}
          {archiveNotice && (archiveDialog || recovery?.announced) && createPortal(
            <Dialog ariaLabel="Box still running" onClose={dismissArchiveDialog} closeDisabled={stoppingBox}>
              <div className="confirm-message" role="alert">{archiveNotice.message}</div>
              <div className="confirm-actions">
                <button type="button" className="confirm-btn confirm-btn-cancel" disabled={stoppingBox} onClick={dismissArchiveDialog}>Keep this session open</button>
                {archiveNotice.retry
                  ? <button type="button" className="confirm-btn confirm-btn-primary" disabled={stoppingBox} onClick={() => { void retryBoxPower(); }}>{stoppingBox ? 'Stopping…' : archiveNotice.retry === 'hibernate' ? 'Hibernate box' : 'Stop box'}</button>
                  : <button type="button" className="confirm-btn confirm-btn-primary" onClick={() => { void openRunningBox('archived'); }}>Open in Lab</button>}
              </div>
            </Dialog>,
            document.body,
          )}
        </header>

        {/* The chrome refresh's context card, in the gutter while the panel is shut (chrome.css hides it when narrow). */}
        {refresh && !phone && sidePanel && !sidePanel.open && !review && !member && (
          <SessionContextCard project={project} workstream={workstream} onOpenPr={sidePanel.show ? () => sidePanel.show!('pr') : undefined}
            agents={agentsPanelOn ? (
              <CardAgentsSection subagents={keptAgents} subagentsUi={agentsUi} page={agentsPage} asksUi={asksUi}
                onShowAll={sidePanel.show ? () => sidePanel.show!('agents') : undefined} />
            ) : (agentsUi && keptAgents.length) || (asksUi && keptAsks.length) ? (
              <>
                {agentsUi && keptAgents.length > 0 && <AgentsCardSection list={keptAgents} ui={agentsUi} />}
                {asksUi && keptAsks.length > 0 && <AsksCardSection list={keptAsks} ui={asksUi} />}
              </>
            ) : null} />
        )}
        <div className="chat-transcript" ref={scroller} onScroll={onTranscriptScroll} {...transcriptFocus} tabIndex={-1}>
          <FollowBottomContext.Provider value={stayAtBottom}>
          <div className={`chat-transcript-inner sdk-transcript ${REPLAY_BLOCK_CLASS}`} ref={transcriptInner} data-quote-marks={quoteMarks.length ? '' : undefined}
            data-stamps={stampLayout}>
            <QuoteMarks marks={quoteMarks} hot={quoteHot} onHover={setHotSpan} onPick={pickQuote} />
            {archiveNotice && (
              <div className="chat-archived-error" role="alert">
                <div>{archiveNotice.message}</div>
                <div className="chat-setup-actions">
                  {archiveNotice.retry && (
                    <button type="button" className="btn-tiny" disabled={stoppingBox} onClick={() => { void retryBoxPower(); }}>
                      {stoppingBox ? 'Stopping…' : archiveNotice.retry === 'hibernate' ? 'Hibernate box' : 'Stop box'}
                    </button>
                  )}
                  <button type="button" className="btn-tiny" disabled={stoppingBox} onClick={() => { void openRunningBox('archived'); }}>Open in Lab</button>
                  <button type="button" className="btn-tiny" disabled={stoppingBox} onClick={() => { void leaveArchived('/'); }}>Back to sessions</button>
                </div>
              </div>
            )}
            {!recovery && showSteps && history !== 'error' && (
              <div className="chat-setup">
                <SetupSteps steps={steps} />
                {boxSays.length > 0 && (
                  <div className="chat-box-says">
                    <div className="chat-box-says-label">Latest from the box</div>
                    <pre className={REPLAY_BLOCK_CLASS}>{boxSays.join('\n')}</pre>
                    <div className="chat-box-says-hint">Stuck on a question? <Link to={fullUiHref(project.id, workstream)} onClick={() => recordLabOpened('stuck-hint')}>Answer it in Lab</Link>.</div>
                  </div>
                )}
                {/* Runs on: Auto: the box this session was started on wouldn't wake. */}
                {wakeFailed && project.instanceId && project.role !== 'collaborator' && (
                  <div className="chat-setup-actions">
                    <button type="button" className="btn-tiny" disabled={retrying}
                      onClick={() => {
                        setRetrying(true); setWakeActionError('');
                        void instancesApi.start(project.instanceId!)
                          .catch(err => setWakeActionError(apiErrorText(err, "Couldn't start the box")))
                          .then(() => boxFeed.reload()).finally(() => setRetrying(false));
                      }}>Retry</button>
                    <button type="button" className="btn-tiny" disabled={retrying}
                      onClick={() => {
                        setRetrying(true); setWakeActionError('');
                        void projectsApi.moveToNewBox(project.id).then(() => Promise.all([reloadProjects(), boxFeed.reload()]))
                          .catch(err => setWakeActionError(apiErrorText(err, "Couldn't start a new box")))
                          .finally(() => setRetrying(false));
                      }}>Start on a new box</button>
                    {wakeActionError && <span className="chat-setup-error" role="alert">{wakeActionError}</span>}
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
            {loading && !recovery && <TranscriptSkeleton />}
            {runnerReady && chat.items.length === 0 && !queued && !echo && (
              <div className="chat-empty">
                Ask {agent.name} anything about {repo ?? project.name}.{' '}
                {trust?.trusted
                  ? 'It works in its own box and can run commands and edit files there.'
                  : `It can read the code and answer, but can't run commands or edit files until the ${trustNoun} is trusted.`}
              </div>
            )}
            {windowed.hidden > 0 && (
              <Button variant="minimal" size="small" className="chat-earlier" onPress={showEarlier} data-fallback={canScroll || undefined}>
                Show {Math.min(windowed.hidden, TRANSCRIPT_WINDOW)} earlier {Math.min(windowed.hidden, TRANSCRIPT_WINDOW) === 1 ? 'message' : 'messages'}
              </Button>
            )}
            {windowed.hidden === 0 && s.earlier.error && <p className="chat-earlier-error" role="status">{s.earlier.error}</p>}
            {windowed.hidden === 0 && s.earlier.more && (
              <Button variant="minimal" size="small" className="chat-earlier" onPress={fetchEarlier} isDisabled={s.earlier.loading}
                data-fallback={(canScroll && !s.earlier.error) || undefined}>
                {s.earlier.loading ? 'Loading earlier messages…' : s.earlier.error ? 'Try again' : 'Show earlier messages'}
              </Button>
            )}
            <SubagentsContext.Provider value={agentsUi}>
            <AsksContext.Provider value={asksUi}>
            <AskCompletionLinks.Provider value={completionLinks}>
            {/* A tool_result's whole body, on demand, for a page that carried only its start (agent chat-tool-result-v1). */}
            <ToolResultContext.Provider value={s.loadToolResult}>
            {/* Haiku's headings for runs of tool calls, pushed by the box and kept in its history (chat/toolGroupHeadings.ts). */}
            <HeadingStoreContext.Provider value={headingStore}>
            <GenUiChatContext.Provider value={genUiChat}>
            <ReviewCardContext.Provider value={reviewSession}>
            <CodeFenceContext.Provider value={drawFence}>
            <ChatOwnerContext.Provider value={project.role !== 'collaborator'}>
            {/* A queued bubble's pencil and trash (chat-queue-edit-v1): present only while the box's agent takes them, and only for the chat's owner — a queued turn runs with the permissions it was queued under (routes/chat.ts). */}
            <QueuedEditContext.Provider value={chat.queueEdit && project.role === 'owner' ? { edit: s.editQueued, confirmDelete: s.confirmQueuedDelete } : null}>
            <ChatApprovalNotesContext.Provider value={approvalNotes}>
            <SummarySourceContext.Provider value={summarySource}>
            <QuoteJumpContext.Provider value={quoteJump.jump}>
            {/* A Restart's continuation opens on the handoff it started from, above its first turn. */}
            {windowed.hidden === 0 && s.startLoaded && (s.handoffPeers.continues || s.handoffPeers.handoffFrom) && !summaryChat && (
              <HandoffStartCard continues={s.handoffPeers.continues ? peerNamed(s.handoffPeers.continues, project.name) : null} handoff={s.handoffPeers.handoffFrom ?? null}
                waiting={!s.chat.items.length} onOpenSource={s.handoffPeers.continues ? () => navigate(chatHref(project.id, s.handoffPeers.continues!.workstream)) : null} />
            )}
            {windowed.groups.map((g, gi, groups) => (
              <TranscriptGroup key={chatGroupKey(g)} group={g} projectId={project.id} workstream={workstream} readOnlyAgent={readOnlyAgent}
                onResume={g.kind === 'divider' && g.item.key === resumeKey && contextBusy == null && !member ? onResumeCleared : undefined}
                cost={g.kind === 'reply' && g.userKey ? chat.costs[g.userKey] : undefined}
                prices={prices}
                open={handoffOpen(g, gi, groups) ?? (gi === groups.length - 1 && chat.running)} asks={chat.turnHeadings === true}
                handoff={handoffs.get(g.kind === 'reply' ? g.key : g.item.key) ?? null}
                onRetry={retry != null && canSend && gi === groups.length - 1 ? onRetryLast : undefined} />
            ))}
            </QuoteJumpContext.Provider>
            </SummarySourceContext.Provider>
            </ChatApprovalNotesContext.Provider>
            </QueuedEditContext.Provider>
            </ChatOwnerContext.Provider>
            </CodeFenceContext.Provider>
            </ReviewCardContext.Provider>
            </GenUiChatContext.Provider>
            </HeadingStoreContext.Provider>
            </ToolResultContext.Provider>
            </AskCompletionLinks.Provider>
            </AsksContext.Provider>
            </SubagentsContext.Provider>
            {/* The echo and the queued message draw their quotes as a sent one does. */}
            <QuoteJumpContext.Provider value={quoteJump.jump}>
            {echoShown && (
              <div className="sdk-user">
                {ownHead && <MessageHead head={ownHead} />}
                <MessageTextFiles files={echoed.files} boxFiles={echoed.boxFiles} />
                {echoed.text && <div className="sdk-user-bubble"><UserMessageText text={echoed.text.split(REVIEW_FORMAT_MARK)[0]} /></div>}
                <ReviewFormatChip text={echoed.text} />
              </div>
            )}
            {queued && (
              <div className="sdk-user" data-pending="">
                {ownHead && <MessageHead head={ownHead} />}
                {(s.queuedImages.length > 0 || queuedParts.files.length > 0 || queuedParts.boxFiles) && <MessageImages images={s.queuedImages} files={queuedParts.files} boxFiles={queuedParts.boxFiles} projectId={project.id} workstream={workstream} />}
                {queuedParts.text && <div className="sdk-user-bubble"><UserMessageText text={queuedParts.text.split(REVIEW_FORMAT_MARK)[0]} /></div>}
                <ReviewFormatChip text={splitTextFiles(queued).text} />
                <div className="sdk-user-note">{queueError ? `not sent: ${queueError}` : `sent as soon as ${agent.name} is ready`}<FireworksKeyLink text={queueError} /></div>
                {queueError && <button type="button" className="btn-tiny chat-queued-retry" onClick={retryQueued}>Retry</button>}
              </div>
            )}
            </QuoteJumpContext.Provider>
            {/* Held on the orchestrator (chat/continuation.ts): shown in every tab, with its images, until it goes in. */}
            {s.heldShown.map(m => {
              const held = splitTextFiles(m.text ?? '');
              // Multiplayer chat: whose it is (the orchestrator's `from`), and what the box is doing for it.
              const head = senderHead(senders, m.from?.userId, m.from?.name);
              const shared = senders ? heldNote(s.continuation, people?.owner.boxName ?? box?.name ?? 'the box', head, viewerOwns) : null;
              return (
              <div key={m.id} className="sdk-user mpc-user" data-pending="" data-held-id={m.id} data-others={(head && !head.mine) || undefined}>
                {head && <MessageHead head={head} />}
                {m.images?.length || held.files.length || held.boxFiles ? <MessageImages images={(m.images ?? []).map((i, n) => ({ mediaType: i.mediaType, src: heldImageUrl(project.id, workstream, m.id, n) }))} files={held.files} boxFiles={held.boxFiles} projectId={project.id} workstream={workstream} /> : null}
                {held.text && <div className="sdk-user-bubble">{held.text}</div>}
                {/* A chat that hasn't had a turn is starting, not coming back: New session's first message waits for its box. */}
                {/* One held for an automation's working run waits for the run to end (backend chatGate.ts); one
                    held after it, for its box, says so as any chat's does (Bugbot, #2296). */}
                <div className="sdk-user-note">{m.error ? `not sent: ${m.error}` : shared ?? ((project.kind === 'automation' || project.kind === 'automation-checkout') && isRunName(workstream) && chat.running ? 'sent once this run is done' : chat.items.length === 0 && !s.stored ? `sent as soon as ${agent.name} is ready` : 'sent once the chat is back')}<FireworksKeyLink text={m.error} /></div>
              </div>
              );
            })}
            {boxLineShows(s.heldShown, s.chat.items) && <ChatBoxLine continuation={s.continuation} boxName={box?.name ?? null} />}
            <UnsentMessages messages={unsent} projectId={project.id} workstream={workstream} disabled={!canSend} onSend={sendUnsent}
              onDiscard={i => setUnsent(u => u.filter((_, j) => j !== i))} />
            {hotBox && <HotBoxNotice text={hotBox} onDismiss={() => { dismissHotBoxNotice(hotStore, chatId); setHotBox(null); }} />}
          </div>
          </FollowBottomContext.Provider>
        </div>
        {/* The owner's stored chat on a parked box: Start box, not only a send. The status line then says it's waking. */}
        {(s.startBox || s.startBoxDirect) && <StartBoxNotice instanceId={project.instanceId} onStart={s.startBox ?? undefined} className="chat-start-box" />}
        {quoteJump.note && <div className="chat-quote-note" role="status">{quoteJump.note}</div>}
        {/* A phone docks the chip above the composer, clear of the OS's own selection callout. */}
        <QuoteChip pending={quoteSelection.pending} docked={phone} onQuote={quoteSelection.quote} />
        <SdkComposer s={watching} project={project} workstream={workstream} unseen={unseen} onJump={jumpToBottom} quotes={composerQuotes} goals tips={tipsFor}
          drawer={agentsUi && keptAgents.length && asksUi && keptAsks.length ? (
            // Both: one frame on the composer holding the two, a line between them (chrome.css).
            <div className="agent-drawer-stack">
              <AgentsDrawer list={keptAgents} ui={agentsUi} />
              <AsksDrawer list={keptAsks} ui={asksUi} sessionGoing={agentsPage?.counts.active ?? null} onOpenAgents={openAgents} />
            </div>
          ) : agentsUi && keptAgents.length ? <AgentsDrawer list={keptAgents} ui={agentsUi} />
            : asksUi && keptAsks.length ? <AsksDrawer list={keptAsks} ui={asksUi} sessionGoing={agentsPage?.counts.active ?? null} onOpenAgents={openAgents} /> : null}
          placeholder={review ? `Ask about this PR, or tell ${agent.name} what to change in the review…` : undefined}
          placeholderWho={agent.picksModel ? undefined : agent.name} claudeCode={agent.claudeCode} picksModel={agent.picksModel} agentName={agent.name}
          above={review?.section === 'pushed' || needsYouOn ? (
            <>
              {review?.section === 'pushed' && <FollowUpStrip item={review} />}
              {needsYouOn && <AgentsNeedYou chatKey={chatId} agent={agent.name} onOpen={openWaiting} />}
            </>
          ) : undefined}
          statusEnd={<>
            {chat.readOnly && <ReadOnlyChip readOnly={chat.readOnly} agent={readOnlyAgent} />}
            <SessionRepoPill project={project} />
          </>} />
      </section>
    </div>
    </GithubRefContext.Provider>
    </ChatSendersContext.Provider>
    </PeopleOnlyContext.Provider>
    </ChatPeopleContext.Provider>
  );
}
