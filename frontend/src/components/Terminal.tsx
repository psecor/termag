import React, { useEffect, useRef, useState } from 'react';
import type { IBufferCell, ILink, Terminal as XTerm } from '@xterm/xterm';
import { openTerminal } from './terminalEngine';
import { useConnection } from '../contexts/ConnectionContext';
import { shouldKickTerminalOnGlobalRecovery, TerminalPaneState } from '../utils/connection';
import { connectionTracker } from '../utils/connectionTracker';
import { edgeDialGate } from '../utils/edgeSession';
import { noteFirstTerminalData } from '../services/claimTiming';
import { recordProductEventOnce, recordSocketClosed, recordSocketOpened } from '../observability';
import { isAgentPaneSession } from '../utils/sessionName';
import { boxStatusBus } from '../utils/boxStatusBus';
import { COARSE_POINTER_QUERY, customKeySequence, touchTypingAttributes } from '../utils/terminalKeys';
import { cellAt, wheelReports } from '../utils/touchScroll';
import { endMouseTracking, hasLayoutSize } from '../utils/xtermLifecycle';
import { findImagePathLinks, imagePreviewUrl, RowText } from '../utils/imagePathLinks';
import { ImagePreviewAnchor, TerminalImagePreview } from './TerminalImagePreview';
import { documentPalette, terminalTheme, TERMINAL_ISLAND_CLASS } from './terminalTheme';
import { terminalFontFamily } from './terminalFont';
import { useTheme } from '../theme/ThemeProvider';
import { FLAGS, useFlag } from '../flags';
import { StartBoxNotice } from './StartBoxNotice';
import {
  ATTACH_STABLE_MS,
  BoxParkedNotice,
  FAILED_AFTER_ATTEMPTS,
  initialPaneLoop,
  PaneEffects,
  PaneEvent,
  PaneLoop,
  parseBoxParkedNotice,
  STARTING_POLL_MS,
  parkedForGood,
  step,
} from '../utils/terminalReconnect';

interface TerminalProps {
  sessionName: string;
  // Authoritative project routing: when provided, the backend resolves the
  // project (owner, instanceId/box) by id instead of parsing the session
  // string, so same-named projects on different boxes route correctly.
  projectId?: string;
  workstream?: string;
  /** The box the project lives on, so the pane can react to the box list's status changes. */
  instanceId?: string | null;
  /** Whose box it is, for a parked pane's "Only <owner> can start this box." (StartBoxNotice). */
  boxOwner?: string | null;
  /** The viewer is a collaborator on the project, so its box is someone else's. */
  collaborator?: boolean;
  active: boolean;
  autoFocus?: boolean;
  onActivity?: () => void;
  /**
   * The pane's xterm took keyboard focus (a real click/keyboard visit, and
   * also a programmatic one). The review dock turns this into
   * POST /review/seen while its review is done.
   */
  onFocus?: () => void;
  /**
   * A handle for input from outside the pane, once the pane is built (and
   * null when it is torn down): the simple UI's phone key bar
   * (pages/chat/TerminalKeyBar.tsx) sends its keys down the same WebSocket
   * as typing and focuses the pane from a tap.
   */
  onReady?: (handle: TerminalHandle | null) => void;
  /**
   * Rewrites what xterm encoded from the keyboard before it is sent (the key
   * bar's sticky Ctrl). Read from a ref: changing it never rebuilds the pane.
   * Not applied to `TerminalHandle.send`.
   */
  transformInput?: (data: string) => string;
}

