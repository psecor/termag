// Keyboard shortcuts that work anywhere in the simple UI (pages/chat/ChatApp.tsx).

/**
 * New session: ⌘⇧O on a Mac, Ctrl+Shift+O elsewhere, as in ChatGPT. Browsers
 * keep ⌘N, ⌘T and ⌘W (and their Shift forms) and never pass them to a page;
 * Option with a letter types a character on a Mac, and Ctrl+Alt is AltGr on
 * many keyboards, so neither is used. Matched on `code`, which Shift and the
 * keyboard layout leave alone.
 */
export function isNewSessionShortcut(e: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean {
  return e.code === 'KeyO' && e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey);
}

export const isMacPlatform = (platform: string | undefined): boolean => /mac|iphone|ipad/i.test(platform ?? '');

export function newSessionShortcutLabel(platform: string | undefined): string {
  return isMacPlatform(platform) ? '⌘⇧O' : 'Ctrl+Shift+O';
}

/** The three regions a keyboard shortcut can move focus to (pages/chat/chatRegionFocus.ts). */
export type ChatRegion = 'sidebar' | 'chat' | 'tools';

/** A key event as far as the navigation chords read it. */
type NavigationKey = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;

/**
 * ⌘⌥ on a Mac, like the side panel's toggle; Ctrl+Shift elsewhere, where
 * Ctrl+Alt is AltGr on many layouts (and Firefox reports AltGraph for an
 * ordinary Ctrl+Alt too), so digits would either type a character or never
 * reach us. Matched on `code`, so a layout's own digits still work.
 */
function isNavigationChord(e: NavigationKey, mac: boolean): boolean {
  return mac
    ? e.altKey && e.metaKey && !e.ctrlKey && !e.shiftKey
    : !e.altKey && e.ctrlKey && !e.metaKey && e.shiftKey;
}

const REGION_BY_CODE: Readonly<Record<string, ChatRegion>> = { Digit1: 'sidebar', Digit2: 'chat', Digit3: 'tools' };

/** ⌘⌥1 / ⌘⌥2 / ⌘⌥3 on a Mac, Ctrl+Shift+1…3 elsewhere: focus the sidebar, the chat or the tools. */
export function focusRegionShortcut(e: NavigationKey, mac: boolean): ChatRegion | null {
  return isNavigationChord(e, mac) ? REGION_BY_CODE[e.code] ?? null : null;
}

export function focusRegionShortcutLabel(region: ChatRegion, platform: string | undefined): string {
  const n = region === 'sidebar' ? 1 : region === 'chat' ? 2 : 3;
  return isMacPlatform(platform) ? `⌘⌥${n}` : `Ctrl+Shift+${n}`;
}

/**
 * ⌘⇧[ / ⌘⇧] on a Mac, Ctrl+Shift+[ / Ctrl+Shift+] elsewhere: the tools'
 * previous or next tab (-1, 1), else 0. The platform's own tab keys, as
 * Safari's are, with Ctrl standing in for ⌘ off a Mac as the other shortcuts
 * here do. Matched on `code`, so a layout's own brackets still work.
 */
export function switchToolTabShortcut(e: NavigationKey, mac: boolean): -1 | 0 | 1 {
  if (e.altKey || !e.shiftKey || (mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return 0;
  if (e.code === 'BracketLeft') return -1;
  if (e.code === 'BracketRight') return 1;
  return 0;
}

export function switchToolTabShortcutLabel(platform: string | undefined): string {
  return isMacPlatform(platform) ? '⌘⇧[ / ⌘⇧]' : 'Ctrl+Shift+[ / Ctrl+Shift+]';
}
