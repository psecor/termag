// An HTML page from a space, with its own scripts, in the two sandboxed frames
// frameProtocol.ts describes, and the bridge that carries comments' pins and
// picks. This component holds no
// comments: it sends the pins it is given, says when termag is in comment
// mode, and reports what the bridge says, after readBridgeMessage has read it
// as the page's own words. It never acts on a message by itself.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import { bridgeTheme } from './frameProtocol';
import {
  ASKED_PICK_MS, clampRect, FRAME_ALLOW, messageGate, outerDocument, pageDocument, PAGE_FRAME_SANDBOX, pickedAnchor, readBridgeMessage, toBridge,
  type BridgeMessage, type FrameRect, type PageAnchor, type ToBridge,
} from './frameProtocol';
import type { CommentSurfaceHandle, CommentSurfaceProps } from './surface';

/** The page frame's handle: a comment surface's (surface.ts). */
export type PageFrameHandle = CommentSurfaceHandle;

/** A comment surface (surface.ts) for an HTML page, whose own scripts post what it says: each is read as the page's. */
export interface PageFrameProps extends CommentSurfaceProps {
  html: string;
  title: string;
  className?: string;
  /**
   * termag's shortcuts pressed in the page, not in a field there: 'c' is Ctrl+Shift+C (comment mode on or off), 'n'
   * is N (the next open thread). Forgeable, and a forged one only does that: nothing posts until the person sends.
   */
  onKey?: (key: 'c' | 'n') => void;
  /**
   * While termag's composer or any of termag's own inputs has focus, the page is inert: it can't take focus back
   * (Firefox let a page refocus its own input and catch keys typed into the composer) or be clicked.
   */
  inert?: boolean;
}

function readTheme() {
  const css = typeof window !== 'undefined' ? window.getComputedStyle(document.documentElement) : null;
  return bridgeTheme(name => css?.getPropertyValue(name) ?? '');
}

