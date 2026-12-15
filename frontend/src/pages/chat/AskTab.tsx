// The side panel's ask tab (behind
// chat-subagents-enabled): one ask's own session, which is a chat on its
// target project (the thread's `ask-<thread>` workstream). Where it is and
// whether the chat's agent is waiting for its reply, then each turn: the
// brief the agent sent, what the ask did, and the answer it gave. The agent is
// named by the chat's provider (chat/asks.ts askAgentName). Its state is the open
// chat's (chat/askStore.ts). Its messages are the ask chat's history
// (GET …/chat on the target project), read when the tab opens, every few
// seconds while the ask is going, and once more when it ends: nothing is
// read for an ask until someone opens it.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { chatApi } from '../../services/api';
import { chatModelFromWire, chatModelLabel, type ChatModelId } from '../../chat/composer';
import type { Project } from '../../types';
import type { AgentTabRef } from '../../chat/panelTabs';
import { carryEarlier, firstUuid, fromHistory, pagingUuidOf, servingModelLabel, withEarlier, type Earlier, type ChatItem, type ChatState, type ToolResultRef } from '../../chat/sdkChat';
import { subagentsOf, type SubagentView } from '../../chat/subagents';
import { askAgentName, askLine, askNoticePollMs, askWaitingText, capitalized, isAskActive, paneAskViews, type AskState, type AskView } from '../../chat/asks';
import { askThreadOf, useChatAskViews } from '../../chat/askStore';
import { subagentStore } from '../../chat/subagentStore';
import { chatHref, chatProvider } from '../../chat/simpleChat';
import { groupToolRuns } from '../../chat/toolRuns';
import { Markdown } from '../../chat/Markdown';
import { ItemView } from './SdkChatView';
import { ToolResultContext, ToolRun, type ToolResultLoader } from './ToolCards';
import { ASK_STATE_WORD, AskMark } from './Asks';
import { SubagentsContext, useTabSubagentsUi, useTicking } from './Subagents';
import { errorOf } from './useSdkChat';
import { AskComposer, askDraftKey, askSends, useAskSends } from './AskComposer';
import { FLAGS, useFlag } from '../../flags';
import { KeepAsSessionButton, useKeptAsSession } from './KeepAsSession';
import { useProjects } from '../../contexts/ProjectContext';

/** How often an ask's chat is read again while it is going. */
export const ASK_TAB_POLL_MS = 4000;
/** The most pages of earlier history an ask's tab reads in one go. */
export const ASK_EARLIER_PAGES_MAX = 12;

/**
 * What the ask's chat's model (a history's `model` and `backend`, chatModelFromWire) says as people say it:
 * "Sonnet 5.5", "gpt-6.2-sol", and Fireworks' router by its name (usage/spend.ts unpricedName), not a bare "auto".
 */
export function askModelLabel(id: ChatModelId): string {
  return id === 'fireworks:auto' ? 'Fireworks Auto' : chatModelLabel(id);
}

/** What a turn's serving model says as people say it (a turn record's `model`, chat-runner.js recordModel). */
export const askServingLabel = servingModelLabel;

/** The earlier pages read for a chat, and the first page they joined, so a poll re-reads only that first page. */
type Paged = { key: string; last: unknown[]; earlier: Earlier; more: boolean };

/**
 * The ask's chat, read while `chat` is known: again every few seconds while
 * `going`, once more when it stops. A history is bounded to its first page
 * (agent chat-history-pages-v1) and this tab has no "show earlier" of its own,
 * so the pages before it are read here: the ask's first turns, its briefs, are
 * pages back. `withEarlier` joins each page in, so a divider the first page
 * kept above a turn it cut is not left below the turns the page brings.
 * Those pages are kept across polls: a poll reads the first page again and
 * `carryEarlier` moves the pages it has onto it (`Paged`), so a chat that has
 * been going for hours does not read every page back every few seconds. Only a
 * chat that moved on past them (a context clear) is paged again.
 */
