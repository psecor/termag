// A file with comments on it: the file drawn by its
// surface (surface.ts; an HTML page in its sandboxed frames, PageFrame, unless
// another is given), and termag's side of the comment layer: the
// bar (Comment, Comments), the panel of threads with replies, resolve and
// reopen, the composer, the selection's Comment chip and the live toasts.
// Everything a person types or presses is here, in termag's DOM; the page
// only says where things are.
import { Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Button, ButtonGroup, Dialog, IconButton, Label, Popover, SnackbarRegion, Tab, TabList, TabPanel, Tabs, TextArea, TextField,
  Toast, ToggleButton, Tooltip, TooltipTrigger, snackbarQueue, toastRegionStyles,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { FLAGS, useFlag } from '../flags';
import { ensureLaunchPadSprite } from '../launchpad/sprite';
import { LP_THEME } from '../launchpad/theme';
import { REPLAY_BLOCK_CLASS } from '../observability';
import type { PageCommentView, PageThreadView } from '../services/api';
import { agoLabel } from '../utils/automationSchedule';
import { PageFrame } from './PageFrame';
import type { CommentSurface, CommentSurfaceHandle } from './surface';
import { anchorLabel, counts, initials, nextOpen, partition, pinsFor, shownIn, type Arrival, type CommentsTab, type Resolution } from './commentsModel';
import { ASKED_PICK_MS, type FrameRect, type PageAnchor } from './frameProtocol';
import { usePageComments } from './usePageComments';
import { onCommentsAsk, takeCommentsAsk } from './openComments';
import { PageFocusContext, newLineAt } from './pageFocus';
import { useMarkPageRead } from '../notifications/inbox';
import { SEND_MAX, addToBatch, batchThread, headingFor, offerBatch, onShowThread, parsePage, restageBatch, sendable, useBatch, useBatchComposer, useBatchFirst, usePageQuote } from './sendBatch';
import { clampQuote } from '../chat/quoteReply';
import { isQuoteKey, keyIsTaken } from '../chat/useQuoteSelection';
import './pageComments.css';
import { PersonAvatar } from '../components/PersonAvatar';

/** How long a pin that just arrived pulses. */
const FRESH_MS = 2500;
/**
 * A notice queue of this layer's own: LaunchPad's global snackbarQueue is shared with the sidebar's region (whose
 * notices would show twice), so a new one is made from its class, which every LaunchPad region takes as `queue`.
 */
type NoticeQueue = typeof snackbarQueue;
function newQueue(): NoticeQueue {
  const Queue = Object.getPrototypeOf(snackbarQueue).constructor as new (o?: { maxVisibleToasts?: number }) => NoticeQueue;
  return new Queue({ maxVisibleToasts: 3 });
}

/** The layer that takes Ctrl+Shift+C, N and Escape: the one the person last used (the main file and a side-panel file can both be open). */
let keysLayer: symbol | null = null;
/**
 * The layer presenting, if any (two files can be open: the main pane and a side panel). Another layer's composer and
 * notices then stay under the presentation, off the shared screen (Bugbot).
 */
let presentingLayer: string | null = null;
const presentingListeners = new Set<() => void>();
function setPresentingLayer(id: string | null): void {
  presentingLayer = id;
  for (const fn of presentingListeners) fn();
}
const presentingStore = {
  subscribe(fn: () => void) { presentingListeners.add(fn); return () => { presentingListeners.delete(fn); }; },
  get: () => presentingLayer,
};
/** Every mounted layer, oldest first: the keys go to the newest one left when their owner goes. */
const layers: symbol[] = [];

/** Below this width the panel doesn't fit beside the page: it starts shut and opens over the page (a Tools tab). */
const NARROW_PX = 760;

/**
 * The comment shortcut, Ctrl+Shift+C, as the Mac writes it there. A plain C is a letter, typed into the page.
 * On Windows and Linux, Chrome keeps Ctrl+Shift+C for Inspect, so there only the Comment button does it.
 */
const COMMENT_KEYS = /mac|iphone|ipad|ipod/i.test(typeof navigator === 'undefined' ? '' : navigator.platform) ? '⌃⇧C' : 'Ctrl+Shift+C';

function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || !!el.closest?.('[role="dialog"]'));
}

function Who({ c }: { c: Pick<PageCommentView, 'author' | 'createdAt'> }) {
  return (
    <span className="pc-who">
      {/* Not a control. Plain: LaunchPad's InitialsAvatar draws nothing behind the letters in termag's theme. An agent's comment keeps its square of initials. */}
      {c.author.box
        ? <span className="pc-avatar" data-agent="" aria-hidden="true">{initials(c.author.name)}</span>
        : <PersonAvatar userId={c.author.userId} look="plain" className="pc-avatar" initials={initials(c.author.name)} />}
      <span className="pc-name">{c.author.name}</span>
      {c.author.box && <span className="pc-agent" data-tip={`An agent on ${c.author.box}, with ${c.author.name}'s access`}>agent on {c.author.box}</span>}
      <span className="pc-when">{agoLabel(c.createdAt)}</span>
    </span>
  );
}

function Comment({ c, onRemove, replies }: { c: PageCommentView; onRemove: (id: string) => void; replies?: number }) {
  // A thread's first comment takes its replies with it (the delete route): its button says so.
  const what = replies === undefined ? 'Remove this reply'
    : replies === 0 ? 'Remove this thread' : `Remove this thread and its ${replies === 1 ? 'reply' : `${replies} replies`}`;
  return (
    <div className="pc-comment">
      <div className="pc-comment-head">
        <Who c={c} />
        {c.canRemove && (
          <TooltipTrigger delay={300}>
            <IconButton icon="delete" variant="minimal" size="small" aria-label={what} className="pc-remove" onPress={() => onRemove(c.id)} />
            <Tooltip>{what}</Tooltip>
          </TooltipTrigger>
        )}
      </div>
      <p className="pc-body">{c.body}</p>
    </div>
  );
}

/**
 * What a thread sent to an agent says, to everyone who can read the space (it arrives live, as a comment does):
 * being worked on, or answered and left open for a person. A resolved one says nothing more: its replies say it.
 */
