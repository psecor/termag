// Moving keyboard focus to one of the simple UI's three regions (pages/chat/ChatApp.tsx):
// the sidebar, the chat's own composer, and the tools' side panel. The
// shortcut is chat/shortcuts.ts focusRegionShortcut; here is where each
// region's focus lands and how the panel or the drawer is brought on screen
// first. Focus is moved, not a selection drawn, as the sidebar's own keys do
// (pages/chat/useListKeys.ts).
import type { ChatRegion } from './shortcuts';

/**
 * On a phone only one region shows at a time: the sidebar's drawer (where the
 * list is a drawer rather than the page) or the tools' overlay. A focus move
 * opens its region's and closes the other, so the target isn't left covered.
 */
export function phoneOverlaysForRegion(region: ChatRegion, drawer: boolean): { history: boolean; tools: boolean } {
  return { history: region === 'sidebar' && drawer, tools: region === 'tools' };
}

/**
 * What focus lands on in each region, best first. The chat's composer is the
 * one its transcript's clicks go to (chat/transcriptFocus.ts); while it is
 * disabled, during a turn, focus goes to the transcript itself, which is
 * focusable but not a tab stop so its keys scroll it.
 */
export const REGION_FOCUS: Readonly<Record<ChatRegion, readonly string[]>> = {
  sidebar: [
    // The redesign's cards (`.sc`), and the tabs sidebar's rows before it (`.chat-item`).
    '.chat-sidebar .sc[aria-current="page"]',
    '.chat-sidebar .chat-item.active',
    '.chat-sidebar .sc',
    '.chat-sidebar a.chat-item',
  ],
  chat: [
    '.chat-main textarea.chat-input:not(:disabled)',
    '.chat-main textarea.chat-compose-input:not(:disabled)',
    '.chat-main .chat-transcript[tabindex]',
  ],
  tools: [
    '#chat-side-panel [role="tab"][aria-selected="true"]',
    '#chat-side-panel [role="tab"]',
  ],
};

/**
 * Whether an element is there to take focus: not in a hidden drawer or a
 * collapsed sidebar, whose contents stay mounted (ChatSidebar.tsx,
 * SidebarRail.tsx), and not under aria-hidden or inert.
 */
export function focusableNow(el: HTMLElement): boolean {
  return !el.closest('[aria-hidden="true"], [inert], [hidden]') && !el.closest('.chat-sidebar[data-collapsed]');
}

/** The region's first available focus target, or null where it has none (an automation page has no chat). */
export function regionFocusTarget(region: ChatRegion): HTMLElement | null {
  for (const selector of REGION_FOCUS[region]) {
    const el = [...document.querySelectorAll<HTMLElement>(selector)].find(focusableNow);
    if (el) return el;
  }
  return null;
}

/**
 * Put focus on `region`'s first available target. The first look is immediate;
 * a panel or a drawer the caller has just opened is still rendering, so it
 * looks again on the next frames, up to `frames`. A later keypress or pointer
 * press cancels the retry: the person has moved on, and a late frame must not
 * pull the cursor back. Focus changes on their own don't cancel it — mounting
 * the panel or its launcher can move focus itself.
 */
export function focusChatRegion(region: ChatRegion, frames = 12): void {
  let tries = 0;
  let cancelled = false;
  let watching = false;
  const cancel = (): void => { cancelled = true; unwatch(); };
  const unwatch = (): void => {
    if (!watching) return;
    watching = false;
    document.removeEventListener('pointerdown', cancel, true);
    document.removeEventListener('keydown', cancel, true);
  };
  const watch = (): void => {
    if (watching || cancelled) return;
    watching = true;
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('keydown', cancel, true);
  };
  const look = (): void => {
    if (cancelled) return;
    const el = regionFocusTarget(region);
    if (el) {
      unwatch();
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (tries++ < frames) {
      // Watch from the frame, after the keydown that asked for this move has
      // finished propagating; otherwise its own document listener would cancel it.
      window.requestAnimationFrame(() => { watch(); look(); });
    } else unwatch();
  };
  look();
}
