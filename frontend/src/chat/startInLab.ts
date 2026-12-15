// Start in Lab: a person who turned it on
// in Settings, Lab lands in Lab, not the chat, when the page loads at the bare
// address. That is termag's URL, a bookmark of it, the Okta tile (main.tsx
// takes its login parameters out before the router reads the address) and the
// installed app's start (AppStart). Everything else goes where it was going:
// a move to / inside the app, a reload of a page reached that way, a chat link
// (/p/<project>), the chat's old address (/chat), an address with a query or a
// hash, and a phone, whose Lab sends it back to the chat (MobileRedirectGate).
// Pure, so App.tsx's StartInLabGate feeds it the live values.

export const START_IN_LAB_TARGET = '/labs';

export interface StartInLabInputs {
  /** The page's first location, or the installed app's start: not a navigation inside the app. */
  landing: boolean;
  /** The page loaded at an old address, which the compatibility redirect moved to this one (routeRedirects.ts). */
  legacyRoute: boolean;
  pathname: string;
  search: string;
  hash: string;
  /** /auth/me's startInLab: present only while start-in-lab-enabled is on, true once the person chose it. */
  startInLab: boolean | undefined;
  /** Lab would send this browser on to the phone client or the chat. */
  toPhone: boolean;
}

export function startsInLab(i: StartInLabInputs): boolean {
  return i.startInLab === true && i.landing && !i.legacyRoute && !i.toPhone && i.pathname === '/' && !i.search && !i.hash;
}
