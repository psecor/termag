// The agent composer under a space file: tell
// one of the space's agents to do something ("mark 755 ready") without going
// back to its conversation. It is the conversation's own composer
// (SdkComposer on useSdkChat, the same state and behaviour: images,
// dictation, model and effort, the context ring, Stop, trust and sign-in
// notes) for one of the space's sessions. Nothing gets a row of its own, and
// the composer never prints the session's name (an agent's name can be long):
// the placeholder is generic ("Message an agent about this file…"), and a
// small agent button at the start of the composer's bar ("To: <session>" in
// its tooltip and label) opens the picker of the space's sessions (chat/fileChat.ts says which is
// the default). The target is chosen once when the file view opens, and
// changes only when the person picks another; each target is its own
// composer instance, so a send still in flight finishes for the session it
// went to. The message carries a line with the file's space:path. Above the
// box is one fixed-height line (chat/fileStrip.ts fileLine) in place of the
// composer's status line: what became of the message sent from here (sending,
// queued, working, "termag-5 replied: <first line>", a failure with Retry),
// else the session's own status, plus "2 not sent · Show" and a failure in
// another of the space's sessions, with Open for the conversation, where the
// full reply lives. It never grows. The composer sits in the column under the
// file, never over it.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { useProjects } from '../../contexts/ProjectContext';
import { chatLiveKey } from '../../chat/chatLiveStatus';
import {
  countSent, defaultFileChatTarget, fileChatMessage, fileChatTargetKey, filledDraft, noteLastChat,
  canComposeIn, onComposeFill, readLastChat, requestComposeFill, useComposeListening, type FileChatTarget,
} from '../../chat/fileChat';
import { groupOpenItems, itemHref, itemKey } from '../../chat/openItems';
import { chatHomeSpace } from '../../chat/chatSpaces';
import { awayFailure, dispatchStrip, fileLine, stripModelOf, stripState, useStripModel, useStripsVersion } from '../../chat/fileStrip';
import { chatAgentOf, chatRowName, isSdkChat, sidebarLine } from '../../chat/simpleChat';
import { ComposeLinkContext } from '../../chat/Markdown';
import { Button, Dialog, DialogTrigger, Menu, MenuItem, MenuTrigger, Popover, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import '@launchpad-ui/tokens/index.css';
import { FLAGS, useFlag } from '../../flags';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { addOffered, batchPlaces, dropFromBatch, onBatchComposer, setBatchFirst, showThreadInFile, useBatch, useBatchOffer, type CommentBatch } from '../../pageComments/sendBatch';
import { batchTarget } from '../../pageComments/sendTarget';
import { boxesApi, instancesApi, pageCommentsApi, projectsApi, spacesApi, workstreamsApi } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';
import { replaySessionId } from '../../observability';
import { funnyProjectName } from '../../utils/projectStart';
import { apiErrorText } from '../../utils/prPipeline';
import { isSendKey } from '../../chat/compose';
import { SendIcon } from '../../chat/ComposerIcons';
import { queueKey, readLastPick } from '../../chat/newChat';
import { handOffQueued } from '../../chat/useQueuedMessage';
import { queuedSender } from '../../chat/firstSend';
import { writeModelPick } from '../../chat/useChatModel';
import { writeEffortPick } from '../../chat/useChatEffort';
import {
  fileSessionHome, NEW_SESSION_ID, newSessionLabel, queueFirstMessage, startFileSession, startModel,
  type FileStartDeps, type FileStartStep,
} from '../../chat/fileNewSession';
import { placementBoxes } from './LaunchDrawer';
import type { Instance, Project } from '../../types';
import { AgentIcon } from './OpenItems';
import { useSimpleDataIfAny } from './simpleData';
import { SdkComposer } from './SdkComposer';
import { batchRefusal, useCommentsCard, useCommentsChat } from './CommentsCard';
import { CommentCards, CommentOffer } from './QuoteReply';
import { UnsentMessages } from './TranscriptNotices';
import { MAX_TEXT, useSdkChat } from './useSdkChat';
import { messageTooLong } from '../../chat/chatTextFiles';
import './fileChat.css';

/**
 * Whether this file's composer and Do it links are live: the person an
 * owner or editor of the file's space (chat/fileChat.ts
 * canComposeIn). Not for a viewer, nor for someone viewing a file shared from
 * a space they aren't in. Nothing until the spaces have loaded.
 */
function useComposesIn(space: string): boolean {
  const spaces = useSimpleDataIfAny()?.spaces;
  return spaces?.loaded === true && canComposeIn(spaces.spaces, space);
}

/** The composer under a space file, for its members who may send (useComposesIn); otherwise nothing. Keyed by space, so its reply stays while you move between the space's files. */
export function SpaceFileChat({ space, path }: { space: string; path: string }) {
  return useComposesIn(space) ? <FileChat key={space} space={space} path={path} /> : null;
}

/**
 * The file's own markdown, where `termag-compose:` links fill the composer
 * (for the same people). Otherwise they are their labels as plain text. A reply
 * in the strip gets no such links: only the file the person opened does.
 */
export function FileComposeLinks({ space, children }: { space: string; children: React.ReactNode }) {
  const allowed = useComposesIn(space);
  // Only while this space's composer is mounted to take the text (none with no session in the space).
  const listening = useComposeListening(space);
  const fill = useCallback((text: string) => requestComposeFill(space, text), [space]);
  return allowed && listening ? <ComposeLinkContext.Provider value={fill}>{children}</ComposeLinkContext.Provider> : <>{children}</>;
}

/** `name` is the session's title, as on the sidebar's row; `where` its project, shown after it when the title isn't the project's name. */
export interface Target extends FileChatTarget { tab: string; glyph: string; state: string; where: string; titled: boolean }

const fullName = (t: Target) => (t.titled ? `${t.name} · ${t.where}` : t.name);

/**
 * The space's agent sessions that take a message here, in the sidebar's order: the To: menus' sessions (this file
 * view's, and a side panel's composer's, PanelComposer.tsx).
 */
export function useFileChatTargets(space: string): Target[] {
  const data = useSimpleDataIfAny();
  const { projects } = useProjects();
  const byKey = useMemo(() => new Map((data?.rows ?? []).map(r => [itemKey({ kind: 'chat', projectId: r.projectId, workstream: r.workstream }), r])), [data?.rows]);

  return useMemo<Target[]>(() => {
    if (!data?.spaces.loaded) return [];
    const { items, spaces, live, setupOf } = data;
    // A chat is in its own space's group (chat/chatSpaces.ts chatHomeSpace), as the sidebar shows it.
    const spaceOf = (c: Parameters<typeof itemKey>[0]) => {
      const row = byKey.get(itemKey(c));
      return row ? chatHomeSpace(row, spaces.spaces, spaces.index) : undefined;
    };
    const group = groupOpenItems(items.state.items, spaces.spaces.map(s => s.name), spaceOf)
      .find(g => g.space === space);
    const seen = new Set<string>();
    const out: Target[] = [];
    for (const item of group?.items ?? []) {
      if (item.kind !== 'chat') continue;
      const k = itemKey(item);
      const row = byKey.get(k);
      const project = projects.find(p => p.id === item.projectId);
      if (seen.has(k) || !row || !project || !isSdkChat(project, item.workstream)) continue;
      seen.add(k);
      const named = chatRowName(row);
      // The project, when the title isn't its name.
      const where = named.where ?? row.projectName;
      const line = sidebarLine(row, live.get(chatLiveKey(row.projectId, row.workstream)), setupOf.get(row.projectId));
      const updated = row.updatedAt ? Date.parse(row.updatedAt) : NaN;
      out.push({
        projectId: item.projectId, workstream: item.workstream, name: named.title, order: out.length,
        activeAt: Number.isFinite(updated) ? Math.max(updated, item.openedAt) : item.openedAt,
        tab: item.id, glyph: line.glyph, state: line.state, where, titled: named.where != null,
      });
    }
    return out;
  }, [data, byKey, projects, space]);
}

export function FileChat({ space, path }: { space: string; path: string }) {
  const { projects } = useProjects();
  const targets = useFileChatTargets(space);

  // Page comments on their way to an agent (pageComments/sendBatch.ts, page-comments-send-enabled): this composer
  // carries them as a card. Picked by hand, the target stays the person's; otherwise a batch goes to the session that
  // wrote the page, when one of the space's sessions runs on the box that last wrote it (pageComments/sendTarget.ts).
  // With it on, the To: menu ends with New session too, and a space with no session of the person's gets a live
  // composer whose target is a new one (FileChatNew, chat/fileNewSession.ts).
  const sendOn = useFlag(FLAGS.pageCommentsSend, false);

  // Chosen once, when the view first has sessions, and kept: activity elsewhere
  // (a status write, a tab access) never moves it. Only a pick changes it, or
  // its session going away. NEW_SESSION_ID is New session, picked by hand.
  const [pinned, setPinned] = useState<string | null>(null);
  const newPicked = sendOn && pinned === NEW_SESSION_ID;
  let target = newPicked ? null : targets.find(t => fileChatTargetKey(t) === pinned) ?? null;
  if (!target && !newPicked && targets.length) {
    target = defaultFileChatTarget(targets, readLastChat()) as Target;
    setPinned(fileChatTargetKey(target));
  }
  const targetKey = target ? fileChatTargetKey(target) : null;
  // A session New session started here: the composer moves to it once the space lists it, with what it carries back
  // (a batch the send route refused after the session was made: the note and why).
  const [started, setStarted] = useState<{ key: string; seed: Seed | null } | null>(null);
  const [seeds, setSeeds] = useState<Record<string, Seed>>({});
  useEffect(() => {
    if (!started || !targets.some(t => fileChatTargetKey(t) === started.key)) return;
    if (started.seed) setSeeds(s => ({ ...s, [started.key]: started.seed! }));
    setPinned(started.key);
    setStarted(null);
  }, [started, targets]);
  useEffect(() => (sendOn ? onBatchComposer(space) : undefined), [sendOn, space]);
  const batch = useBatch(space, path);
  const [byHand, setByHand] = useState(false);
  const instanceOf = (projectId: string) => projects.find(p => p.id === projectId)?.instanceId ?? null;
  const labelled = sendOn && !!batch;
  const writer = sendOn && batch ? batchTarget(targets, batch.writerBox, instanceOf) as Target | null : null;
  // Once per batch: the composer is keyed by its target, so following a later change (another session on the writer
  // box turning active) would remount it and lose the note typed meanwhile (Bugbot, #2613).
  // Followed again only once the session it followed has gone from the space's sessions (Bugbot, #2613).
  const followed = useRef<{ batch: string; writer: string } | null>(null);
  const batchKey = batch ? `${batch.space}\n${batch.path}` : null;
  useEffect(() => {
    if (!batchKey) { followed.current = null; return; }
    const f = followed.current;
    if (!writer || byHand || (f && f.batch === batchKey && targets.some(t => fileChatTargetKey(t) === f.writer))) return;
    followed.current = { batch: batchKey, writer: fileChatTargetKey(writer) };
    if (fileChatTargetKey(writer) !== targetKey) setPinned(fileChatTargetKey(writer));
  }, [writer, byHand, targetKey, batchKey, targets]);
  const choose = (t: Target) => { noteLastChat(t); setPinned(fileChatTargetKey(t)); setByHand(true); };
  const chooseNew = () => { setPinned(NEW_SESSION_ID); setByHand(true); };
  const project = target ? projects.find(p => p.id === target.projectId) ?? null : null;
  // New session is the composer's target: picked, or the space has no session of the person's (flag on only).
  const newTarget = sendOn && !target;

  // The agent the message goes to: a small button at the start of the
  // composer's bar (LaunchPad's Button in a MenuTrigger; its IconButton draws
  // only sprite icons, which termag doesn't load, so the robot is inline).
  const newLabel = newSessionLabel(labelled);
  const agentPicker = (target || newTarget) && (
    <MenuTrigger>
      <TooltipTrigger delay={500}>
        <Button variant="minimal" size="small" className="fv-chat-agent" aria-label={`To: ${target ? fullName(target) : 'New session'}`}
          data-labelled={labelled || !target || undefined}>
          <AgentIcon status={target ? target.glyph : 'idle'} />
          {/* Where the batch of comments goes, said on the control itself while the composer carries one.
              An ordinary message keeps the bare control: the name is in its label and tooltip. New session
              always says so: the bare robot would read as one of the space's sessions. */}
          {(labelled || !target) && <span className="fv-chat-agent-label">To: {target ? target.name : 'New session'}</span>}
          <span className="chat-compose-caret" aria-hidden="true" />
        </Button>
        <Tooltip className="fv-lp">To: {target ? fullName(target) : `a new session in ${space}`}</Tooltip>
      </TooltipTrigger>
      <Popover className="fv-lp" placement="top start">
        <Menu aria-label={`Send to (${space})`} onAction={id => {
          if (id === NEW_SESSION_ID) { chooseNew(); return; }
          const t = targets.find(x => fileChatTargetKey(x) === id);
          if (t) choose(t);
        }}>
          {targets.map(t => (
            <MenuItem key={fileChatTargetKey(t)} id={fileChatTargetKey(t)} textValue={fullName(t)}>
              {`${fileChatTargetKey(t) === targetKey ? '✓ ' : ''}${fullName(t)}${writer && fileChatTargetKey(writer) === fileChatTargetKey(t) ? ' · wrote this page' : ''} · ${t.state}`}
            </MenuItem>
          ))}
          {/* Last, as the approved mock has it. */}
          {sendOn && (
            <MenuItem key={NEW_SESSION_ID} id={NEW_SESSION_ID} textValue={newLabel}>{`${newTarget ? '✓ ' : ''}${newLabel}`}</MenuItem>
          )}
        </Menu>
      </Popover>
    </MenuTrigger>
  );

  // A send to another of the space's sessions that failed after the person
  // picked this one: on the one line, with a way back to it, until seen there.
  useStripsVersion();
  const away = targets
    .filter(t => fileChatTargetKey(t) !== targetKey)
    .map(t => ({ t, failure: awayFailure(stripModelOf(fileChatTargetKey(t))) }))
    .filter((x): x is { t: Target; failure: { error: string } } => x.failure != null)
    .map(({ t, failure }) => ({ key: fileChatTargetKey(t), name: t.name, error: failure.error, go: () => choose(t) }));

  if (newTarget) {
    return (
      <FileChatNew key={space} space={space} path={path} agentPicker={agentPicker} batch={batch} away={away}
        started={started} onStarted={(key, seed) => setStarted({ key, seed })} />
    );
  }
  return (
    <>
      {target && project
        ? <FileChatSession key={targetKey} target={target} project={project} space={space} path={path} agentPicker={agentPicker} away={away} batch={sendOn ? batch : null}
            seed={targetKey ? seeds[targetKey] ?? null : null} onSeedTaken={() => setSeeds(s => { const n = { ...s }; delete n[targetKey!]; return n; })} />
        : (
          // No session in the space takes a message: a box that says so, and nothing to send.
          <div className="chat-bottom fv-chat">
            <form className="chat-composer" onSubmit={e => e.preventDefault()}>
              <textarea className="chat-input" rows={1} disabled aria-label="Message an agent" placeholder={`No agent session in ${space} to message`} />
            </form>
            <div className="chat-composer-notes" />
          </div>
        )}
    </>
  );
}

type AwayFailure = { key: string; name: string; error: string; go: () => void };

/** The conversation's composer for one target, under the file, with its one line. Keyed by target. */
/** What a New session started here hands its session's composer: the note a refused batch left, and why. */
type Seed = { text: string; error: string };

function FileChatSession({ target, project, space, path, agentPicker, away, batch, seed = null, onSeedTaken }: {
  target: Target; project: Project; space: string; path: string; agentPicker: React.ReactNode; away: AwayFailure[];
  /** Page comments this message carries (page-comments-send-enabled), or null. */
  batch: CommentBatch | null;
  seed?: Seed | null;
  onSeedTaken?: () => void;
}) {
  const key = fileChatTargetKey(target);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const follow = useRef<() => void>(() => {});
  // The session's agent, as its conversation's composer has it: a Cursor chat shows no Claude model picker here either.
  const agent = chatAgentOf(project, target.workstream);
  const s = useSdkChat(project, target.workstream, follow, {
    decorate: typed => fileChatMessage(typed, space, path),
    // Into this target's strip even when the person has picked another
    // meanwhile (this instance is gone then): the message is this session's.
    onSend: e => {
      if (e.phase === 'sending') dispatchStrip(key, { type: 'sending', text: e.message, occurrence: e.occurrence });
      else if (e.phase === 'queued') dispatchStrip(key, { type: 'queued', text: e.message });
      // On screen, the composer puts the text back and says why; gone (another
      // target picked meanwhile), the session's strip and box take it.
      else if (e.phase === 'unsent') dispatchStrip(key, mounted.current ? { type: 'unsent' } : { type: 'unsent', away: { error: e.error, typed: e.typed, images: e.images } });
      else dispatchStrip(key, { type: e.phase });
      if ((e.phase === 'sending' || e.phase === 'queued') && mounted.current) {
        // Talking to it makes it the one this tab came from.
        noteLastChat(target);
      }
    },
    autoFocus: false,
    escapeAnywhere: false,
    // Gone (another target picked), a failure must not write this session's
    // draft: the strip keeps the text, and the box takes it back when shown.
    keepsFailed: () => mounted.current,
  });
  const { chat, history, setText, composer, unsent, setUnsent, sendUnsent, canSend, dragging, dropHandlers, sendsLive, queued, queueError, retryQueued, status } = s;

  // The pre-ready queue as it is now, with how many bubbles carry its text once the history is in.
  const queueCount = queued != null && history === 'ok' ? countSent(chat, queued) : null;
  useEffect(() => {
    dispatchStrip(key, { type: 'queue', text: s.queuedText, error: queueError, count: queueCount });
  }, [key, queued, queueError, queueCount]);
  const model = useStripModel(key);
  const strip = stripState(model, chat);

  // A link in the file fills the box, focused and in view, for the person to read, edit and send.
  const textNow = useRef(s.text);
  textNow.current = s.text;
  const lastFill = useRef<string | null>(null);
  useEffect(() => onComposeFill(space, fill => {
    const { draft, replaced } = filledDraft(textNow.current, lastFill.current, fill);
    const next = draft.slice(0, MAX_TEXT);
    lastFill.current = replaced ? next : null;
    setText(next);
    requestAnimationFrame(() => {
      const el = composer.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(next.length, next.length);
      el.scrollIntoView?.({ block: 'nearest' });
    });
  }), [space, composer, setText]);
  useEffect(() => { if (!s.text) lastFill.current = null; }, [s.text]);

  // Sends that failed after this session's composer was gone: their texts come
  // back into this box, each once and in the order sent, after whatever the
  // box holds (the draft the person kept typing here), and the strip shows the
  // failure, so the note above stops. The strip's list is the only copy (the
  // gone composer left the draft alone), so nothing here can repeat a text.
  const restoredFrom = useRef<readonly string[] | null>(null);
  useEffect(() => {
    const back = model.restore;
    if (!back.length || restoredFrom.current === back) return;
    restoredFrom.current = back;
    const cur = textNow.current.trimEnd();
    setText([cur, ...back].filter(Boolean).join('\n').slice(0, MAX_TEXT));
    dispatchStrip(key, { type: 'restored' });
  }, [model.restore, key, setText]);
  useEffect(() => { if (awayFailure(model)) dispatchStrip(key, { type: 'seen' }); }, [model, key]);

  const retry = () => { dispatchStrip(key, { type: 'retry' }); retryQueued(); };

  // The comments (page-comments-send-enabled, CommentsCard.tsx), cards in the composer's quote stack: Send marks the
  // threads sent to this session and sends their message, after what's typed here.
  const commentsChat = useCommentsChat(s, target.name);
  const { card, offer, setError: setBatchError } = useCommentsCard(commentsChat, s, { space, path, batch, to: target, seeded: !!seed });
  // Started here by New session, which couldn't send the batch once the session was made: its note and why, once.
  // A seed's line stays: the card it came with is no news (New session started the session it moved to).
  useEffect(() => {
    if (!seed) return;
    if (seed.text) setText(seed.text.slice(0, MAX_TEXT));
    setBatchError(seed.error);
    onSeedTaken?.();
  }, [seed]); // eslint-disable-line react-hooks/exhaustive-deps
  const line = fileLine(strip, { name: target.name, agentName: agent.name, status, running: chat.running, live: sendsLive, unsent: unsent.length, away });
  const awayGo = line.away ? away.find(a => a.key === line.away!.key) : undefined;

  // One line, fixed height, in the status line's place. Nothing here grows:
  // the reply itself is in the conversation (Open).
  const statusLine = (
    <div className="fv-chat-line" data-tone={line.tone} data-strip={strip.kind} role="status" aria-live="polite">
      {line.spinner && <span className="sdk-spinner" aria-hidden="true" />}
      {/* The agent's name is cut first (about 16 characters, the full name on hover), so the status and Open stay in view. */}
      <span className="fv-chat-line-text">
        <span className="fv-chat-line-name" title={fullName(target)}>{line.name}</span>
        <span className="fv-chat-line-status" title={line.text}>{line.status}</span>
      </span>
      {line.retry && <Button variant="minimal" size="small" className="fv-chat-line-btn chat-queued-retry" onPress={retry}>Retry</Button>}
      {line.unsent > 0 && (
        <DialogTrigger>
          <Button variant="minimal" size="small" className="fv-chat-line-btn fv-chat-unsent">{line.unsent} not sent · Show</Button>
          <Popover className="fv-lp fv-chat-unsent-pop" placement="top end">
            <Dialog aria-label="Not sent">
              {/* What Stop took back before it went, as in the conversation's transcript. */}
              <UnsentMessages messages={unsent} projectId={project.id} workstream={target.workstream} disabled={!canSend} onSend={sendUnsent} onDiscard={i => setUnsent(u => u.filter((_, j) => j !== i))} />
            </Dialog>
          </Popover>
        </DialogTrigger>
      )}
      {line.away && awayGo && (
        <Button variant="minimal" size="small" className="fv-chat-line-btn fv-chat-away" aria-label={`Not sent to ${line.away.name}: ${line.away.error}. Its text is back in its box. Go to ${line.away.name}`}
          data-tip={`Not sent to ${line.away.name}: ${line.away.error}`}
          onPress={awayGo.go}>
          {/* The name is in the label and tooltip only: an agent's name can be long. */}
          {`Not sent${line.awayMore ? ` (${line.awayMore + 1})` : ''} · Go`}
        </Button>
      )}
      <Link className="fv-chat-open" to={itemHref({ kind: 'chat', projectId: target.projectId, workstream: target.workstream }, target.tab)}
        onClick={() => noteLastChat(target)}>Open</Link>
      {line.dismiss && (
        <Button variant="minimal" size="small" className="fv-chat-line-btn fv-chat-line-dismiss" aria-label="Dismiss" onPress={() => dispatchStrip(key, { type: 'dismiss' })}>×</Button>
      )}
    </div>
  );

  return (
    <div className="fv-chat-host" {...dropHandlers}>
      {dragging && <div className="chat-drop-overlay" aria-hidden="true">Drop images to attach</div>}
      <SdkComposer s={s} project={project} workstream={target.workstream} className="fv-chat" barStart={agentPicker} statusLine={statusLine}
        placeholderWho="an agent about this file" noReserve claudeCode={agent.claudeCode} picksModel={agent.picksModel} agentName={agent.name} card={card} offer={offer} />
    </div>
  );
}

/** The power states a create wakes a box from (backend services/projectSetup.ts WAKEABLE_BOX_STATUSES), as New session reads them. */
const WAKEABLE_STATUSES = ['stopped', 'hibernated', 'starting', 'stopping', 'hibernating'];
/** The power states the create takes a box in without Runs on: Auto (NewChat.tsx chosenBoxUp). */
const UP_STATUSES = ['ready', 'provisioning', 'awaiting-agent'];
const browserStore = () => (typeof localStorage !== 'undefined' ? localStorage : null);

/** What a failed start says: the API's words, else the step's. */
function startFailure(err: unknown, step: FileStartStep | null, space: string): string {
  if (step === 'box') return apiErrorText(err, 'Could not launch a box');
  if (step === 'space') return apiErrorText(err, `Could not add your box to ${space}`);
  return apiErrorText(err, 'Could not start the session');
}

type StartedRef = { projectId: string; workstream: string };

/**
 * The composer with New session as its target (page-comments-send-enabled, chat/fileNewSession.ts): picked in To:, or
 * the only one when the space has no session of the person's. Send starts the session at once, saying each step on
 * the line (a box launching, the space added to it, a box waking), with nothing to wait on behind a disabled box;
 * the message, a batch's included, waits in the new session's queue and goes to the orchestrator now. Once the space
 * lists the session the composer is its own (FileChatSession), which shows it starting.
 *
 * Its input and Send are the conversation composer's own (SdkComposer's textarea and send button), not LaunchPad's,
 * so the box keeps its look and place when the session takes it over.
 */
function FileChatNew({ space, path, agentPicker, batch, away, started, onStarted }: {
  space: string; path: string; agentPicker: React.ReactNode; batch: CommentBatch | null; away: AwayFailure[];
  started: { key: string } | null;
  onStarted: (key: string, seed: Seed | null) => void;
}) {
  const data = useSimpleDataIfAny();
  const { projects, reloadProjects } = useProjects();
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const placementOn = useFlag(FLAGS.boxPlacement, false);
  const worktreeOn = useFlag(FLAGS.chatWorktreeSessions, false);
  // A project's files take a session of that project only while both are on (the server puts the session there
  // then); otherwise a project's saved files are a space like any other, and the projects aren't waited on (with
  // user-projects-enabled off, simpleData's reader never settles).
  const projectsOn = useFlag(FLAGS.userProjects, false);
  const projectFilesOn = useFlag(FLAGS.projectFiles, false);
  const userProjects = projectsOn && projectFilesOn ? data?.userProjects : undefined;
  const home = fileSessionHome(space, userProjects?.list ?? null);
  const [text, setText] = useState('');
  const [step, setStep] = useState<FileStartStep | null>(null);
  const [onBox, setOnBox] = useState<Instance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [session, setSession] = useState<StartedRef | null>(null);
  // A box an earlier try launched: the next Send uses it, never launching another (as New session's retry does).
  const made = useRef<{ box: Instance | null }>({ box: null });
  const [fallbackName] = useState(() => funnyProjectName());
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (batch) void ensureLaunchPadSprite(); }, [batch]);
  // The Comments panel's open threads not in the message yet (its "Add N"), and the cards' numbering, which it shows.
  const offered = useBatchOffer(space, path);
  const firstCard = useCallback((n: number) => setBatchFirst(space, n), [space]);
  // The card came, or grew: the box is for its note, in view, as in a session's composer.
  const shown = useRef(0);
  useEffect(() => {
    const n = batch?.threads.length ?? 0;
    const grew = n > shown.current;
    shown.current = n;
    if (!batch || !grew) return;
    setBatchError(null);
    requestAnimationFrame(() => { input.current?.focus({ preventScroll: true }); input.current?.scrollIntoView?.({ block: 'nearest' }); });
  }, [batch?.threads.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where it starts has to be known first: the person's boxes (else Send would launch a box they have), and their
  // projects (else a project's files would read as any other space).
  const ready = boxFeed.hasLoaded() && (userProjects == null || (userProjects.settled && !userProjects.failed));
  const busy = step !== null || started !== null;
  const canSend = ready && !busy && (!!text.trim() || !!batch);

  // Taken at once: a second Enter before the first's render lands starts nothing more.
  const sending = useRef(false);
  const send = async () => {
    if (!canSend || !data || sending.current) return;
    sending.current = true;
    try { await start(); } finally { sending.current = false; }
  };
  const start = async () => {
    if (!data) return;
    const typed = text;
    // Too long to send even before a batch's text joins it: said now, with nothing started.
    const tooLong = messageTooLong(fileChatMessage(typed, space, path));
    if (tooLong) { setError(tooLong); return; }
    setError(null);
    setStep('chat');
    const last = readLastPick(browserStore());
    const model = startModel(last.model);
    const deps: FileStartDeps = {
      placement: (userProjectId, repos) => (placementOn ? boxesApi.placement(repos, null, userProjectId) : Promise.resolve(null)),
      createBox: async (name, repo) => {
        const r = await instancesApi.create(name, 'ec2', { repo });
        boxFeed.upsert(r.instance);
        return r.instance;
      },
      addBox: (s, box) => spacesApi.addBox(s, box),
      createProject: body => projectsApi.create(body as Parameters<typeof projectsApi.create>[0]),
      createWorkstream: (projectId, body) => workstreamsApi.create(projectId, body as Parameters<typeof workstreamsApi.create>[1]),
      replaySessionId,
      store: browserStore(),
    };
    let at: Awaited<ReturnType<typeof startFileSession>>;
    let failedAt: FileStartStep | null = 'chat';
    try {
      at = await startFileSession({
        // With Runs on: Auto a parked box is woken by the create; without it, the create takes only a box that is up or
        // coming up (as New session's chosenBoxUp), so a parked one is never picked.
        home, boxes: placementOn ? placementBoxes(boxes) : boxes.filter(b => UP_STATUSES.includes(b.status)), boxNames: boxes.map(b => b.name), spaceIndex: data.spaces.index, projects, model, worktrees: worktreeOn,
        typed, fallbackName, made: made.current,
      }, deps, (s, box) => { failedAt = s; setStep(s); if (box) setOnBox(box); });
    } catch (err) {
      setStep(null);
      setError(startFailure(err, failedAt, space));
      return;
    }
    made.current.box = null;
    const ref = { projectId: at.projectId, workstream: at.workstream };
    const key = fileChatTargetKey(ref);
    setSession(ref);
    // Its first message goes at the model and effort this start used, as New session's does.
    if (at.workstream !== 'main') writeModelPick(`${at.projectId}|${at.workstream}`, model);
    if (last.effort) writeEffortPick(`${at.projectId}|${at.workstream}`, last.effort);
    // A tab in the space, so the space lists it (the sidebar groups a chat by its own space) and this composer moves to it.
    data.items.open({ kind: 'chat', ...ref }, null);
    noteLastChat(ref);
    // A parked box its create woke: read again, so the session says it's waking.
    if (WAKEABLE_STATUSES.includes(at.box.status)) void boxFeed.reload();
    const done = (seed: Seed | null) => {
      void reloadProjects().catch(() => {});
      setStep(null);
      onStarted(key, seed);
    };
    let body = typed.trim();
    let batchId: string | null = null;
    const sent = batch ? batch.threads.map(t => t.id) : [];
    if (batch) {
      // The same places as a send to a session already there (batchPlaces): headings, and a Markdown file's lines and kinds.
      const { headings, lines, kinds } = batchPlaces(batch);
      try {
        const r = await pageCommentsApi.send(space, path, sent, { ...ref, name: at.name }, headings, lines, kinds);
        body = body ? `${body}\n\n${r.message}` : r.message;
        batchId = r.batch;
      } catch (err) {
        // The session is there: the composer moves to it, with the note and why, for a Send there.
        done({ text: typed, error: batchRefusal(err, space) });
        return;
      }
    }
    const message = fileChatMessage(body, space, path);
    // The note and the batch's text together may be more than a message can be: the marks go back, and the card and
    // the note stay for the person to shorten, in the new session's composer.
    const long = messageTooLong(message);
    if (long) {
      if (batchId) void pageCommentsApi.unsend(space, batchId).catch(() => {});
      done({ text: typed, error: `${long}, or send fewer comments` });
      return;
    }
    // As a send whose id is the batch's: the orchestrator binds the turn that takes it and settles that batch at the
    // turn's end (backend sentSettle.ts), as a batch sent to an existing session.
    if (!queueFirstMessage(browserStore(), at.projectId, at.workstream, message, batchId)) {
      if (batchId) void pageCommentsApi.unsend(space, batchId).catch(() => {});
      done({ text: typed, error: 'This browser couldn\'t keep the message for the new session. Send it again here.' });
      return;
    }
    handOffQueued({
      key: queueKey(at.projectId, at.workstream), projectId: at.projectId, workstream: at.workstream, raw: true, send: queuedSender,
      onSent: () => { void reloadProjects().catch(() => {}); },
    });
    // Only the threads this send took: any added to the card while the session started stay for the next Send.
    for (const t of sent) dropFromBatch(space, t);
    setText('');
    done(null);
  };

  const where = home.kind === 'project' ? home.project.name : space;
  const line = error ? { tone: 'error', spinner: false, name: 'New session', status: ` · ${error}` }
    : started ? { tone: 'working', spinner: true, name: 'New session', status: ' · starting…' }
    : step === 'box' ? { tone: 'working', spinner: true, name: 'New session', status: ' · launching a box…' }
    : step === 'space' ? { tone: 'working', spinner: true, name: 'New session', status: ` · adding ${onBox?.name ?? 'your box'} to ${space}…` }
    : step === 'chat' ? { tone: 'working', spinner: true, name: 'New session', status: onBox && WAKEABLE_STATUSES.includes(onBox.status) ? ` · waking ${onBox.name}…` : ' · starting…' }
    : userProjects?.failed ? { tone: 'error', spinner: false, name: 'New session', status: ' · your projects couldn\'t be read. Reload the page to try again.' }
    : !ready ? { tone: 'idle', spinner: false, name: 'New session', status: ' · checking your boxes…' }
    : { tone: 'idle', spinner: false, name: 'New session', status: ` · starts in ${where} when you send` };
  const awayGo = away[0];
  return (
    <div className="fv-chat-host">
      <div className="chat-bottom fv-chat">
        <div className="fv-chat-line" data-tone={line.tone} role="status" aria-live="polite">
          {line.spinner && <span className="sdk-spinner" aria-hidden="true" />}
          <span className="fv-chat-line-text">
            <span className="fv-chat-line-name">{line.name}</span>
            <span className="fv-chat-line-status" title={line.status.slice(3)}>{line.status}</span>
          </span>
          {awayGo && (
            <Button variant="minimal" size="small" className="fv-chat-line-btn fv-chat-away" aria-label={`Not sent to ${awayGo.name}: ${awayGo.error}. Its text is back in its box. Go to ${awayGo.name}`}
              data-tip={`Not sent to ${awayGo.name}: ${awayGo.error}`} onPress={awayGo.go}>
              {`Not sent${away.length > 1 ? ` (${away.length})` : ''} · Go`}
            </Button>
          )}
          {/* Started, before the space lists it: the way to it now. */}
          {session && started && <Link className="fv-chat-open" to={itemHref({ kind: 'chat', ...session })}>Open</Link>}
        </div>
        <form className="chat-composer" onSubmit={e => { e.preventDefault(); void send(); }}>
          {offered && <CommentOffer count={offered.threads.length} inMessage={batch?.threads.length ?? 0} onAdd={() => addOffered(space, path)} disabled={busy} />}
          {batch && <CommentCards disabled={busy} comments={{ threads: batch.threads, onRemove: id => dropFromBatch(space, id), onShow: id => showThreadInFile(space, path, id), onFirst: firstCard }} />}
          {batch && batchError && <div className="chat-composer-note" data-error="" role="alert">{batchError}</div>}
          <textarea
            ref={input}
            className="chat-input"
            rows={1}
            value={text}
            aria-label="Message a new session"
            placeholder={batch ? 'Anything else…' : 'Message an agent about this file…'}
            onChange={e => setText(e.target.value.slice(0, MAX_TEXT))}
            onKeyDown={e => {
              if (isSendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void send(); }
            }}
            disabled={busy}
          />
          <div className="chat-composer-bar">
            {agentPicker}
            <div className="chat-compose-actions">
              <div className="chat-compose-end">
                {(text.trim() || batch) && (
                  <button type="submit" className="chat-send-btn" aria-label="Send (Enter)" title="Send (Enter)" disabled={!canSend}>
                    <SendIcon />
                  </button>
                )}
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
