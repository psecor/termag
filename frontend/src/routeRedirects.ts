import { APP_START_LANDING } from './mobile/launch';

/**
 * The router state a compatibility redirect carries on a page load. It is still
 * the page's landing, so MobileRedirectGate reads it as one (isAppStartLanding).
 * It is not the installed app's start, so Start in Lab leaves an old chat
 * address (/chat) in the chat.
 */
export const LEGACY_ROUTE_LANDING = { ...APP_START_LANDING, legacyRoute: true } as const;

export function isLegacyRouteLanding(state: unknown): boolean {
  return typeof state === 'object' && state != null && (state as { legacyRoute?: unknown }).legacyRoute === true;
}

const LAB_PARAMS = new Set(['project', 'ws', 'prs', 'prs_repo', 'pr', 'branchOff', 'browser', 'browserShare', 'browserAt', 'browserUrl', 'narrow', 'lab']);

export function legacyRouteTarget({ pathname, search, hash }: { pathname: string; search: string; hash: string }): string | null {
  if (pathname === '/chat' || pathname.startsWith('/chat/')) {
    return `${pathname.slice('/chat'.length) || '/'}${search}${hash}`;
  }
  if (pathname === '/' && [...new URLSearchParams(search).keys()].some(key => LAB_PARAMS.has(key))) {
    return `/labs${search}${hash}`;
  }
  return null;
}
