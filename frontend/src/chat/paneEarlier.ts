// A pane chat's earlier turns, for "Load earlier" in the simple UI's
// pane chat (pages/chat/ChatView.tsx). A pane chat reads the agent's screen:
// the TUI draws on tmux's alternate screen, which keeps no scrollback, so a
// turn that scrolled off it, or a reply longer than the screen, is gone from
// the chat. The pane's output log can't stand in for it: Claude Code (2.1 on)
// repaints only the cells that changed, so the log is readable only through a
// terminal replaying it frame by frame. A pane Claude's own transcript, read
// by session id from the box (agent pane-session-read, pane-subagents-v1),
// is the session's real history. This cuts it where the screen takes over.
// Pure, so it's tested on its own.
import type { ChatItem } from './sdkChat';

/** A prompt's words, compared loosely: the screen wraps and trims what the transcript keeps whole. */
export function promptKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
}

/** Below this many characters a prompt must match whole: "no" isn't the start of "now list files". */
const PREFIX_MIN = 12;

/** The same prompt: one is the other's start (the screen may show a prompt cut short), over 40 characters at most. */
function samePrompt(a: string, b: string): boolean {
  const x = promptKey(a);
  const y = promptKey(b);
  if (!x || !y) return false;
  const n = Math.min(x.length, y.length, 40);
  if (n < PREFIX_MIN) return x === y;
  return x.slice(0, n) === y.slice(0, n);
}

const isCommand = (prompt: string) => prompt.trim().startsWith('/');
/** A slash command's name as the transcript keeps it (`/model opus` is `model`). */
const commandName = (prompt: string) => prompt.trim().slice(1).split(/\s+/)[0] ?? '';

export interface Earlier {
  /** The transcript's items before the screen's first prompt; all of them when the screen shows none it has. */
  items: ChatItem[];
  /** Whether the last of them may be on screen too: no prompt on screen to cut at (a reply longer than the screen). */
  overlaps: boolean;
  /** The screen shows a prompt the transcript doesn't have: it moved on since the transcript was read. */
  behind: boolean;
}

/** `end`, moved back over the slash commands the screen shows, newest last: they're on screen, not earlier. */
function beforeCommands(items: readonly ChatItem[], end: number, commands: readonly string[]): number {
  let k = end;
  for (let j = commands.length - 1; j >= 0 && k > 0; j--) {
    const prev = items[k - 1];
    if (prev.kind !== 'command' || prev.name !== commands[j]) break;
    k--;
  }
  return k;
}

/**
 * The transcript's items the screen doesn't show, given the prompts the screen shows, in order. The cut is the first
 * of them that isn't a slash command (a command is in the transcript as one, not as a prompt), at the last time it was
 * sent, and the commands the screen shows above it go too. With no such prompt on screen (one reply fills it, or only
 * commands), all of it but the commands the screen shows: the screen's turn is then at its end, and its start (off the
 * screen) is what was missing.
 */
export function earlierThanScreen(items: readonly ChatItem[], screenPrompts: readonly string[]): Earlier {
  const at = screenPrompts.findIndex(p => !isCommand(p));
  const commands = (at >= 0 ? screenPrompts.slice(0, at) : screenPrompts).filter(isCommand).map(commandName);
  if (at >= 0) {
    const prompt = screenPrompts[at];
    // A repeated prompt (#2372): the copy to cut at is one whose every later prompt in the transcript is on screen
    // too, in order, after it, so what's cut off is on screen and no turn vanishes from both sides of the seam. Of
    // those, the one that lines up the most of the screen's later prompts ("continue" twice on screen: its older copy,
    // or the turn between them would show above the seam and below it); a tie, the newest. With no such copy (the
    // screen's prompts read short, or the transcript is ahead of it), the newest copy, as with one prompt.
    const later = screenPrompts.slice(at + 1).filter(p => !isCommand(p));
    const prompts = items.flatMap((it, i) => (it.kind === 'user' && !it.midTurn ? [i] : []));
    const textOf = (k: number) => (items[prompts[k]] as { text: string }).text;
    const onScreenAfter = (k: number) => {
      const rest = prompts.length - 1 - k;
      if (rest > later.length) return false;
      for (let j = 0; j < rest; j++) if (!samePrompt(textOf(k + 1 + j), later[j])) return false;
      return true;
    };
    let cut = -1;
    let lined = -1;
    for (let k = prompts.length - 1; k >= 0; k--) {
      if (!samePrompt(textOf(k), prompt)) continue;
      if (cut < 0) cut = prompts[k];
      if (!onScreenAfter(k)) continue;
      const n = prompts.length - 1 - k;
      if (n > lined) { lined = n; cut = prompts[k]; }
    }
    if (cut >= 0) return { items: items.slice(0, beforeCommands(items, cut, commands)), overlaps: false, behind: false };
    return { items: [...items], overlaps: items.length > 0, behind: items.length > 0 };
  }
  const kept = items.slice(0, beforeCommands(items, items.length, commands));
  return { items: kept, overlaps: kept.length > 0, behind: false };
}