export interface TerminalHandle {
  /** Send bytes as if typed (they count as activity, like typing). */
  send: (data: string) => void;
  /** Focus xterm's textarea; inside a tap, this is what raises a phone's keyboard. */
  focus: () => void;
  /** xterm's textarea has focus. */
  isFocused: () => boolean;
  /** The pane is in application cursor mode (arrows are SS3). */
  appCursor: () => boolean;
  /**
   * What a scroll gesture should drive (pages/chat/useTouchScroll.ts):
   * `select` while the select toggle is on (the gesture is left to xterm),
   * `wheel` while the app asked for mouse reports (tmux with mouse on, so
   * its copy-mode scrolls), else `buffer`, xterm's own scrollback.
   */
  scrollTarget: () => 'select' | 'wheel' | 'buffer';
  /** One row's height in CSS px (0 before layout). */
  lineHeight: () => number;
  /** Scrolls xterm's own buffer; positive is toward newer lines. */
  scrollLines: (lines: number) => void;
  /** Sends `count` wheel reports at the cell under the point: negative is up (older), positive down. */
  wheel: (count: number, clientX: number, clientY: number) => void;
}

// Regex to match mouse tracking enable/disable escape sequences
const MOUSE_TRACKING_RE = /\x1b\[\?(9|1000|1002|1003|1004|1005|1006|1015|1016)[hl]/g;

// Sequences to disable all mouse tracking modes in xterm.js
const DISABLE_MOUSE = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';

// Handle an incoming OSC 52 payload ("<selection>;<base64>") by writing the
// decoded text to the system clipboard. This is how a copy inside tmux
// (copy-mode `y`/`M-w` or a mouse drag-selection, with `set-clipboard on`)
// reaches the browser clipboard: tmux emits OSC 52 into the PTY stream, which
// flows over the WebSocket into xterm.js. xterm.js has no built-in OSC 52
// clipboard write, so we register this handler ourselves. Returns true to mark
// the sequence as handled.
function handleOsc52(payload: string): boolean {
  const sep = payload.indexOf(';');
  if (sep === -1) return true;
  const b64 = payload.slice(sep + 1);
  // "?" is a clipboard *read* request; we don't expose clipboard contents back
  // to the terminal, so just swallow it.
  if (b64 === '?' || b64 === '') return true;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const text = new TextDecoder().decode(bytes);
    // navigator.clipboard requires a secure context (we're on https) and, in
    // Chrome, the document to be focused — which it is here, since the copy is
    // driven by the user's own mouse-up/keypress in this tab. It is NOT within
    // a transient user-activation window (the bytes arrive async over the
    // WebSocket), so Firefox may reject the write; that's an accepted
    // limitation. Fall back to a hidden-textarea execCommand copy if the async
    // API is unavailable or throws synchronously.
    const write = () => {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
      } else {
        legacyCopy(text);
      }
    };
    write();
  } catch { /* malformed base64 — ignore */ }
  return true;
}

// Last-resort clipboard write for contexts where the async Clipboard API is
// blocked. Works only while the document is focused, which holds right after a
// terminal interaction.
function legacyCopy(text: string): void {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  } catch { /* clipboard blocked — nothing more we can do */ }
}

// Same cap the backend applies to the base64 payload (20 MiB of PNG). Checked
// after the PNG re-encode, since a JPEG or WebP can grow well past its source
// size on the way through the canvas.
const MAX_PASTE_IMAGE_B64_CHARS = 28 * 1024 * 1024;

// The box only ever reads PNG out of the clipboard mailbox, so anything else
// (JPEG from a screenshot tool, WebP from a browser copy) is re-encoded here.
async function blobToPngBase64(blob: Blob): Promise<string> {
  if (blob.type === 'image/png') {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d canvas context');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
}

// How long the pointer rests on an image path before its preview opens, so
// sweeping across a pane does not read every screenshot it passes.
const IMAGE_PREVIEW_DELAY_MS = 180;

/** One buffer row as text plus the cell each UTF-16 unit sits in (wide glyphs take two). */
function bufferRowText(term: XTerm, row: number, cell: { current?: IBufferCell }): RowText | undefined {
  const line = term.buffer.active.getLine(row);
  if (!line) return undefined;
  let text = '';
  const cells: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x, cell.current);
    if (!c) break;
    cell.current = c;
    if (c.getWidth() === 0) continue;
    const chars = c.getChars() || ' ';
    for (let i = 0; i < chars.length; i++) cells.push(x);
    text += chars;
  }
  return { text, cells };
}