export const PageFrame = forwardRef<PageFrameHandle, PageFrameProps>(function PageFrame(props, ref) {
  const { html, title, className, commenting, pins } = props;
  const outer = useRef<HTMLIFrameElement>(null);
  const cb = useRef(props);
  cb.current = props;
  const keys = useMemo(() => new Set(pins.map(p => p.key)), [pins]);
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const commentingRef = useRef(commenting);
  commentingRef.current = commenting;
  const askedAt = useRef(0);
  const ready = useRef(false);
  const gate = useRef(messageGate());
  // The page's window, looked up once per load, so each message is checked by identity before anything else.
  const innerWin = useRef<Window | null>(null);
  const latest = useRef<{ resolved?: Extract<BridgeMessage, { type: 'resolved' }>; selection?: Extract<BridgeMessage, { type: 'selection' }> }>({});
  /** Whether a pick is open, and where the page last said its place is now. */
  const pickOpen = useRef(false);
  /** Whether the page's current selection began with the person's own press or key (user activation). */
  const selectionTheirs = useRef(false);
  const moved = useRef<FrameRect | null>(null);
  const flushFrame = useRef(0);

  // A new page (or theme) is a new document; the theme is read once per page.
  const srcDoc = useMemo(() => {
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    return outerDocument(pageDocument(html, readTheme(), reduce ? 0 : 140), title);
  }, [html, title]);

  const inner = useCallback((): Window | null => {
    try { return outer.current?.contentWindow?.frames[0] ?? null; } catch { return null; }
  }, []);
  const send = useCallback((m: ToBridge) => {
    try { inner()?.postMessage(toBridge(m), '*'); } catch { /* frame gone */ }
  }, [inner]);

  /** A frame rect in termag's viewport: the inner frame fills the outer one. */
  const toViewport = useCallback((r: FrameRect): FrameRect => {
    const box = outer.current?.getBoundingClientRect();
    return box ? { x: r.x + box.left, y: r.y + box.top, w: r.w, h: r.h } : r;
  }, []);

  /** The page is up: say the mode and the pins. Once per document, from `ready` or the frame's load, whichever is first. */
  const start = useCallback(() => {
    // No page window yet (its frame not loaded): nothing to say it to, and the next load or ready says it.
    if (ready.current || !inner()) return;
    ready.current = true;
    send({ type: 'mode', commenting: commentingRef.current });
    send({ type: 'pins', pins: cb.current.pins });
  }, [send, inner]);

  /** A selection rect is shown only inside the frame's own box, so a page can't put termag's chip over termag. */
  const clampToFrame = useCallback((r: FrameRect): FrameRect | null => {
    const box = outer.current?.getBoundingClientRect();
    return box ? clampRect(toViewport(r), box) : null;
  }, [toViewport]);

  // A layout effect, not an effect: the listener is there before the browser can run the new frame's scripts, so
  // the bridge's `ready` can't arrive before it. The frame's load (after its inner frame's) is the fallback.
  useLayoutEffect(() => {
    ready.current = false;
    askedAt.current = 0;
    innerWin.current = null;
    // Nothing the last document said may land on this one.
    latest.current = {};
    pickOpen.current = false;
    moved.current = null;
    selectionTheirs.current = false;
    const flush = () => {
      flushFrame.current = 0;
      const { resolved, selection } = latest.current;
      latest.current = {};
      const p = cb.current;
      const to = moved.current;
      moved.current = null;
      if (to && pickOpen.current) {
        // Only a place, and kept inside the frame: one that has gone out of it leaves the composer where it was.
        const rect = clampToFrame(to);
        if (rect) p.onPickMoved?.(rect);
      }
      if (resolved) p.onResolved?.(new Map(resolved.results.map(r => [r.key, { found: r.found, how: r.how }])));
      if (selection) {
        // A selection is shown only while the person is in the page (the frame has focus) and termag isn't in
        // comment mode: a page can post one whenever it likes, to bait a press on termag's chip. Focus alone isn't
        // the person (the page's script can focus its own frame), so it also needs their own recent press or key:
        // user activation, which a click or key in the frame passes up to termag and no script can make (security
        // review). Where the browser can't say, focus is all there is.
        const inPage = document.activeElement === outer.current;
        const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        // A selection that began with their activation stays theirs as it grows (a long drag outlasts the browser's
        // five seconds); one cleared (null) needs a fresh one (Devin).
        // Latched only while the frame has focus, and let go once it doesn't (the person left the page), so a page
        // can't hold a chip from one real selection after they've gone (Bugbot, Devin).
        // What this can't tell apart (security review, #2346): activation is the window's, so a page that focuses its
        // own frame within a few seconds of a click or key on termag itself can show the chip over a selection of its
        // choosing, and keep it there while the frame keeps focus (seen on the e2e stack). A
        // press inside the frame never reaches termag's document, so there's no press of the frame's to latch on
        // instead. That is no wider than comment mode already allows a page: the chip's pick keeps only the quote, id
        // and path (pickedAnchor), the composer shows the quote, and nothing posts until the person writes and sends.
        if (!selection.rect || !inPage) selectionTheirs.current = false;
        else if (!ua || ua.isActive) selectionTheirs.current = true;
        const theirs = selectionTheirs.current;
        p.onSelection?.(selection.rect && inPage && theirs && !commentingRef.current && !cb.current.inert ? clampToFrame(selection.rect) : null);
      }
    };
    const onMessage = (e: MessageEvent) => {
      // Cheapest first: the sender's identity, then the budget, before reading anything the page sent.
      const win = innerWin.current ?? (innerWin.current = inner());
      if (!win || e.source !== win) return;
      if (!gate.current.admit()) return;
      // Only the page's own frame, which has an opaque origin; a frame the page made itself is another window.
      if (e.origin !== 'null') return;
      const d = e.data as Record<string, unknown> | null;
      if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
      if (!gate.current.act(d.type)) return;
      const m = readBridgeMessage(d, keysRef.current);
      if (!m) return;
      const p = cb.current;
      switch (m.type) {
        case 'ready':
          start();
          break;
        case 'resolved':
        case 'selection':
          latest.current = { ...latest.current, [m.type]: m };
          if (!flushFrame.current) flushFrame.current = window.requestAnimationFrame(flush);
          break;
        case 'pick': {
          // A pick counts only while termag is in comment mode, or just after termag asked for the selection's;
          // never while the page is inert (a termag field has focus, or a composer is open). Its place is kept
          // inside the page's frame, and one outside it is dropped, as a selection's is.
          const asked = Date.now() - askedAt.current < ASKED_PICK_MS;
          if ((!commentingRef.current && !asked) || cb.current.inert) return;
          // What's kept of it (pickedAnchor): its id and path, the quote the composer shows, and what termag works out
          // from those itself. A chip's pick is a passage, and must have its words; a comment-mode pick's fingerprint
          // text and pin offset come from its quote and the click, never from the page (security review).
          const anchor: PageAnchor | null = pickedAnchor(m.anchor, commentingRef.current ? 'comment' : 'chip', m.rect, m.point);
          if (!anchor) { askedAt.current = 0; send({ type: 'mode', commenting: commentingRef.current }); return; }
          // Where the composer opens: the click's point when the pick has one (taken before any clamping, so a big
          // section or a stroke whose line runs outside the frame opens it where the click was), else the line the
          // page gave; kept inside the frame.
          const place = m.point ? { x: m.point.x - 1, y: m.point.y - 1, w: 2, h: 2 } : m.rect;
          const rect = clampToFrame(place);
          // Dropped (outside the frame): the page lets go of the part it marked, so comment mode goes on working,
          // and termag's ask for the selection's pick is spent, so the page can't send another in its place (Bugbot).
          askedAt.current = 0;
          if (!rect) { send({ type: 'mode', commenting: commentingRef.current }); return; }
          pickOpen.current = true;
          moved.current = null;
          p.onPick?.({ anchor, rect });
          break;
        }
        case 'moved':
          // While a pick is open (its composer may be, so the frame is inert: a place is all this carries).
          if (!pickOpen.current) return;
          moved.current = m.rect;
          if (!flushFrame.current) flushFrame.current = window.requestAnimationFrame(flush);
          break;
        // None of these while termag has the keys (a field of its own focused, a composer open): the inert attribute
        // stops the page's focus and clicks, not its scripts, which could otherwise wipe a draft or move the panel
        // off a reply being typed. A real Escape reaches termag's own key handler then; threads stay in its panel.
        case 'pin':
          if (!cb.current.inert) p.onPin?.(m.key);
          break;
        case 'escape':
          if (!cb.current.inert) p.onEscape?.();
          break;
        case 'key':
          // Never while someone types: in a field of the page (the bridge says so) or of termag's (the page is inert).
          if (!m.editing && !cb.current.inert) p.onKey?.(m.key);
          break;
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (flushFrame.current) window.cancelAnimationFrame(flushFrame.current);
      flushFrame.current = 0;
    };
  }, [srcDoc, inner, send, toViewport, start, clampToFrame]);

  useEffect(() => { if (ready.current) send({ type: 'mode', commenting }); }, [commenting, send]);
  useEffect(() => { if (ready.current) send({ type: 'pins', pins }); }, [pins, send]);

  useImperativeHandle(ref, () => ({
    reveal: key => send({ type: 'reveal', key }),
    pickSelection: () => { askedAt.current = Date.now(); send({ type: 'pickSelection' }); },
    endPick: () => { pickOpen.current = false; moved.current = null; send({ type: 'mode', commenting: commentingRef.current }); },
  }), [send]);

  return (
    <iframe
      ref={outer}
      key={srcDoc}
      className={className}
      title={title}
      sandbox={PAGE_FRAME_SANDBOX}
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      allow={FRAME_ALLOW}
      inert={props.inert || undefined}
      onLoad={() => { innerWin.current = inner(); start(); }}
      data-page-frame=""
    />
  );
});