function useAskChat(chat: AskView['chat'], going: boolean, follow = false, wakeUntil = 0, hold = false) {
  const [got, setGot] = useState<{ key: string; state: ChatState; queued: number; running: boolean; modelLabel: string | null; pickedLabel: string | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const key = chat ? `${chat.projectId}|${chat.workstream}` : '';
  const paged = useRef<Paged | null>(null);
  // A send on its way or held behind a turn keeps the reads going, without starting one over as it begins and ends.
  const holding = useRef(hold);
  holding.current = hold;
  useEffect(() => {
    if (!chat) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // `follow` (chat-agents-panel-enabled): a message sent from the tab (AskComposer) runs a turn in the ask's chat
    // that no ask records. Read on while a turn runs or a message waits behind one (the history's `queued` count:
    // its `waiting` leaves out a message to an ask chat, agent chat-runner.js waitingMessages), and until
    // `wakeUntil` for one that hasn't started yet, or while one is sent or held (`hold`). Each read settles the tab's queued messages (askSends). Off, only
    // while the ask is going, as before.
    let running = false;
    const whole = async () => {
      const r = await chatApi.history(chat.projectId, chat.workstream);
      // This read sends no ETag, so it is always the whole reply; the browser's
      // own HTTP cache is what revalidates it. A run the effect has since
      // cancelled (a send restarts it, `wakeUntil`) writes nothing: the pages it
      // read are older than the ones the run that replaced it carries.
      if (!alive || 'notModified' in r) return null;
      const prev = paged.current?.key === key ? paged.current : null;
      // The pages last read, joined onto the first page as it is now: the chat
      // only grows, so they still fit above it unless it moved on past them.
      const carried = prev ? carryEarlier(prev.last, r.entries, prev.earlier) : null;
      let entries = (carried && withEarlier(r.entries, carried)) || r.entries;
      const before = carried ? carried.before : firstUuid(r.entries);
      let cursor: string | undefined;
      // Read on only where last time left off: a poll of a chat whose pages
      // already reach its first turn has nothing before it to read again.
      let more = carried ? prev!.more : r.more === true;
      for (let page = 0; more && page < ASK_EARLIER_PAGES_MAX; page++) {
        const at = firstUuid(entries);
        if (!at) break;
        let earlier;
        try {
          earlier = await chatApi.earlier(chat.projectId, chat.workstream, at, cursor);
        } catch {
          // The first page is still the ask's newest turns: show those, not an
          // empty tab because a page before them could not be read.
          break;
        }
        if (!alive) return null;
        // A page that brought nothing (the box gave up looking) ends it too.
        if (!earlier.entries.length) break;
        const joined = withEarlier(entries, { before: at, entries: earlier.entries });
        if (!joined) break;
        entries = joined;
        cursor = earlier.cursor;
        more = !earlier.done;
      }
      // Everything above the first page's own first entry is what the next poll
      // carries over: the pages, and any divider the first page kept over them.
      const at = before ? entries.findIndex(e => pagingUuidOf(e) === before) : -1;
      if (!alive) return null;
      paged.current = { key, last: entries, earlier: { before: before ?? '', entries: at > 0 ? entries.slice(0, at) : [] }, more };
      return { r, entries };
    };
    const read = () => {
      const since = Date.now();
      whole()
        .then(got => {
          if (!alive || !got) return;
          const queued = typeof got.r.queued === 'number' ? got.r.queued : 0;
          running = got.r.running === true || queued > 0;
          if (follow) askSends.settle(askDraftKey(chat), queued, since, got.r.queuedSendIds);
          // `running` as the box says it (the history's own flag): fromHistory's state says so only from the turn
          // events it folds, which a turn the tab started may not have written yet.
          const model = chatModelFromWire(got.r.model, got.r.backend);
          // Fireworks Auto picks the model for each turn: its history keeps saying `auto`, and the turn records
          // (chat-runner.js recordTurn, written at a turn's end) say which model a turn's replies came from. The
          // newest record is the ask's own last turn's only once it has settled — while it runs or has sends
          // queued, no record of the turn in flight exists, so the Auto label names no pick. A record that only
          // echoed Auto — `auto` or a router alias such as `auto-us`, which servingModelLabel reads as no pick —
          // is skipped, so the newest real pick is the one named.
          const settled = got.r.running !== true && queued === 0;
          const picked = model === 'fireworks:auto' && settled
            ? [...(got.r.turns ?? [])].reverse().map(t => t.model).find(m => typeof m === 'string' && servingModelLabel(m) != null) ?? null
            : null;
          setGot({
            key, state: fromHistory(got.entries, got.r.sessionId, got.r.turn ?? null, [], { running: got.r.running }),
            queued, running: got.r.running === true, modelLabel: model ? askModelLabel(model) : null,
            pickedLabel: picked ? askServingLabel(picked) : null,
          });
          setFailed(null);
        })
        .catch(() => { if (alive) setFailed("Couldn't read the ask's session."); })
        .finally(() => { if (alive && (going || (follow && (running || holding.current || Date.now() < wakeUntil)))) timer = setTimeout(read, ASK_TAB_POLL_MS); });
    };
    read();
    return () => { alive = false; clearTimeout(timer); };
  }, [key, going, follow, wakeUntil]);
  const state = got && got.key === key ? got.state : null;
  const mine = got && got.key === key ? got : null;
  return { items: state?.items ?? null, state, failed, queued: mine?.queued ?? 0, running: mine != null && (mine.running || mine.state.running === true), modelLabel: mine?.modelLabel ?? null, pickedLabel: mine?.pickedLabel ?? null };
}

/**
 * The ask's chat as turns: each opens with the message that started it (the
 * brief the chat's agent sent, or a follow-up), then what the ask did. A finished
 * ask's last words are its answer, shown on their own. `asked`, where given
 * (chat-agents-panel-enabled), is the ask's newest message: a turn no ask sent
 * (a message from the tab, AskComposer) has words that are not its answer.
 * The last turn is the ask's when it is the first to start once that message
 * was recorded started (askTurnIsAsks); a turn with no time falls back to the
 * count, a chat with more turns than the ask recorded messages having one the
 * ask didn't send.
 */
export function askTurns(items: readonly ChatItem[], ended: boolean, asked?: AskedMessage): { turns: Array<{ brief: string | null; at?: string; items: ChatItem[] }>; answer: string | null } {
  const turns: Array<{ brief: string | null; at?: string; items: ChatItem[] }> = [];
  // When each turn started, and when each message it took in mid-turn was sent (a follow-up steered into it).
  const marks: Array<Array<string | undefined>> = [];
  for (const it of items) {
    if (it.kind === 'user' && !it.midTurn) { turns.push({ brief: it.text, ...(it.at && { at: it.at }), items: [] }); marks.push([it.at]); continue; }
    if (!turns.length) { turns.push({ brief: null, items: [] }); marks.push([undefined]); }
    turns[turns.length - 1].items.push(it);
    if (it.kind === 'user' && it.at) marks[marks.length - 1].push(it.at);
  }
  const last = turns[turns.length - 1];
  const tail = last?.items[last.items.length - 1];
  if (asked != null && !askTurnIsAsks(marks, turns.filter(t => t.brief != null).length, asked)) return { turns, answer: null };
  if (!ended || tail?.kind !== 'text' || !tail.text.trim()) return { turns, answer: null };
  return { turns: [...turns.slice(0, -1), { ...last, items: last.items.slice(0, -1) }], answer: tail.text };
}

/**
 * How far before an ask message's recorded start (the orchestrator's clock) a
 * turn may have started (the box's clock) and still count as starting after
 * it: only for the two clocks disagreeing.
 */
export const ASK_TURN_MARGIN_MS = 5000;

/** The ask's newest message as its row has it: how many it sent, and when the orchestrator recorded it started and ended. */
export type AskedMessage = { turns: number; startedAt: string | null; completedAt?: string | null };

/**
 * Whether the chat's last turn is the ask's newest message's, by when things
 * happened in it rather than how many turns there are: after a tab message, a
 * later `termag ask --thread` follow-up adds one turn and one message, and the
 * count stays off by one. `marks` holds, per turn (oldest first), when it
 * started and when each message it took in mid-turn was sent (the box's
 * clock): a follow-up steered into a running turn (agent chat-runner.js
 * steerAsk) is in that turn, not one of its own.
 *
 * The message's turn is the first to start (or take it in) once the
 * orchestrator recorded it started (askService.ts startRun), however long the
 * box took to prepare its checkout, and it does so before the message was
 * recorded done. A tab message queued behind it starts after it, however
 * short the ask; one the follow-up waited behind started before it; and one
 * sent once the ask was done (to a fresh session, its transcript cleaned up)
 * starts after it ended. So the last turn is the ask's only when it has a mark
 * in that span and no turn before it has one since the start. With no times,
 * by the count.
 */
export function askTurnIsAsks(marks: ReadonlyArray<ReadonlyArray<string | undefined>>, briefs: number, asked: AskedMessage): boolean {
  const at = (s: string | undefined) => (s ? Date.parse(s) : NaN);
  const last = marks[marks.length - 1] ?? [];
  const began = asked.startedAt ? Date.parse(asked.startedAt) : NaN;
  if (!Number.isFinite(at(last[0])) || !Number.isFinite(began)) return briefs <= asked.turns;
  const from = began - ASK_TURN_MARGIN_MS;
  const ended = asked.completedAt ? Date.parse(asked.completedAt) : NaN;
  const until = Number.isFinite(ended) ? ended + ASK_TURN_MARGIN_MS : Infinity;
  if (!last.some(m => { const t = at(m); return t >= from && t <= until; })) return false;
  return !marks.slice(0, -1).some(ms => ms.some(m => at(m) >= from));
}

/**
 * How the chat's agent (`agent`, askAgentName) gets the reply, as the tab
 * says it: plainly, and why. A call in the chat waiting for it; else termag's
 * finish notice, which can queue independently of the stored reply;
 * else nothing, and the reply is kept for `termag ask --reply` (stored replies
 * last 14 days). Text in backticks is a command, drawn as code.
 */
export function waitingNote(v: AskView, agent: string): { lead: string; text: string; tone: 'quiet' | 'waiting' } | null {
  const lead = askWaitingText(v, agent);
  if (!lead) return null;
  const Agent = capitalized(agent);
  const active = isAskActive(v.state);
  const ended = v.state === 'done' ? 'finished' : 'ended';
  const answer = v.state === 'done' ? ' Its answer is below.' : '';
  if (v.reply === 'delivered') return { lead, text: 'A command in the chat got its reply.', tone: 'quiet' };
  if (v.waiting === 'agent') return { lead, text: `A command in the chat is waiting for its reply, and ${agent} reads it when the ask finishes.`, tone: 'waiting' };
  // A pane chat's ask (v.noRow) has no call to read: nothing says whether a command there waits for it.
  const why = v.noWait ? `${Agent} sent it with --no-wait and carried on` : v.noRow ? null : 'Nothing in the chat is waiting for it any more';
  /** `rest` after the why, or as a sentence of its own where there is none ("termag" keeps its lower case). */
  const after = (joined: string, rest: string) => (why ? `${why}${joined}${rest}` : rest.startsWith('termag') ? rest : rest.charAt(0).toUpperCase() + rest.slice(1));
  if (v.notice === 'due') {
    return active
      ? { lead, text: `${why ? `${why}. ` : ''}Termag will try to send a notice when the ask finishes.`, tone: 'quiet' }
      : { lead, text: `The ask has ${ended}. The notice is waiting to be sent.`, tone: 'quiet' };
  }
  if (v.notice === 'sent') {
    const read = v.reply === 'stored' ? ` The saved reply is available with \`termag ask --reply\` for up to 14 days.`
      : v.reply === 'dropped' ? ' Its reply is no longer kept.' : '';
    return { lead, text: `The notice may be queued. Parent agent acknowledgment is unknown.${read}${read ? answer : ''}`, tone: 'quiet' };
  }
  if (active) return { lead, text: `${after(', and ', 'nothing tells the chat when it finishes.')} Its reply is kept for 14 days: \`termag ask --reply\` reads it, and its answer shows here.`, tone: 'quiet' };
  if (v.notice === 'unsent' && v.reply === 'stored') return { lead, text: `${after(', and ', 'termag’s finish notice couldn’t reach the chat.')} Its reply is kept for 14 days, and \`termag ask --reply\` reads it.${answer}`, tone: 'quiet' };
  if (v.reply === 'stored') return { lead, text: `${after(', so ', 'nothing has read its reply.')} It is kept for 14 days, and \`termag ask --reply\` reads it.${answer}`, tone: 'quiet' };
  if (v.reply === 'dropped') return { lead, text: `${after(', so ', 'nothing got the reply, and it is no longer kept.')}${answer}`, tone: 'quiet' };
  return { lead, text: `${after(', and ', 'it left no reply.')}${answer}`, tone: 'quiet' };
}

/** A note's text with its `commands` drawn as code. */
function withCode(text: string): React.ReactNode[] {
  return text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

/** Scrolls the chat to the ask's row (or the shut line it is folded in) and marks it for a moment. False when neither is drawn. */
function showInChat(thread: string): boolean {
  const row = document.querySelector<HTMLElement>(`.ask-call[data-thread="${thread}"]`) ?? document.querySelector<HTMLElement>(`.ask-line[data-threads~="${thread}"]`);
  if (!row) return false;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.remove('agent-call-flash');
  void row.offsetWidth;
  row.classList.add('agent-call-flash');
  return true;
}

/**
 * An ask the chat's view has no row for (its `termag ask` call is pages back,
 * or it was sent from the session's pane), read on its own
 * (GET …/chat/asks?threads=<id>): the Agents tab opens
 * every ask the session sent, not only those its loaded turns name. Read while
 * `thread` is set, again every few seconds while it is going, and once it has
 * ended while its finish notice is due (askNoticePollMs), so the words change
 * once the notice is sent. Undefined until the first read; null when the
 * session didn't send it, or when the route answers 404 (asks are behind
 * chat-subagents-enabled too, so a read again would answer the same).
 */
function useLoneAskView(projectId: string, workstream: string, thread: string | null): AskView | null | undefined {
  const [got, setGot] = useState<{ thread: string; view: AskView | null } | null>(null);
  useEffect(() => {
    if (!thread) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      chatApi.asks(projectId, workstream, [thread])
        .then(r => {
          if (!alive) return;
          const mine = r.threads.filter(t => t.id === thread);
          const view = paneAskViews(new Map(mine.map(t => [t.id, t]))).get(thread) ?? null;
          setGot({ thread, view });
          const wait = !view ? null : isAskActive(view.state) ? ASK_TAB_POLL_MS : askNoticePollMs(mine, Date.now(), ASK_TAB_POLL_MS);
          if (wait != null) timer = setTimeout(read, wait);
        })
        .catch(err => {
          if (!alive) return;
          if ((err as { response?: { status?: number } } | null)?.response?.status === 404) setGot({ thread, view: null });
          else timer = setTimeout(read, ASK_TAB_POLL_MS);
        });
    };
    read();
    return () => { alive = false; clearTimeout(timer); };
  }, [projectId, workstream, thread]);
  return thread && got?.thread === thread ? got.view : undefined;
}

export function AskTab({ project, workstream, agent }: { project: Project; workstream: string; agent: AgentTabRef }) {
  const chat = `${project.id}|${workstream}`;
  const thread = askThreadOf(agent.id);
  const views = useChatAskViews(agent.chat === chat ? chat : null);
  const rowView = thread ? views?.get(thread) ?? null : null;
  // chat-agents-panel-enabled: an ask with no row in the chat is read on its own, so its tab still opens.
  const panelOn = useFlag(FLAGS.chatAgentsPanel, false);
  const lone = useLoneAskView(project.id, workstream, panelOn && views != null && !rowView ? thread : null);
  const view = rowView ?? lone ?? null;
  // The chat that sent the ask is this tab's: its agent is the one that asked.
  const agentName = askAgentName(chatProvider(project, workstream));
  const going = view ? isAskActive(view.state) : false;
  const now = useTicking(view?.state === 'working');
  // chat-agents-panel-enabled: the tab is the ask's chat, which you can write to here.
  const composerOn = panelOn;
  // What the tab sent that waits behind a turn (askSends): shown as queued until its turn starts.
  const sendKey = composerOn && view?.chat ? askDraftKey(view.chat) : null;
  const sends = useAskSends(sendKey);
  const held = sends.held;
  // Read on after a send, by the store's clock rather than this mount's (a tab closed and opened again while a send
  // was on its way reads on too), and for as long as one is on its way or held, which only a read settles.
  const session = useAskChat(view?.chat ?? null, going, composerOn, sendKey ? askSends.wakeUntil(sendKey) : 0, sends.sending || held.length > 0);
  // A turn the tab's message started runs while the ask itself has ended: its tools are live, and it is no answer yet.
  const live = going || (composerOn && session.running);
  // The header says so too: Working while that turn runs, not the ask's Done.
  const headState: AskState = view && !going && live ? 'working' : (view?.state ?? 'queued');
  // While a held send waits, or the box says anything does (`queued`), the chat isn't done: a send queues, and its
  // last words are no answer yet.
  const holding = composerOn && (held.length > 0 || session.queued > 0);
  // Keep as a session, under the same flag: whether the sidebar lists the ask's chat as a session of its own. No row
  // yet (a new ask, before the projects are read again) is not kept: its chat is there to keep, as the Agents tab has it.
  const kept = useKeptAsSession(view?.chat ?? null) ?? false;
  // An archived chat, or one in an archived project, isn't in the sidebar to keep (the keep answers 404): none is
  // offered. The projects list leaves archived projects out, so Keep waits for it and needs the chat's project in it;
  // a new ask's chat, not in its project's workstreams yet, is offered.
  const { projects, projectsLoaded } = useProjects();
  const askHome = view?.chat ? projects.find(p => p.id === view.chat!.projectId) : undefined;
  const keepable = projectsLoaded && askHome != null && !askHome.archived
    && !askHome.workstreams?.find(w => w.name === view?.chat?.workstream)?.archived;
  const navigate = useNavigate();
  const [missed, setMissed] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  // The chat's row for this ask says its tab is on screen.
  useEffect(() => {
    subagentStore.setShown(chat, agent.id);
    return () => { if (subagentStore.shown(chat) === agent.id) subagentStore.setShown(chat, null); };
  }, [chat, agent.id]);
  // Its own session's subagents (chat-nested-agents-enabled) open in that session, where they have their tabs.
  const started = useMemo(() => (session.state ? subagentsOf(session.state) : []), [session.state]);
  const askChat = view?.chat ?? null;
  const askProject = askChat?.projectId ?? null;
  const askWorkstream = askChat?.workstream ?? null;
  // A page of the ask's own session carries a long tool_result as its head: the
  // rest is read back from that session, which is this tab's chat (agent
  // chat-tool-result-v1). Without a loader the card would show the head only.
  const loadToolResult = useCallback<ToolResultLoader>(async (ref: ToolResultRef) => {
    if (!askProject || !askWorkstream) return { found: false };
    try {
      const r = await chatApi.toolResult(askProject, askWorkstream, ref);
      if (!r.found) return { found: false };
      return { found: true, text: r.text ?? '', chars: r.chars ?? 0, truncated: r.truncated === true };
    } catch (err) {
      throw new Error(errorOf(err, 'Could not load the full output').text);
    }
  }, [askProject, askWorkstream]);
  const openStarted = useMemo(() => (askChat ? (_: SubagentView) => navigate(chatHref(askChat.projectId, askChat.workstream)) : null), [askChat?.projectId, askChat?.workstream, navigate]);
  const agentsUi = useTabSubagentsUi(started, openStarted);
  const askedTurns = composerOn ? view?.turns : undefined;
  const askedAt = view?.startedAt ?? null;
  const askedDone = view?.completedAt ?? null;
  const asked = useMemo<AskedMessage | undefined>(
    () => (askedTurns != null ? { turns: askedTurns, startedAt: askedAt, completedAt: askedDone } : undefined),
    [askedTurns, askedAt, askedDone],
  );
  const { turns, answer } = useMemo(() => askTurns(session.items ?? [], view != null && !live && !holding, asked), [session.items, view, live, holding, asked]);

  if (!view) {
    return (
      <div className="agent-panel agent-panel-empty">
        <span className="agent-panel-title">{agent.title}</span>
        <span className="agent-panel-meta">{views && (!panelOn || lone !== undefined) ? 'This ask is no longer in the session.' : 'Its session is loading…'}</span>
      </div>
    );
  }
  const note = waitingNote(view, agentName);
  const target = view.target ?? 'its target';
  // What the ask's chat runs, only as far as its history said: the tier (a settled Auto chat adds the model
  // its last turn ran on). A read that came back naming no model
  // gets the condition — "runs on an unknown model" — not a guess from the chat's workflow: its model now
  // needn't be the one the ask's turns ran on. Before any read comes back, or when the ask has no chat of
  // its own, the tab says nothing: there is nothing read to say it from. A later failed read keeps the last
  // snapshot, the body's too, so what a read learned stays on the header.
  const runsOn = session.state == null ? null
    : ` · runs on ${session.modelLabel ?? 'an unknown model'}${session.pickedLabel ? ` (${session.pickedLabel})` : ''}`;
  return (
    <div className="agent-panel ask-panel" aria-label={`Ask: ${view.title}`}>
      <div className="agent-panel-head">
        <div className="agent-panel-row">
          <span className="agent-pill" data-status={headState === 'done' ? 'done' : headState === 'failed' ? 'failed' : headState === 'canceled' ? 'stopped' : 'running'}>
            <AskMark state={headState} />{ASK_STATE_WORD[headState]}
          </span>
          <span className="agent-panel-meta">Ask to <code>{target}</code></span>
          {/* A pane chat draws no row for an ask (chat/asks.ts paneAskViews): nothing to show. */}
          {!view.noRow && (
            <Button variant="minimal" size="small" className="agent-panel-jump" onPress={() => setMissed(!showInChat(view.thread))}>
              <Icon name="arrow-up-thin" size="small" />Show in chat
            </Button>
          )}
        </div>
        <h3 className="agent-panel-title">{view.title}</h3>
        <div className="agent-panel-meta">Asked by {agentName}{runsOn} · {askLine(view, now)}{missed ? ' · its row is further up the chat' : ''}</div>
        {note && (
          <p className="ask-waiting-note" data-tone={note.tone}>
            <strong>{note.lead}.</strong> {withCode(note.text)}
          </p>
        )}
        {view.chat && (
          <div className="ask-panel-actions">
            <Button variant="default" size="small" onPress={() => { if (view.chat) navigate(chatHref(view.chat.projectId, view.chat.workstream)); }}>
              <Icon name="arrow-up-right" size="small" />Open session
            </Button>
            {composerOn && keepable && <KeepAsSessionButton chat={view.chat} kept={kept} />}
          </div>
        )}
      </div>
      <div className="agent-panel-body">
        {turns.map((t, i) => (
          <section key={i} className="ask-turn">
            {i > 0 && <div className="ask-turn-sep">Turn {i + 1}</div>}
            {t.brief != null && (
              <section className="agent-brief" data-open={open.has(i) || undefined}>
                <div className="agent-brief-head">
                  <Icon name="chat-bubble" size="small" aria-hidden="true" />
                  <span>{i === 0 ? `${capitalized(agentName)}’s brief` : 'Follow-up'}</span>
                  <Button variant="minimal" size="small" className="agent-brief-toggle" aria-expanded={open.has(i)}
                    onPress={() => setOpen(s => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; })}>
                    {open.has(i) ? 'Show less' : 'Show all'}
                  </Button>
                </div>
                <div className="agent-brief-text">{t.brief}</div>
              </section>
            )}
            <div className="agent-transcript sdk-transcript">
              <ToolResultContext.Provider value={loadToolResult}>
              <SubagentsContext.Provider value={agentsUi}>
                {groupToolRuns(t.items).map((e, j, all) => (e.kind === 'tools'
                  ? <ToolRun key={e.key} runKey={e.key} tools={e.tools} leadIn={e.leadIn} settled={!live || i < turns.length - 1 || j < all.length - 1} />
                  : <ItemView key={e.item.key} item={e.item} projectId={view.chat?.projectId ?? project.id} workstream={view.chat?.workstream ?? workstream} />))}
              </SubagentsContext.Provider>
              </ToolResultContext.Provider>
            </div>
          </section>
        ))}
        {held.length > 0 && (
          <div className="agent-transcript sdk-transcript">
            {held.map((h, i) => (
              <ItemView key={`held:${h.at}:${i}`} item={{ kind: 'user', key: `held:${h.at}:${i}`, text: h.text, pending: true, queued: true }}
                projectId={view.chat?.projectId ?? project.id} workstream={view.chat?.workstream ?? workstream} />
            ))}
          </div>
        )}
        {session.items == null && (
          <p className="agent-panel-note">
            {session.failed ?? (view.chat ? 'Reading its session…'
              : view.known ? 'This ask ran without a session of its own, so there is nothing to show.'
              : 'Looking up this ask…')}
          </p>
        )}
        {session.items != null && turns.length === 0 && <p className="agent-panel-note">{going ? 'Its turn shows here as it works.' : 'Its session has nothing in it.'}</p>}
        {session.items != null && session.failed && <p className="agent-panel-note">{session.failed} This is what it last showed.</p>}
        {answer && (
          <section className="agent-result" data-status="done">
            <div className="agent-result-head"><AskMark state="done" />Its answer</div>
            <Markdown text={answer} streaming={false} />
          </section>
        )}
        {view.state === 'failed' && (
          <section className="agent-result" data-status="failed">
            <div className="agent-result-head"><AskMark state="failed" />Failed</div>
            <p className="agent-panel-note">{view.error ?? 'The ask failed.'}</p>
          </section>
        )}
      </div>
      {composerOn && view.chat && (
        <AskComposer chat={view.chat} agent={agentName} busy={live || holding} />
      )}
    </div>
  );
}