function SentLine({ t }: { t: PageThreadView }) {
  const sent = t.sent;
  if (!sent) return null;
  const first = sent.by.name.split(/\s+/)[0] || sent.by.name;
  if (sent.state === 'working') {
    return <div className="pc-sent" role="status"><span className="sdk-spinner" aria-hidden="true" />With {sent.to.name} · sent by {first}</div>;
  }
  if (sent.state === 'replied' && !t.resolved) return <div className="pc-sent" data-tone="reply">{sent.to.name} replied · waiting on you</div>;
  return null;
}

interface ThreadProps {
  t: PageThreadView;
  active: boolean;
  gone: boolean;
  canComment: boolean;
  onSelect: (id: string) => void;
  onReply: (id: string, body: string) => Promise<boolean>;
  onResolved: (id: string, resolved: boolean) => void;
  onRemove: (id: string) => void;
  /**
   * Sending to an agent: an open thread nobody has sent shows Add, or, once in the message, its card's number
   * there; null when it can't be sent (none of its kind, or no composer to carry it).
   */
  add: { n: number | null; onAdd: () => void; full: boolean } | null;
  /** Found again after an edit, on a block whose words changed (a selection-first surface's). */
  edited?: boolean;
  /** Opened from the inbox: how many of its newest comments are new, for the "N new" line. */
  fresh?: number;
}

function Thread({ t, active, gone, canComment, onSelect, onReply, onResolved, onRemove, add, edited, fresh = 0 }: ThreadProps) {
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const newAt = newLineAt(1 + t.replies.length, fresh);
  const send = async () => {
    if (!reply.trim() || busy) return;
    setBusy(true);
    if (await onReply(t.id, reply)) setReply('');
    setBusy(false);
  };
  return (
    <article className="pc-thread" data-active={active || undefined} data-resolved={t.resolved ? '' : undefined} aria-label={`Comment on ${anchorLabel(t, 40)}`}>
      <div className="pc-thread-top">
        <Button variant="minimal" size="small" className="pc-thread-anchor" onPress={() => onSelect(t.id)} aria-pressed={active}>
          {t.resolved && <span className="pc-resolved-tag">Resolved</span>}
          {edited && <span className="pc-resolved-tag pc-edited">Edited</span>}
          <span className="pc-quote">{gone ? `“${anchorLabel(t)}”` : anchorLabel(t)}</span>
        </Button>
        {add && (add.n != null
          ? <span className="pc-in-message chat-quote-n" role="img" aria-label={`In your message as ${add.n}`}>{add.n}</span>
          : <Button size="small" className="pc-add" isDisabled={add.full} onPress={add.onAdd}
            aria-label={`Add the thread on ${anchorLabel(t, 40)} to your message`}
            aria-description={add.full ? `The message already has ${SEND_MAX} threads` : undefined}><Icon name="add" size="small" />Add</Button>)}
      </div>
      <Comment c={t} onRemove={onRemove} replies={t.replies.length} />
      {active ? t.replies.map((r, i) => (
        <Fragment key={r.id}>
          {/* Opened from the inbox: where the comments new since it was read start. */}
          {newAt === i + 1 && <div className="pc-new-line">{fresh} new</div>}
          <Comment c={r} onRemove={onRemove} />
        </Fragment>
      )) : t.replies.length > 0 && (
        <Button variant="minimal" size="small" className="pc-more" onPress={() => onSelect(t.id)}>
          {t.replies.length === 1 ? '1 reply' : `${t.replies.length} replies`}
        </Button>
      )}
      <SentLine t={t} />
      {t.resolved && active && (
        <div className="pc-resolved-by">Resolved by {t.resolved.by.name}{t.resolved.by.box ? ` (agent on ${t.resolved.by.box})` : ''} {agoLabel(t.resolved.at)}</div>
      )}
      {active && canComment && (
        <div className="pc-reply">
          <TextField aria-label="Reply" value={reply} onChange={setReply} className="pc-field">
            <TextArea rows={2} placeholder="Reply…"
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
          </TextField>
          <ButtonGroup className="pc-actions">
            {t.resolved
              ? <Button size="small" onPress={() => onResolved(t.id, false)}><Icon name="arrow-undo" size="medium" />Reopen</Button>
              : <Button size="small" onPress={() => onResolved(t.id, true)}><Icon name="check" size="medium" />Resolve</Button>}
            <Button size="small" variant="primary" isDisabled={!reply.trim() || busy} onPress={() => void send()}>Reply</Button>
          </ButtonGroup>
        </div>
      )}
    </article>
  );
}

/**
 * The chip's size, for keeping all of it inside the page's frame: room for Comment and its shortcut, which is wider
 * spelled out (Ctrl+Shift+C, 35 px more than ⌃⇧C) (Bugbot).
 */
const CHIP_W = COMMENT_KEYS === '⌃⇧C' ? 164 : 200;
/** Quote and its R, when the chip has it (6/7). */
const QUOTE_W = 96;
/**
 * How long after Quote asks the page for the selection's pick that pick is taken as a quote, not a comment: as long as
 * the page's frame takes an asked pick at all (PageFrame.tsx), so a slow answer is never a comment (Bugbot, #2811).
 */
const QUOTE_PICK_MS = ASKED_PICK_MS;
const CHIP_H = 34;

/**
 * Where the selection's Comment chip goes: wholly inside the frame's box, above the selection's end, else below it;
 * null when the box can't hold it. A page chooses the selection, so it must never put termag's button over termag.
 */
export function chipPlace(sel: FrameRect, box: { left: number; top: number; right: number; bottom: number } | null, w = CHIP_W): { left: number; top: number; width: number } | null {
  if (!box || box.right - box.left < w + 8 || box.bottom - box.top < CHIP_H + 8) return null;
  const left = Math.min(Math.max(sel.x + sel.w - w, box.left + 4), box.right - w - 4);
  const above = sel.y - CHIP_H - 6;
  const below = sel.y + sel.h + 6;
  const top = above >= box.top + 4 ? above : Math.min(Math.max(below, box.top + 4), box.bottom - CHIP_H - 4);
  return { left, top, width: w };
}

