// Keys the browser terminal sends differently from xterm.js's default encoding.
//
// xterm.js encodes Enter and Shift+Enter as the same bare CR (it only looks at
// Alt), so an agent CLI cannot tell them apart and Shift+Enter submits instead
// of inserting a newline. ESC CR is what xterm already sends for Alt+Enter and
// what Claude Code's own VS Code terminal setup sends for Shift+Enter; Claude
// Code treats it as "insert newline", and tmux on the boxes passes it through
// (verified end to end through a tmux client pty). In a plain shell it is an
// unbound Meta-Enter, so the ctrl pane is unaffected.
export const SHIFT_ENTER_SEQUENCE = '\x1b\r';

export interface KeyEventLike {
  type: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** The bytes to send for a key xterm.js would encode ambiguously, or null to let xterm handle it. */
export function customKeySequence(ev: KeyEventLike): string | null {
  if (ev.type !== 'keydown') return null;
  if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) return SHIFT_ENTER_SEQUENCE;
  return null;
}

// Keys xterm 6 encodes differently from xterm 5, which the engine sends as
// xterm 5 did (terminalEngine.ts):
// - Alt+arrow: xterm 5 sent the word jump that shells and agent CLIs bind
//   (ESC b and ESC f on a Mac, Ctrl+arrow's CSI 1;5 elsewhere; a Mac's Alt+Up
//   and Alt+Down stayed CSI 1;3). xterm 6 sends CSI 1;3 for all four (xterm.js
//   #5346).
// - Ctrl+Backspace: xterm 5 sent DEL, as Backspace does, and xterm 6 sends ^H,
//   which some programs read as something else (Ctrl+H is help in Emacs).
//   Alt still adds ESC in front.
const ALT_ARROW = new Map<string, { mac: string | null; other: string }>([
  ['ArrowLeft', { mac: '\x1bb', other: '\x1b[1;5D' }],
  ['ArrowRight', { mac: '\x1bf', other: '\x1b[1;5C' }],
  ['ArrowUp', { mac: null, other: '\x1b[1;5A' }],
  ['ArrowDown', { mac: null, other: '\x1b[1;5B' }],
]);

/** xterm's own test for a Mac (common/Platform.ts in xterm 5 and 6), given navigator.platform. */
export function isMacPlatform(platform: string): boolean {
  return ['Macintosh', 'MacIntel', 'MacPPC', 'Mac68K'].includes(platform);
}

/**
 * The bytes xterm 5 encoded for a key that xterm 6 encodes differently, or
 * null when the two agree. The xterm 6 engine sends them as typed input
 * (terminalEngine.ts).
 */
export function xterm5KeySequence(ev: KeyEventLike, platform: string): string | null {
  if (ev.type !== 'keydown') return null;
  if (ev.key === 'Backspace' && ev.ctrlKey) return ev.altKey ? '\x1b\x7f' : '\x7f';
  if (!ev.altKey || ev.shiftKey || ev.ctrlKey || ev.metaKey) return null;
  const bytes = ALT_ARROW.get(ev.key);
  if (!bytes) return null;
  return isMacPlatform(platform) ? bytes.mac : bytes.other;
}

/**
 * Attributes for xterm's hidden `.xterm-helper-textarea` on a touch screen
 * (a coarse pointer). A phone keyboard would otherwise capitalise the first
 * letter of a command, "correct" its words and offer predictions that arrive
 * as composition events xterm only half handles. None on a desktop, where
 * nothing changes.
 */
export function touchTypingAttributes(coarsePointer: boolean): Record<string, string> {
  if (!coarsePointer) return {};
  return { autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' };
}

/** The media query for a touch screen's primary pointer. */
export const COARSE_POINTER_QUERY = '(pointer: coarse)';