function imageFromClipboardData(dt: DataTransfer | null): File | null {
  if (!dt) return null;
  for (const file of Array.from(dt.files)) {
    if (file.type.startsWith('image/')) return file;
  }
  for (const item of Array.from(dt.items)) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
}

export function Terminal({ sessionName, projectId, workstream, instanceId, boxOwner, collaborator, active, autoFocus, onActivity, onFocus, onReady, transformInput }: TerminalProps) {
  // A parked pane offers its own Start box, instead of sending the person to the Boxes list.
  const startHere = useFlag(FLAGS.boxWakeOnAction, false);
  const instanceIdRef = useRef(instanceId);
  instanceIdRef.current = instanceId;
  // Latest onFocus without re-running the effect that registers the listener
  // (a changed callback must not rebuild the terminal).
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const transformInputRef = useRef(transformInput);
  transformInputRef.current = transformInput;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const selectModeRef = useRef(false);
  const [focused, setFocused] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewAnchor | null>(null);

  // Reconnect lifecycle
  const [connectionState, setConnectionState] = useState<TerminalPaneState>('connecting');
  const [retryAttempt, setRetryAttempt] = useState(0);
  // Set while the pane's box is stopping, stopped or starting; drives the
  // parked notice, which updates in place instead of writing into the pane.
  const [parked, setParked] = useState<BoxParkedNotice | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  // Stable reference the modal "Try again" button can invoke. Set inside the
  // useEffect that owns the connection lifecycle.
  const retryRef = useRef<(() => void) | null>(null);

  // The terminal font from Settings → Appearance, read when the pane is built.
  // Settings is a page of its own, so panes are rebuilt after a change anyway;
  // a ref keeps a new theme object from rebuilding (and reconnecting) the pane.
  const terminalFont = useTheme().theme.terminalFont;
  const terminalFontRef = useRef(terminalFont);
  terminalFontRef.current = terminalFont;

  // App-level reachability. When the backend comes back, kick a pane sitting
  // on a backoff timer instead of waiting out a 30s slot. Skip panes that are
  // already attaching: reconnectNow puts them in `connecting` first, and a
  // second retry here would tear that socket down. Half-open sockets that
  // still look connected are kicked from reconnectNow itself.
  const { state: globalConnection } = useConnection();
  const prevGlobalRef = useRef(globalConnection);
  useEffect(() => {
    const was = prevGlobalRef.current;
    prevGlobalRef.current = globalConnection;
    if (shouldKickTerminalOnGlobalRecovery(was, globalConnection, connectionState)) {
      retryRef.current?.();
    }
  }, [globalConnection, connectionState]);

  useEffect(() => connectionTracker.registerTerminalReconnect(() => retryRef.current?.()), []);

  useEffect(() => {
    if (autoFocus && termRef.current) {
      termRef.current.focus();
    }
  }, [autoFocus, sessionName]);

  // Toggle select mode: strip mouse tracking so xterm.js allows native selection
  useEffect(() => {
    selectModeRef.current = selectMode;
    const term = termRef.current;
    if (!term) return;

    if (selectMode) {
      // Disable mouse tracking in xterm.js so clicks trigger text selection
      term.write(DISABLE_MOUSE);
    }

    // Also toggle tmux mouse as before
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'mouse', enabled: !selectMode }));
    }
  }, [selectMode]);

  useEffect(() => {
    if (!active || !containerRef.current) return;

    const container = containerRef.current;

    // Colours and font are read where the terminal is mounted (terminalTheme.ts):
    // dark in either palette, see-through only in dark.
    const css = getComputedStyle(container);
    const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    // Maple Mono, then --font-mono's stack, or the stack alone when Appearance
    // chooses JetBrains Mono (terminalFont.ts).
    const fontFamily = terminalFontFamily(
      token('--font-mono', 'JetBrains Mono Variable, JetBrains Mono, monospace'),
      terminalFontRef.current,
    );
    const { term, fit: fitTerminal, encodeKey } = openTerminal(container, {
      allowTransparency: true,
      theme: terminalTheme(css, documentPalette()),
      fontSize: 13,
      fontFamily,
      cursorBlink: true,
      scrollback: 10000,
    }, {
      onCellSizeChange: () => { if (!disposed) refit(); },
    });

    // Image paths an agent printed (screenshots) preview on hover and open on
    // click; the box reads the file (utils/imagePathLinks.ts, GET /api/projects/:id/image).
    let previewTimer: ReturnType<typeof setTimeout> | null = null;
    const clearPreview = () => {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      setImagePreview(null);
    };
    const imageLinks = projectId ? term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const cell: { current?: IBufferCell } = {};
        const found = findImagePathLinks(r => bufferRowText(term, r, cell), bufferLineNumber - 1, term.cols);
        callback(found.length === 0 ? undefined : found.map((l): ILink => {
          const url = imagePreviewUrl(projectId, workstream, l.path);
          return {
            text: l.path,
            range: { start: { x: l.start.col + 1, y: l.start.row + 1 }, end: { x: l.end.col + 1, y: l.end.row + 1 } },
            decorations: { underline: true, pointerCursor: true },
            activate: () => { clearPreview(); window.open(url, '_blank', 'noopener'); },
            hover: (ev) => {
              if (previewTimer) clearTimeout(previewTimer);
              const { clientX: x, clientY: y } = ev;
              previewTimer = setTimeout(() => {
                previewTimer = null;
                setImagePreview({ url, path: l.path, x, y });
              }, IMAGE_PREVIEW_DELAY_MS);
            },
            leave: clearPreview,
          };
        }));
      },
    }) : null;
    // A palette switch (Settings, or its preview) changes only how opaque the
    // background is; xterm read its colours once, so give it them again.
    const paletteObserver = new MutationObserver(() => {
      term.options.theme = terminalTheme(getComputedStyle(container), documentPalette());
    });
    paletteObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-palette'] });
    // Route OSC 52 (clipboard) sequences emitted by tmux to the browser clipboard.
    term.parser.registerOscHandler(52, handleOsc52);
    // Whether the app asked for SGR mouse reports (mode 1006), for the wheel
    // reports a touch drag sends (utils/touchScroll.ts). xterm's public API
    // says which mouse events are on but not their encoding, so watch the
    // mode switch go by and let xterm handle it as usual (return false).
    let sgrMouse = false;
    const noteSgr = (on: boolean) => (params: (number | number[])[]) => {
      if (params.includes(1006)) sgrMouse = on;
      return false;
    };
    const sgrHandlers = [
      term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, noteSgr(true)),
      term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, noteSgr(false)),
    ];
    termRef.current = term;

    const onFocus = () => { setFocused(true); onFocusRef.current?.(); };
    const onBlur = () => setFocused(false);

    let disposed = false;
    let textarea: HTMLElement | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attachedTimer: ReturnType<typeof setTimeout> | null = null;
    let loop: PaneLoop = initialPaneLoop;
    let connect: () => void = () => {};
    // Signed out at the edge, a dial only resets a login's nonce: wait for the
    // sign-in instead (utils/edgeSession.ts).
    const edge = edgeDialGate();
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const fit = () => { if (hasLayoutSize(container)) fitTerminal(); };
    const refit = () => {
      fit();
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };

    // xterm sizes its cells from the font it measures when it opens. On a first
    // visit the bundled JetBrains Mono may still be downloading, and cells sized
    // for a stand-in font misplace its glyphs, so measure again once it is in.
    // xterm measures only when fontFamily changes, hence the round trip.
    const fontSpec = `${term.options.fontSize}px ${fontFamily}`;
    if (document.fonts && !document.fonts.check(fontSpec)) {
      document.fonts.load(fontSpec).then(() => {
        if (disposed) return;
        term.options.fontFamily = 'monospace';
        term.options.fontFamily = fontFamily;
        refit();
      }, () => {});
    }

    const dispatch = (e: PaneEvent): PaneEffects => {
      if (e.type === 'dial' || e.type === 'exit' || e.type === 'close') {
        if (attachedTimer) clearTimeout(attachedTimer);
        attachedTimer = null;
      }
      const { loop: next, fx } = step(loop, e);
      loop = next;
      if (disposed) return fx;
      setRetryAttempt(loop.attempt);
      setParked(loop.parked);
      if (fx.paneState) setConnectionState(fx.paneState);
      if (fx.announceReconnected) term.write('\r\n[reconnected]\r\n');
      // Missing-session output is immediately followed by exit. Only an
      // attach that survives its initial output is a stable session.
      if (e.type === 'output' && fx.write && !loop.stable && !attachedTimer) {
        attachedTimer = setTimeout(() => {
          attachedTimer = null;
          dispatch({ type: 'attached' });
        }, ATTACH_STABLE_MS);
      }
      if (fx.retryInMs !== undefined) {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          connect();
        }, fx.retryInMs);
      }
      if (fx.dialNow) connect();
      return fx;
    };

    const unsubscribeBoxStatus = boxStatusBus.subscribe((boxId, status) => {
      dispatch({ type: 'box-status', instanceId: boxId, status, ownBox: boxId === instanceIdRef.current });
    });

    const initTimer = requestAnimationFrame(() => {
      if (disposed) return;

      fit();

      // Attach focus listeners now that xterm.js has rendered its DOM
      textarea = container.querySelector('.xterm-helper-textarea') as HTMLElement | null;
      if (textarea) {
        textarea.addEventListener('focus', onFocus);
        textarea.addEventListener('blur', onBlur);
        // A phone keyboard must not capitalise or "correct" shell input (utils/terminalKeys.ts).
        const coarse = typeof window.matchMedia === 'function' && window.matchMedia(COARSE_POINTER_QUERY).matches;
        for (const [name, value] of Object.entries(touchTypingAttributes(coarse))) textarea.setAttribute(name, value);
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const initCols = term.cols;
      const initRows = term.rows;

      // (Re)open the WebSocket. Called once at startup and again from the
      // backoff loop and the modal's Try-again button. The xterm.js Terminal
      // itself is created once and reused — only the underlying WS churns.
      connect = () => {
        if (disposed) return;
        // Exactly one pending connect at a time. A retry timer and a global
        // "back online" kick can both want to connect; whichever runs second
        // must not open a second socket into the same pane.
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (!edge.allows(() => connect())) return;
        // Retire any prior socket. Detach its handlers FIRST: closing a
        // socket (even one still CONNECTING) fires its onclose later, and if
        // that handler were still wired it would null wsRef (clobbering the
        // new socket) and schedule yet another connect — which is how a
        // reconnect fanned out into many live attaches to one tmux session,
        // each writing into the same xterm (output "printed twice").
        const prev = wsRef.current;
        if (prev) {
          prev.onopen = null;
          prev.onmessage = null;
          prev.onclose = null;
          prev.onerror = null;
          wsRef.current = null;
          try { prev.close(); } catch { /* ignore */ }
        }
        dispatch({ type: 'dial' });
        if (loop.parked) setLastCheckedAt(Date.now());

        const routing = projectId
          ? `&projectId=${encodeURIComponent(projectId)}&workstream=${encodeURIComponent(workstream ?? 'main')}`
          : '';
        const ws = new WebSocket(
          `${protocol}//${window.location.host}/termag/ws/terminal?session=${encodeURIComponent(sessionName)}${routing}&cols=${initCols}&rows=${initRows}`,
        );
        wsRef.current = ws;

        // Belt and braces for the detach above: a socket that is no longer
        // the current one must never drive state or write to the terminal.
        const isCurrent = () => wsRef.current === ws;
        let openedAt: number | null = null;

        ws.onopen = () => {
          if (disposed || !isCurrent()) { try { ws.close(); } catch { /* ignore */ } return; }
          openedAt = Date.now();
          recordSocketOpened('terminal');
          // A successful (re)open resets the retry budget so a fresh
          // disconnect later gets the full backoff schedule again.
          dispatch({ type: 'open' });
          fit();
          if (term.cols !== initCols || term.rows !== initRows) {
            ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
          if (autoFocus) term.focus();
        };

        ws.onmessage = (event) => {
          if (!isCurrent()) return;
          try {
            const msg = JSON.parse(event.data as string) as { type: string; data?: string };
            const notice = parseBoxParkedNotice(msg);
            if (notice) {
              dispatch({ type: 'box-power', notice });
            } else if (msg.type === 'output' && msg.data) {
              if (!dispatch({ type: 'output' }).write) return;
              if (projectId) noteFirstTerminalData(projectId);
              if (selectModeRef.current) {
                // Strip mouse tracking sequences so xterm.js stays in selection mode
                const filtered = msg.data.replace(MOUSE_TRACKING_RE, '');
                term.write(filtered);
              } else {
                term.write(msg.data);
              }
            } else if (msg.type === 'exit') {
              term.write('\r\n[session ended]\r\n');
              dispatch({ type: 'exit' });
            }
          } catch { /* ignore */ }
        };

        ws.onclose = (event) => {
          // Only the current socket's close means "we lost the connection".
          if (!isCurrent()) return;
          wsRef.current = null;
          if (disposed) return;
          recordSocketClosed('terminal', event, openedAt);
          // Past the quick-retry budget, surface the overlay so the user can
          // force a retry — but keep the automatic loop going at the capped
          // delay so recovery doesn't depend on them noticing.
          dispatch({ type: 'close', code: event.code });
        };

        ws.onerror = () => {
          // onerror is always followed by onclose; the retry/modal logic
          // lives there. Don't double-handle here.
        };
      };

      // Expose a manual retry the modal can invoke. Resets the retry
      // budget so the user gets a fresh backoff schedule.
      retryRef.current = () => { dispatch({ type: 'retry' }); };

      connect();

      // Everything typed goes through here, whether xterm encoded it or the
      // custom key handler below did; both count as human activity.
      const sendInput = (data: string) => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
        if (onActivity) onActivity();
        // The first Enter keyed into an agent pane this page load (AGENTS.md
        // "Product events"): that a prompt was sent, never what was typed. A
        // keyed Enter arrives alone; a pasted text's line breaks are not one.
        // The pane by its role suffix, as the mobile conversation gates on
        // its role: a ctrl pane of a project named after agents is not it.
        if (data === '\r' && isAgentPaneSession(sessionName)) {
          recordProductEventOnce('first.prompt', { 'termag.pane': 'terminal' });
        }
      };
      const dataDisposable = term.onData((data) => {
        const transform = transformInputRef.current;
        sendInput(transform ? transform(data) : data);
      });
      onReadyRef.current?.({
        send: sendInput,
        focus: () => term.focus(),
        isFocused: () => textarea != null && document.activeElement === textarea,
        appCursor: () => term.modes.applicationCursorKeysMode,
        scrollTarget: () => selectModeRef.current ? 'select' : term.modes.mouseTrackingMode !== 'none' ? 'wheel' : 'buffer',
        lineHeight: () => {
          const screen = container.querySelector('.xterm-screen');
          return screen && term.rows > 0 ? screen.getBoundingClientRect().height / term.rows : 0;
        },
        scrollLines: (lines: number) => term.scrollLines(lines),
        wheel: (count: number, clientX: number, clientY: number) => {
          const screen = container.querySelector('.xterm-screen');
          if (!screen || count === 0) return;
          const { col, row } = cellAt(clientX, clientY, screen.getBoundingClientRect(), term.cols, term.rows);
          sendInput(wheelReports(count, col, row, sgrMouse));
        },
      });

      const sendPasteImage = async (blob: Blob) => {
        try {
          const data = await blobToPngBase64(blob);
          if (data.length > MAX_PASTE_IMAGE_B64_CHARS) {
            term.write('\r\n[image too large to paste]\r\n');
            return;
          }
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'paste-image', data }));
          }
        } catch {
          term.write('\r\n[could not read pasted image]\r\n');
          return;
        }
        if (onActivity) onActivity();
      };

      // Capture phase: xterm's own listener on the helper textarea reads
      // text/plain and drops images, so an image paste has to be claimed
      // before that listener sees the event.
      const onPaste = (ev: ClipboardEvent) => {
        const file = imageFromClipboardData(ev.clipboardData);
        if (!file) return;
        ev.preventDefault();
        ev.stopPropagation();
        void sendPasteImage(file);
      };
      container.addEventListener('paste', onPaste, true);

      const sendPasteByte = () => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data: '\x16' }));
        }
      };

      const pasteFromSystemClipboard = async () => {
        try {
          if (!navigator.clipboard?.read) { sendPasteByte(); return; }
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const type = item.types.find(t => t.startsWith('image/'));
            if (type) {
              await sendPasteImage(await item.getType(type));
              return;
            }
          }
          sendPasteByte();
        } catch {
          // No permission, no image item, or an insecure context: behave like
          // xterm would have and let the raw byte through.
          sendPasteByte();
        }
      };

      // xterm allows one custom key handler, so every key termag claims lives
      // here. Shift+Enter: xterm would send a bare CR, identical to Enter, so
      // the agent CLI submits instead of inserting a newline; send the ESC CR
      // sequence from utils/terminalKeys.ts instead. Plain Ctrl+V fires no
      // paste event; xterm just sends \x16, which would reach Claude Code
      // before the image reached the box. Claim the key so the byte is sent
      // by the agent after the image lands, or here when the clipboard holds
      // no image. encodeKey sends Alt+arrow and Ctrl+Backspace as xterm 5
      // encoded them (terminalEngine.ts).
      term.attachCustomKeyEventHandler((ev) => {
        const sequence = customKeySequence(ev);
        if (sequence !== null) {
          ev.preventDefault();
          sendInput(sequence);
          return false;
        }
        if (encodeKey(ev)) {
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }
        if (ev.type !== 'keydown' || ev.key.toLowerCase() !== 'v') return true;
        if (!ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey) return true;
        ev.preventDefault();
        if (!ev.repeat) void pasteFromSystemClipboard();
        return false;
      });

      const observer = new ResizeObserver(() => {
        if (disposed) return;
        // Debounce resize to avoid flooding PTY during window drag
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          resizeTimer = null;
          if (disposed) return;
          refit();
        }, 150);
      });
      observer.observe(container);

      // Mobile: re-fit when virtual keyboard opens/closes
      let vvHandler: (() => void) | null = null;
      const vv = window.visualViewport;
      if (vv) {
        vvHandler = () => {
          if (disposed) return;
          refit();
        };
        vv.addEventListener('resize', vvHandler);
      }

      (term as any)._termag = { dataDisposable, observer, vvHandler, onPaste };
    });

    return () => {
      disposed = true;
      edge.cancel();
      paletteObserver.disconnect();
      for (const h of sgrHandlers) h.dispose();
      unsubscribeBoxStatus();
      imageLinks?.dispose();
      clearPreview();
      cancelAnimationFrame(initTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (attachedTimer) clearTimeout(attachedTimer);
      if (resizeTimer) clearTimeout(resizeTimer);
      retryRef.current = null;
      onReadyRef.current?.(null);
      const extras = (term as any)._termag;
      if (extras) {
        extras.dataDisposable.dispose();
        extras.observer.disconnect();
        if (extras.onPaste) container.removeEventListener('paste', extras.onPaste, true);
        if (extras.vvHandler && window.visualViewport) {
          window.visualViewport.removeEventListener('resize', extras.vvHandler);
        }
      }
      if (textarea) { textarea.removeEventListener('focus', onFocus); textarea.removeEventListener('blur', onBlur); }
      const ws = wsRef.current;
      // Restore tmux mouse before closing
      if (ws && ws.readyState === WebSocket.OPEN && selectModeRef.current) {
        ws.send(JSON.stringify({ type: 'mouse', enabled: true }));
      }
      if (ws) ws.close();
      wsRef.current = null;
      endMouseTracking(term);
      term.dispose();
      setFocused(false);
      termRef.current = null;
      setSelectMode(false);
      setConnectionState('connecting');
      setRetryAttempt(0);
      setParked(null);
    };
  }, [active, sessionName]);

  return (
    <div
      ref={containerRef}
      className={focused ? TERMINAL_ISLAND_CLASS : `${TERMINAL_ISLAND_CLASS} terminal-dimmed`}
      style={{ width: '100%', height: '100%', position: 'relative' }}
    >
      <button
        onClick={() => setSelectMode(m => !m)}
        title={selectMode ? 'Switch to scroll mode' : 'Switch to select mode (Cmd+C to copy)'}
        style={{
          position: 'absolute',
          top: 4,
          right: 4,
          zIndex: 10,
          background: selectMode ? 'rgba(var(--accent-rgb), 0.25)' : 'rgba(var(--bg-base-rgb), 0.7)',
          border: `1px solid ${selectMode ? 'rgba(var(--accent-rgb), 0.6)' : 'rgba(var(--border-rgb), 0.8)'}`,
          borderRadius: 4,
          color: selectMode ? 'var(--accent)' : 'var(--text-secondary)',
          padding: '2px 6px',
          fontSize: 11,
          fontFamily: 'inherit',
          cursor: 'pointer',
          transition: 'all 0.15s',
        }}
      >
        {selectMode ? '✂ select' : '⇕ scroll'}
      </button>
      {imagePreview && <TerminalImagePreview anchor={imagePreview} />}
      {connectionState === 'parked' && parked && (
        <div className="terminal-parked-notice" role="status" aria-live="polite">
          {parkedForGood(parked.status) ? (
            <>
              <div>{parked.message}</div>
              <div className="terminal-parked-detail">It won&apos;t start again, so this pane doesn&apos;t reconnect.</div>
            </>
          ) : parked.status === 'starting' ? (
            <>
              {startHere ? (
                <StartBoxNotice instanceId={parked.instanceId} status={parked.status} ownerName={boxOwner} collaborator={collaborator}
                  fallback={<div>This box is starting. The terminal connects on its own once it is ready.</div>} />
              ) : <div>This box is starting. The terminal connects on its own once it is ready.</div>}
              <div className="terminal-parked-detail">
                Checking every {STARTING_POLL_MS / 1000}s
                {lastCheckedAt ? ` · last checked ${new Date(lastCheckedAt).toLocaleTimeString()}` : ''}
              </div>
            </>
          ) : (
            <>
              {startHere
                ? <StartBoxNotice instanceId={parked.instanceId} status={parked.status} ownerName={boxOwner} collaborator={collaborator} fallback={<div>{parked.message}</div>} />
                : <div>{parked.message}</div>}
              <div className="terminal-parked-detail">
                The terminal reconnects when the box starts.{' '}
                <button className="terminal-parked-retry" onClick={() => retryRef.current?.()}>Check now</button>
              </div>
            </>
          )}
        </div>
      )}
      {/* When the whole backend is unreachable or degraded, the app-level
          banner (and, offline, the takeover) already says so, and the global
          recovery re-triggers this connect; a per-pane pill or modal on top
          of that is noise. Only this pane's own socket gets its own hint. */}
      {connectionState === 'reconnecting' && globalConnection === 'online' && (
        <div className="terminal-reconnect-pill" aria-live="polite">
          Reconnecting… ({retryAttempt}/{FAILED_AFTER_ATTEMPTS - 1})
        </div>
      )}
      {connectionState === 'failed' && globalConnection === 'online' && (
        <div className="terminal-reconnect-overlay" role="alertdialog" aria-modal="true">
          <div className="terminal-reconnect-panel">
            <div className="terminal-reconnect-title">Terminal disconnected</div>
            <div className="terminal-reconnect-message">
              Couldn't reach the agent for <code>{sessionName}</code> after {retryAttempt} retries.
              The tmux session is probably still alive — try again, or check that the box agent is connected.
              Retrying automatically in the background.
            </div>
            <button
              className="terminal-reconnect-button"
              autoFocus
              onClick={() => retryRef.current?.()}
            >
              Try again
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