/**
 * Where the composer opens: the place PageFrame gave (the click's point, or a selection's first visible line), so
 * a big element (a section, the whole page) doesn't push it off the screen.
 */
export function composerAt(d: { anchor: PageAnchor; rect: FrameRect }): { left: number; top: number; width: number; height: number } {
  const { rect } = d;
  return { left: rect.x, top: rect.y, width: Math.max(1, rect.w), height: Math.max(1, Math.min(rect.h, 32)) };
}

/**
 * The page's link: its /files/ link, which survives a sign-in (the server stashes it) and opens a member's view
 * with its comments (spaceFiles.ts pageView).
 */
export function pageLink(origin: string, space: string, path: string): string {
  return `${origin}/termag/files/${encodeURIComponent(space)}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export interface PageCommentsProps {
  space: string;
  path: string;
  /** The file's text: an HTML page's markup for the default surface. A new value is a new version of the file. */
  content: string;
  title: string;
  frameClassName?: string;
  /** What draws the file under the comments; the HTML page in its sandboxed frames (PageFrame) unless given. */
  surface?: CommentSurface;
}

/** The default surface: `content` as an HTML page in its sandboxed frames. */
function pageSurface(html: string, title: string, className: string | undefined): CommentSurface {
  return {
    framed: true,
    render: (props, ref) => <PageFrame ref={ref} className={className} title={title} html={html} {...props} />,
  };
}

export function PageComments({ space, path, content, title, frameClassName, surface: given }: PageCommentsProps) {
  const surface = useMemo(() => given ?? pageSurface(content, title, frameClassName), [given, content, title, frameClassName]);
  // A Markdown file: no comment mode, a comment starts from a selection (surface.ts).
  const selFirst = !!surface.selectionFirst;
  const frame = useRef<CommentSurfaceHandle>(null);
  const [commenting, setCommenting] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const queue = useMemo(newQueue, []);
  // This layer takes the keys once the person uses it, or first if none has yet.
  const me = useMemo(() => Symbol('page-comments'), []);
  const layerId = useId();
  // A class naming this layer's own portaled parts (composer, notices); useId's characters aren't all CSS-safe.
  const ownClass = `pc-of-${layerId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const presenting = useSyncExternalStore(presentingStore.subscribe, presentingStore.get, presentingStore.get);
  const under = presenting !== null && presenting !== layerId ? ' pc-under' : '';
  useEffect(() => {
    layers.push(me);
    keysLayer ??= me;
    const el = rootRef.current;
    // Only termag's own controls take the keys: the page's frame can be focused by the page's own script, which must
    // not choose the file a later C arms (security review).
    const claim = (e: Event) => { if ((e.target as Element | null)?.tagName !== 'IFRAME') keysLayer = me; };
    el?.addEventListener('pointerdown', claim, true);
    el?.addEventListener('focusin', claim, true);
    return () => {
      el?.removeEventListener('pointerdown', claim, true);
      el?.removeEventListener('focusin', claim, true);
      layers.splice(layers.indexOf(me), 1);
      if (keysLayer === me) keysLayer = layers[layers.length - 1] ?? null;
    };
  }, [me]);
  // The panel beside the page where it fits; in a narrow pane it starts shut and opens over the page. Unknown
  // (null) until measured, before the first paint, so a narrow pane never draws the panel for a frame (Bugbot). A
  // width of 0 is a pane not laid out yet, measured again by the observer: wide until then.
  const [narrow, setNarrow] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    setNarrow(w > 0 && w < NARROW_PX);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { setNarrow(el.getBoundingClientRect().width < NARROW_PX); setSelection(null); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [panelPref, setPanelPref] = useState<boolean | null>(null);
  // Opening or shutting the panel moves the page: a chip placed for the old layout goes.
  const setPanel = useCallback((open: boolean) => { setSelection(null); setPanelPref(open); }, []);
  useEffect(() => {
    const gone = () => setSelection(null);
    window.addEventListener('resize', gone);
    return () => window.removeEventListener('resize', gone);
  }, []);
  const panel = panelPref ?? narrow === false;
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  // A thread to scroll the page to once its pin has gone to the page (a tab switch sends new pins first).
  const [revealing, setRevealing] = useState<string | null>(null);
  // Each composer's own number: a post that answers after its composer closed leaves a newer one alone.
  const draftSeq = useRef(0);
  // How often the page moved under the open composer: the popover is told to place itself again each time.
  const [draftMoves, setDraftMoves] = useState(0);
  // Present mode: the page fills the screen for a call, comments still arrive.
  const [present, setPresent] = useState(false);
  const [copied, setCopied] = useState(false);
  const link = typeof window !== 'undefined' ? pageLink(window.location.origin, space, path) : '';
  const [tab, setTab] = useState<CommentsTab>('open');
  const [active, setActive] = useState<string | null>(null);
  const [resolution, setResolution] = useState<Resolution>(new Map());
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [draft, setDraft] = useState<{ anchor: PageAnchor; rect: FrameRect } | null>(null);
  const [text, setText] = useState('');
  const textRef = useRef('');
  textRef.current = text;
  const [posting, setPosting] = useState(false);
  const [selection, setSelection] = useState<FrameRect | null>(null);
  const anchorBox = useRef<HTMLDivElement>(null);
  const frameEl = () => rootRef.current?.querySelector('iframe[data-page-frame]') ?? null;
  // Read by the focus listener below, which is set up once.
  const framed = useRef(surface.framed);
  framed.current = surface.framed;
  // Whether one of termag's own inputs has focus (the composer, a reply, the file chat): the page is inert then.
  const [termagTyping, setTermagTyping] = useState(false);
  useEffect(() => {
    const update = () => {
      const el = document.activeElement;
      setTermagTyping(!!el && el.tagName !== 'IFRAME' && typing(el));
      // The selection chip is there only while the person is in the page: leaving it (for anything but the chip
      // itself, which a press focuses) takes the chip away.
      // A frame's own script can post a selection, so its chip needs the frame to have focus (surface.ts, `framed`).
      if (framed.current && el !== frameEl() && !(el && chipRef.current?.contains(el))) setSelection(null);
    };
    // focusout fires before the next element has focus: look once it has.
    const later = () => window.setTimeout(update, 0);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', later);
    update();
    return () => { document.removeEventListener('focusin', update); document.removeEventListener('focusout', later); };
  }, []);

  const threadsRef = useRef<PageThreadView[]>([]);
  const tabRef = useRef<CommentsTab>('open');
  tabRef.current = tab;
  // openPanel is false for a page's own pin or N while presenting: a forged one mustn't paint the comments back onto the
  // shared screen (security review).
  const focusThread = useCallback((id: string, reveal = true, openPanel = true) => {
    setActive(id);
    if (openPanel) setPanel(true);
    // A thread the tab hides: switch to the tab it's in, so the list and the page show it.
    const t = threadsRef.current.find(x => x.id === id);
    if (t && !shownIn(tabRef.current, t)) setTab(t.resolved ? 'resolved' : 'open');
    if (reveal) setRevealing(id);
  }, []);

  // A comment card's top line in a composer shows its thread here, as a quote's line shows its source in the
  // conversation. Not onto a presented screen: there the list stays shut, and the page shows the thread.
  const presentRef = useRef(false);
  presentRef.current = present;
  useEffect(() => onShowThread((s, p, id) => {
    if (s === space && p === path && threadsRef.current.some(t => t.id === id)) focusThread(id, true, !presentRef.current);
  }), [space, path, focusThread]);

  // A file chip under a reply opened this file with Comments up (openComments.ts): asked just before it mounted, or
  // while it's shown (the chip's tab was already open: it's this view). Taken either way, so a remount later opens as it
  // would (Bugbot, #2815). Not onto a presented screen, as above: a presented view leaves the ask for the view the chip
  // opens (Bugbot, #2815).
  useEffect(() => {
    if (!presentRef.current && takeCommentsAsk(space, path)) setPanel(true);
    return onCommentsAsk((s, p) => {
      if (s !== space || p !== path || presentRef.current) return;
      takeCommentsAsk(s, p);
      setPanel(true);
    });
  }, [space, path, setPanel]);

  const onArrive = useCallback((found: Arrival[]) => {
    setFresh(prev => new Set([...prev, ...found.map(a => a.thread)]));
    window.setTimeout(() => setFresh(prev => { const n = new Set(prev); found.forEach(a => n.delete(a.thread)); return n; }), FRESH_MS);
    for (const a of found.slice(0, 3)) {
      queue.add({
        title: `${a.author.name}${a.author.box ? ` (agent on ${a.author.box})` : ''} ${a.kind === 'reply' ? 'replied on' : 'commented on'} “${a.label}”`,
        description: a.body.length > 140 ? `${a.body.slice(0, 139)}…` : a.body,
        status: 'info',
        thread: a.thread,
      } as never, { timeout: 6000 });
    }
  }, [focusThread, queue]);

  const c = usePageComments(space, path, onArrive);
  const { clearError } = c;
  threadsRef.current = c.threads;
  // The page open here marks its inbox items read as they arrive.
  const notificationsOn = useFlag(FLAGS.commentNotifications, false);
  useMarkPageRead(notificationsOn, space, path);
  // `?thread=` from an inbox item: open that thread once the page has it, and mark where its new comments start. Once
  // per navigation, so another click on the same item opens it again, even after Comments was hidden (Bugbot, Devin, #2832).
  const focus = useContext(PageFocusContext);
  const focused = useRef<string | null>(null);
  const [newLine, setNewLine] = useState<{ thread: string; n: number } | null>(null);
  const [listTo, setListTo] = useState<string | null>(null);
  useEffect(() => {
    if (!focus || !c.threads.some(t => t.id === focus.thread)) return;
    const asked = `${focus.key}:${focus.thread}`;
    if (focused.current === asked) return;
    focused.current = asked;
    focusThread(focus.thread);
    setListTo(focus.thread);
    setNewLine(focus.fresh > 0 ? { thread: focus.thread, n: focus.fresh } : null);
  }, [focus, c.threads, focusThread]);
  // The comments list scrolls on its own, apart from the page: bring the linked thread into it once it's drawn (Devin, #2832).
  useEffect(() => {
    if (!listTo || active !== listTo) return;
    const el = rootRef.current?.querySelector<HTMLElement>('.pc-thread[data-active]');
    if (!el) return;
    el.scrollIntoView?.({ block: 'nearest' });
    setListTo(null);
  });
  const freshOf = (t: PageThreadView) => (newLine?.thread === t.id ? newLine.n : 0);
  // Sending threads to an agent: the server says the person may, and the
  // file's composer is there to carry them (it isn't for a viewer, or in a side panel).
  const sendOn = useFlag(FLAGS.pageCommentsSend, false);
  const composerHere = useBatchComposer(space);
  const canSend = sendOn && c.canSend && composerHere;
  const unsent = useMemo(() => sendable(c.threads), [c.threads]);
  // One send takes SEND_MAX threads: Add stops there, counting what the message already has (Devin, #2613).
  const inCard = useBatch(space, path);
  const first = useBatchFirst(space);
  // The heading each sent thread is under: the surface's own reading, else the page's HTML (parsed, never run).
  const page = useMemo(() => (canSend && !surface.headingOf ? parsePage(content) : null), [canSend, surface, content]);
  const headingOf = useCallback((a: PageAnchor | null) => (surface.headingOf ? surface.headingOf(a) : headingFor(page, a)), [surface, page]);
  const toComposer = useCallback((ids: readonly string[]) => {
    const threads = c.threads.filter(t => ids.includes(t.id) && !t.resolved);
    if (!threads.length) return;
    addToBatch({ space, path, writerBox: c.writerBox, threads: threads.map(t => batchThread(t, headingOf(t.anchor), surface.placeOf?.(t.anchor) ?? null)) });
  }, [c.threads, c.writerBox, headingOf, surface, space, path]);
  // The file drawn again (an edit, a reload; each read says where the threads are, as `resolution`): the threads
  // waiting in its composer move with it, so a send names their heading, lines and kind as the file is now.
  useEffect(() => {
    const byId = new Map(c.threads.map(t => [t.id, t]));
    restageBatch(space, path, id => {
      const t = byId.get(id);
      if (!t) return null;
      const place = surface.placeOf?.(t.anchor) ?? null;
      return { heading: headingOf(t.anchor), lines: place?.lines ?? null, kind: place?.kind ?? null };
    });
  }, [resolution, content, c.threads, headingOf, surface, space, path]);
  // What the composer's "Add N" adds: the open threads nobody has sent that aren't in the message, while
  // this panel can send, each placed as the file is drawn now (a redraw, `resolution`, places them again, as the
  // restage above does for the message's: Bugbot, #2804). Gone with the panel.
  const offerOwner = useRef({});
  useEffect(() => {
    if (!canSend) { offerBatch(offerOwner.current, null); return; }
    const have = new Set(inCard?.threads.map(t => t.id) ?? []);
    const room = Math.max(0, SEND_MAX - have.size);
    const threads = unsent.filter(t => !have.has(t.id)).slice(0, room).map(t => batchThread(t, headingOf(t.anchor), surface.placeOf?.(t.anchor) ?? null));
    offerBatch(offerOwner.current, { space, path, writerBox: c.writerBox, threads });
  }, [canSend, unsent, inCard, headingOf, surface, space, path, c.writerBox, resolution, content]);
  useEffect(() => { const owner = offerOwner.current; return () => offerBatch(owner, null); }, []);
  const pins = useMemo(() => pinsFor(c.threads, tab, active, fresh), [c.threads, tab, active, fresh]);
  // Scroll to a thread once the page has its pin: the frame is sent the pins first (PageFrame's effect, declared earlier).
  useEffect(() => {
    if (!revealing || !pins.some(p => p.key === revealing)) return;
    frame.current?.reveal(revealing);
    setRevealing(null);
  }, [pins, revealing]);
  const { onPage, gone } = useMemo(() => partition(c.threads, tab, resolution), [c.threads, tab, resolution]);
  const n = counts(c.threads);

  const closeDraft = useCallback(() => {
    draftSeq.current++;
    setDraft(null);
    setText('');
    setPosting(false);
    setCommenting(false);
    frame.current?.endPick();
    // A refused post's reason is its composer's: it goes with it, never left in the panel (Devin).
    clearError('post');
  }, [clearError]);

  const draftRef = useRef(false);
  draftRef.current = !!draft;
  // A new version of the file (a live edit) is a new document in the frame, and the open pick's place is gone with
  // the old one: an empty composer closes, so the page isn't left inert under it; one with words stays, for its
  // anchor finds the part again on the new page (Bugbot).
  const shownContent = useRef(content);
  useEffect(() => {
    if (shownContent.current === content) return;
    shownContent.current = content;
    if (draftRef.current && !textRef.current.trim()) closeDraft();
  }, [content, closeDraft]);
  // Quote (R) in the selection's chip (6/7): the page is asked for the selection's pick, as Comment asks, and
  // the pick that answers within QUOTE_PICK_MS goes to the composer that takes this file's quotes (the side panel's,
  // sendBatch.ts onPageQuote), as words for the agent: nothing posts here, and the page lets go of the passage at once.
  const quoteTo = usePageQuote(space, path);
  const quoteToRef = useRef(quoteTo);
  quoteToRef.current = quoteTo;
  const quotingAt = useRef(0);
  // Comment mode's picks are the person's comments, never a Quote's answer (Bugbot, #2811).
  useEffect(() => { if (commenting) quotingAt.current = 0; }, [commenting]);
  const quoteSelection = useCallback((live = false) => {
    if (!quoteToRef.current) return false;
    quotingAt.current = Date.now();
    setSelection(null);
    if (frame.current?.pickSelection(live) === false) { quotingAt.current = 0; return false; }
    return true;
  }, []);
  const openDraft = useCallback((p: { anchor: PageAnchor; rect: FrameRect }) => {
    if (Date.now() - quotingAt.current < QUOTE_PICK_MS) {
      quotingAt.current = 0;
      frame.current?.endPick();
      // On one line, as the page's own pick has it (frameProtocol.ts, MarkdownSurface.tsx), and the side panel's card
      // shows it whole: a pick a page's script forged can't send words past what the person sees (Cursor security, #2811).
      const words = p.anchor.quote?.exact?.replace(/\s+/g, ' ').trim();
      if (words) quoteToRef.current?.(clampQuote(words).text);
      return;
    }
    // A composer is open: a further pick (a forged one included) doesn't move it under the person's typing.
    if (draftRef.current) return;
    draftSeq.current++;
    setSelection(null);
    setPosting(false);
    clearError('post');
    setDraft(p);
  }, [clearError]);

  const post = async () => {
    if (!draft || !text.trim() || posting) return;
    const seq = draftSeq.current;
    setPosting(true);
    const t = await c.add(draft.anchor, text);
    // Closed (or replaced) while it was posting: the thread, if it was made, shows; this composer is gone.
    if (seq !== draftSeq.current) return;
    setPosting(false);
    if (t) {
      closeDraft();
      if (tab === 'resolved') setTab('open');
      setActive(t.id);
      setPanel(true);
    }
  };

  // How tall the present bar is (it wraps on a phone): the page and the Comments panel start below it, so the panel
  // never covers Exit (Devin).
  const presentBar = useRef<HTMLDivElement>(null);
  // What Escape does now, wherever it's pressed (termag or the page): the composer, else comment mode, else present.
  // A page's Escape (fromPage) never ends present: the page's script can post it as easily as a real key, and leaving
  // present uncovers termag's chrome to whoever sees the shared screen. Exit and termag's own Escape end it (security
  // review). Nor does it move focus or change how the next key is read: after clicking into the page, Exit leaves, or
  // a press outside the page and then Escape.
  const escape = useCallback((fromPage = false) => {
    if (draft) closeDraft();
    else if (commenting) setCommenting(false);
    else if (present && !fromPage) setPresent(false);
  }, [draft, commenting, present, closeDraft]);

  // Presenting fills the browser's viewport, covering termag's chrome (the layer is position: fixed), and never asks
  // for the browser's full screen: the call. Whoever wants the whole screen has the browser's own.
  // Presenting hides the Present control and covers termag's chrome, which stays in the tab order: focus goes to the
  // bar, a Tab out of the layer comes back to it, and it returns where it was when present ends (Bugbot).
  // Set before the browser paints, so the other file's composer and notices go under in the same frame the presentation
  // appears; from a passive effect they'd draw over it for a frame (Bugbot).
  useLayoutEffect(() => {
    if (!present) return;
    setPresentingLayer(layerId);
    return () => { if (presentingLayer === layerId) setPresentingLayer(null); };
  }, [present, layerId]);
  // Where focus was when present began, read before paint: present hides the bar (display: none), and the browser
  // blurs the Present control before a passive effect runs, so there it would already read as the body (Bugbot).
  const focusBefore = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (present) focusBefore.current = document.activeElement as HTMLElement | null;
  }, [present]);
  useEffect(() => {
    if (!present) return;
    const before = focusBefore.current;
    const first = () => presentBar.current?.querySelector<HTMLElement>('button:not([disabled])');
    // The bar itself, not its first control: focus there would open the Copy tooltip, whose Escape is its own, so the
    // first Escape would only close the tooltip.
    presentBar.current?.focus();
    const ours = (t: EventTarget | null) => {
      const el = t as Element | null;
      // This layer's own parts only: another open file's composer or notices aren't the presentation's.
      return !el?.closest || !!rootRef.current?.contains(el) || !!el.closest(`.${ownClass}`);
    };
    // Focus that left the layer goes back into it at the end it left by: a Shift+Tab out before the bar wraps to the
    // bar's last control, a Tab out after it to its first (Devin).
    const last = () => [...(presentBar.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])].at(-1);
    const keep = (e: FocusEvent) => {
      if (ours(e.target)) return;
      const bar = presentBar.current;
      const behind = !!bar && !!(e.target as Node).compareDocumentPosition && !!((e.target as Node).compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING);
      (behind ? last() : first())?.focus();
    };
    document.addEventListener('focusin', keep);
    return () => {
      document.removeEventListener('focusin', keep);
      if (before?.isConnected) before.focus();
    };
  }, [present]);
  useEffect(() => {
    const bar = presentBar.current;
    const el = rootRef.current;
    if (!present || !bar || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => el.style.setProperty('--pc-present-bar-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`));
    ro.observe(bar);
    return () => { ro.disconnect(); el.style.removeProperty('--pc-present-bar-h'); };
  }, [present]);

  const copyLink = async () => {
    try { await navigator.clipboard.writeText(link); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch { /* the link is shown */ }
  };

  // Ctrl+Shift+C ('c') turns comment mode on or off, N goes to the next open thread, Escape stops; never while typing.
  // The page passes on both pressed in it (onKey), and they act only on the layer that has the keys, which the page
  // never takes. A page's script can forge either: a forged one only switches comment mode or moves to a thread, and
  // nothing posts until the person writes and sends.
  // On a selection-first surface Ctrl+Shift+C comments on the selection, as its pill does; with nothing selected, a
  // short notice says how, and nothing opens.
  const shortcut = useCallback((key: 'c' | 'n', fromPage = false) => {
    if (keysLayer !== me) return false;
    if (key === 'c' && selFirst) {
      if (!c.canComment || draft) return true;
      // The surface is asked, not the pill: a resize can hide the pill while the words stay selected. A Quote asked
      // before that the page never answered is over: this pick is the comment's (Bugbot, #2811).
      quotingAt.current = 0;
      if (frame.current?.pickSelection(true)) setSelection(null);
      else queue.add({ title: 'Select text to comment', status: 'info' } as never, { timeout: 2500 });
      return true;
    }
    if (key === 'c') { if (c.canComment && !draft) setCommenting(v => !v); return true; }
    if (key === 'n') { const id = nextOpen(c.threads, resolution, active); if (id) focusThread(id, true, !(fromPage && present)); return true; }
    return false;
  }, [c.canComment, c.threads, draft, resolution, active, focusThread, me, present, selFirst, queue]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.altKey || e.repeat) return;
      const comment = e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c';
      if (e.ctrlKey && !comment) return;
      if (e.key === 'Escape') {
        // This layer's own composer (portaled outside its root, so it claims no keys) closes on its Escape whoever has
        // the keys (Bugbot); otherwise Escape is the layer's with the keys.
        const inMine = !!draft && !!(e.target as Element | null)?.closest?.(`[data-pc-layer="${layerId}"]`);
        if (inMine) { escape(); return; }
        if (keysLayer !== me) return;
        // In a termag field other than the composer (a reply, say), with no comment going, Escape ends present like
        // any other (Bugbot), except an IME's Escape that cancels a conversion: that one is the field's (Devin).
        if (typing(e.target) && !draft && !commenting && (e.isComposing || e.keyCode === 229)) return;
        escape();
        return;
      }
      if (typing(e.target)) return;
      // R quotes what's selected in the page, while its chip would offer Quote (6/7).
      if (keysLayer === me && !comment && isQuoteKey(e) && selection && !draft && !commenting && c.canComment && !keyIsTaken(e.target, document)) {
        if (quoteSelection(true)) { e.preventDefault(); return; }
      }
      const key = comment ? 'c' : e.key.toLowerCase() === 'n' ? 'n' : null;
      if (key && shortcut(key)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [escape, shortcut, me, draft, commenting, layerId, selection, c.canComment, quoteSelection]);

  /**
   * The chip's place: its whole box inside the page's frame, above the selection's end (below when no room); null when
   * it can't fit. With Quote when that fits too, else Comment alone, as before Quote came (R still quotes) (Bugbot, #2811).
   */
  const chipAt = (sel: FrameRect): { place: { left: number; top: number; width: number }; quote: boolean } | null => {
    const box = stageRef.current?.getBoundingClientRect() ?? null;
    const wide = quoteTo ? chipPlace(sel, box, CHIP_W + QUOTE_W) : null;
    if (wide) return { place: wide, quote: true };
    const place = chipPlace(sel, box);
    return place ? { place, quote: false } : null;
  };
  const chip = selection && !draft && !commenting && c.canComment ? chipAt(selection) : null;

  const select = (id: string) => (id === active ? setActive(null) : focusThread(id));
  const shownTab: CommentsTab = tab;
  const listFor = (which: CommentsTab) => {
    if (which !== shownTab) return null;
    if (!c.loaded) return <p className="pc-empty">Loading comments…</p>;
    if (!onPage.length && !gone.length) {
      const how = selFirst ? 'No comments yet. Select some text to comment.' : `No comments yet. Press ${COMMENT_KEYS}, or select some text, to comment.`;
      return <p className="pc-empty">{tab === 'resolved' ? 'Nothing resolved yet.' : c.canComment ? how : 'No comments.'}</p>;
    }
    const props = {
      canComment: c.canComment, onSelect: select, onReply: c.reply, onResolved: c.setResolved, onRemove: c.remove,
    };
    // Add on an open thread nobody has sent; its card's number once it's in the message.
    const full = (inCard?.threads.length ?? 0) >= SEND_MAX;
    const addOf = (t: PageThreadView) => {
      if (!canSend) return null;
      const at = inCard?.threads.findIndex(x => x.id === t.id) ?? -1;
      if (at >= 0) return { n: first + at, onAdd: () => {}, full };
      // Open, and no agent working on it: one sent before and answered may go again, as a thread's Send to agent did.
      if (t.resolved || t.sent?.state === 'working') return null;
      return { n: null, onAdd: () => toComposer([t.id]), full };
    };
    return (
      <>
        {onPage.map(t => <Thread key={t.id} t={t} active={t.id === active} gone={false} add={addOf(t)} edited={selFirst && resolution.get(t.id)?.how === 'fuzzy'} fresh={freshOf(t)} {...props} />)}
        {gone.length > 0 && <h4 className="pc-gone-head">{selFirst ? 'No longer in the file' : 'No longer on the page'}</h4>}
        {gone.map(t => <Thread key={t.id} t={t} active={t.id === active} gone add={addOf(t)} fresh={freshOf(t)} {...props} />)}
      </>
    );
  };

  return (
    <div className={`pc-root ${LP_THEME} ${REPLAY_BLOCK_CLASS}`} ref={rootRef} data-narrow={narrow || undefined} data-present={present || undefined}>
      {present && (
        <div className="pc-present-bar" role="toolbar" aria-label="Presenting" ref={presentBar} tabIndex={-1}>
          <span className="pc-live">Live</span>
          <span className="pc-present-link" title={link}>Comment at <code>{link.replace(/^https?:\/\//, '')}</code></span>
          <TooltipTrigger delay={300}>
            <IconButton icon={copied ? 'check' : 'link'} variant="minimal" size="small" aria-label="Copy the page's link" onPress={() => void copyLink()} />
            <Tooltip>{copied ? 'Link copied' : 'Copy link: opens for people in this space'}</Tooltip>
          </TooltipTrigger>
          <span className="pc-sep" aria-hidden="true" />
          <span>{n.open} open</span>
          <kbd className="pc-kbd">N</kbd><span className="pc-hint">next</span>
          {/* A button as well as the keys: a press on it works from the bar whatever has focus (Bugbot). */}
          {c.canComment && !selFirst && (
            <ToggleButton size="small" isSelected={commenting} isDisabled={!!draft} onChange={setCommenting} className="pc-present-comment">
              <Icon name="add" size="medium" />Comment<kbd className="pc-kbd">{COMMENT_KEYS}</kbd>
            </ToggleButton>
          )}
          <ToggleButton size="small" isSelected={panel} onChange={setPanel}><Icon name="chat-bubble-outline" size="medium" />Comments</ToggleButton>
          <Button size="small" onPress={() => setPresent(false)}>Exit<kbd className="pc-kbd">Esc</kbd></Button>
        </div>
      )}
      <div className="pc-bar">
        {!selFirst && (
          <TooltipTrigger delay={400}>
            <ToggleButton size="small" isSelected={commenting} isDisabled={!c.canComment || !!draft} onChange={setCommenting} className="pc-mode">
              <Icon name="add" size="medium" />Comment<kbd className="pc-kbd">{COMMENT_KEYS}</kbd>
            </ToggleButton>
            <Tooltip>{c.canComment ? 'Comment on any part of the page' : 'This space is read-only'}</Tooltip>
          </TooltipTrigger>
        )}
        <ToggleButton size="small" isSelected={panel} onChange={setPanel} className="pc-panel-toggle">
          <Icon name="chat-bubble-outline" size="medium" />Comments<span className="pc-count">{n.open}</span>
        </ToggleButton>
        <ToggleButton size="small" isSelected={present} onChange={on => { setPresent(on); if (on) setPanel(false); }} className="pc-present-toggle">
          <Icon name="arrows-diagonal-expand-tr-bl" size="medium" />Present
        </ToggleButton>
        {commenting && <span className="pc-hint">Click any part of the page, or select text. Esc to stop.</span>}
        {/* No comment mode on a Markdown file: this is the way in. */}
        {selFirst && c.canComment && <span className="pc-hint pc-select-hint">Select text to comment<kbd className="pc-kbd">{COMMENT_KEYS}</kbd></span>}
      </div>
      <div className="pc-body-row">
        {/* An inert page takes no presses: one lands here, and lets go of termag's input so the next reaches the page. */}
        <div className="pc-stage" ref={stageRef} onPointerDown={() => {
          const el = document.activeElement as HTMLElement | null;
          if (termagTyping && !draft && el && el.tagName !== 'IFRAME') el.blur();
        }}>
          {surface.render({
            commenting,
            pins,
            onResolved: setResolution,
            onPick: openDraft,
            // A page's keys act only on the layer that already has them: the page never takes them (termag's own
            // pointerdown and focus do), so it can't steer termag's keys, and a pick, to its file (security review).
            onKey: k => { shortcut(k, true); },
            onSelection: setSelection,
            onPickMoved: rect => { setDraft(d => (d ? { ...d, rect } : d)); setDraftMoves(n => n + 1); },
            onPin: id => { focusThread(id, false, !present); if (tab === 'open' && c.threads.find(t => t.id === id)?.resolved) setTab('all'); },
            // This layer's own composer, comment mode or present; a page's Escape never takes the keys (security review).
            onEscape: () => escape(true),
            inert: !!draft || termagTyping,
          }, frame)}
        </div>
        {/* Hidden, never unmounted once it has been open or toggled: a reply typed before Present (or before the panel was
            shut) is still there. A narrow pane the person hasn't touched never has it in the DOM (Bugbot, #2346). */}
        {(panel || panelPref !== null) && (
          <aside className="pc-panel" aria-label="Comments" hidden={!panel}>
            <div className="pc-panel-head">
              <span className="pc-panel-title">Comments</span>
              <span className="pc-panel-head-end">
                <IconButton icon="cancel" variant="minimal" size="small" aria-label="Hide comments" onPress={() => setPanel(false)} />
              </span>
            </div>
            {c.error && c.errorFrom !== 'post' && <div className="pc-error" role="alert">{c.error} <Button size="small" variant="minimal" onPress={() => clearError()}>Dismiss</Button></div>}
            <Tabs selectedKey={shownTab} onSelectionChange={k => setTab(k as CommentsTab)} className="pc-tabs">
              <TabList aria-label="Which comments" className="pc-tablist">
                <Tab id="open">Open<span className="pc-count">{n.open}</span></Tab>
                <Tab id="resolved">Resolved<span className="pc-count">{n.resolved}</span></Tab>
                <Tab id="all">All</Tab>
              </TabList>
              {(['open', 'resolved', 'all'] as const).map(k => <TabPanel key={k} id={k} className="pc-list">{listFor(k)}</TabPanel>)}
            </Tabs>
          </aside>
        )}
      </div>
      {/* The composer's place: the picked part of the page, in termag's viewport (the page said where it is). */}
      <div ref={anchorBox} className="pc-anchor-box" aria-hidden="true"
        style={draft ? composerAt(draft) : { display: 'none' }} />
      {draft && (
        // React Aria places a popover again when its props change, not when its trigger moves: a hundredth of a
        // pixel's change in offset, each time the page moves under the composer, has it follow (Bugbot).
        <Popover triggerRef={anchorBox} isOpen isNonModal placement="bottom start" offset={8 + (draftMoves % 2) * 0.01} className={`${LP_THEME} ${REPLAY_BLOCK_CLASS} pc-composer-pop ${ownClass}${under}`}
          onOpenChange={open => { if (!open && !text.trim()) closeDraft(); }}>
          <Dialog aria-label="New comment" className="pc-composer" data-pc-layer={layerId}>
            <div className="pc-composer-on">On “{anchorLabel({ anchor: draft.anchor }, 56)}”</div>
            <TextField aria-label="Comment" value={text} onChange={setText} autoFocus className="pc-field">
              <Label className="pc-sr">Comment</Label>
              <TextArea rows={3} placeholder="Add a comment…"
                // Escape here closes the composer, words and all: the popover stops it before termag's own handler,
                // and its close keeps a composer with words (that's for a click outside) (Bugbot).
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void post(); }
                  else if (e.key === 'Escape' && !e.repeat) { e.preventDefault(); escape(); }
                }} />
            </TextField>
            {c.error && c.errorFrom === 'post' && <div className="pc-error pc-composer-error" role="alert">{c.error}</div>}
            <div className="pc-composer-foot">
              <span className="pc-hint">⌘↵ to post</span>
              <ButtonGroup>
                <Button size="small" variant="minimal" onPress={closeDraft}>Cancel</Button>
                <Button size="small" variant="primary" isDisabled={!text.trim() || posting} onPress={() => void post()}>Comment</Button>
              </ButtonGroup>
            </div>
          </Dialog>
        </Popover>
      )}
      {/* The selection's Comment chip: pressed here, in termag's DOM, it asks the page for that selection's anchor.
          The pill pops in when the selection appears and glides when it changes (pageComments.css). */}
      {chip && (
        <div ref={chipRef} className={`pc-chip ${REPLAY_BLOCK_CLASS}`} style={chip.place}>
          <div className="pc-chip-pill" role="toolbar" aria-label="Selection">
            <Button size="small" variant="minimal" className="pc-chip-btn" onPress={() => { quotingAt.current = 0; setSelection(null); frame.current?.pickSelection(); }}>
              <Icon name="chat-bubble-outline" size="small" />Comment<kbd className="pc-kbd">{COMMENT_KEYS}</kbd>
            </Button>
            {quoteTo && chip.quote && (
              <Button size="small" variant="minimal" className="pc-chip-btn" aria-label="Quote the selection for the agent (R)" onPress={() => { quoteSelection(); }}>
                <Icon name="quote" size="small" />Quote<kbd className="pc-kbd">R</kbd>
              </Button>
            )}
          </div>
        </div>
      )}
      {/* Its own queue, so no other region shows these notices and none of theirs show here. Show closes this queue's.
          SnackbarRegion's className replaces its own styles, so the class is built with LaunchPad's toastRegionStyles
          (as the sidebar's is, useCardActions.tsx); without them the notices sat unseen at the top left, under termag. */}
      <SnackbarRegion queue={queue} className={toastRegionStyles({ placement: 'bottom', className: `${LP_THEME} ${REPLAY_BLOCK_CLASS} pc-toasts ${ownClass}${under}` })} aria-label="New comments">
        {({ toast }) => (
          <Toast toast={toast} variant="snackbar" className="pc-toast">
            {/* A notice with no thread (Select text to comment) has nothing to show. */}
            {(toast.content as { thread?: string }).thread && (
              <Button size="small" variant="minimal" onPress={() => {
                queue.close(toast.key);
                const t = (toast.content as { thread?: string }).thread;
                if (t) focusThread(t);
              }}>Show</Button>
            )}
          </Toast>
        )}
      </SnackbarRegion>
    </div>
  );
}
