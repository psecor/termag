// Admin > Users: the Last Okta sign-in filter and the Suspend / Purge dialogs' rules
// (backend services/userSuspensionAdmin.ts holds the matching request rules).

export const DAY_MS = 86_400_000;

/** The filter's choices: everyone, or only users whose last Okta sign-in is at least this many days ago (or never seen). */
export const OKTA_FILTERS = [
  { id: 'all', label: 'All users', days: null },
  { id: '7', label: 'Not seen in 7+ days', days: 7 },
  { id: '14', label: 'Not seen in 14+ days', days: 14 },
  { id: '30', label: 'Not seen in 30+ days', days: 30 },
  { id: '90', label: 'Not seen in 90+ days', days: 90 },
] as const;
export type OktaFilterId = typeof OKTA_FILTERS[number]['id'];

/**
 * Whether the filter keeps this user. A user with no Okta sign-in on record counts as not seen, but an account SCIM made that
 * has not signed in yet (`signedIn` false) is not someone who stopped coming, so a "not seen" filter leaves it out.
 */
export function passesOktaFilter(lastOktaSignInAt: string | null, filter: OktaFilterId, now: number, signedIn = true): boolean {
  const days = OKTA_FILTERS.find(f => f.id === filter)?.days ?? null;
  if (days == null) return true;
  if (!signedIn) return false;
  if (!lastOktaSignInAt) return true;
  return now - Date.parse(lastOktaSignInAt) >= days * DAY_MS;
}

export const SUSPEND_REASON_MAX = 300;
/** How many users one Suspend names (the backend's SUSPEND_MAX_USERS refuses more). */
export const SUSPEND_MAX_USERS = 50;

/** Whether the Suspend dialog may send: a reason and between one and SUSPEND_MAX_USERS users. */
export function suspendReady(count: number, reason: string): boolean {
  const r = reason.trim();
  return count > 0 && count <= SUSPEND_MAX_USERS && r.length > 0 && r.length <= SUSPEND_REASON_MAX;
}

/** The Purge dialog's typed confirmation: the user's email, in any case. */
export function purgeTypedMatches(email: string, typed: string): boolean {
  return typed.trim().toLowerCase() === email.toLowerCase() && email !== '';
}

/** The actor Okta's SCIM provisioning suspends under (backend routes/scim.ts SCIM_ACTOR). */
export const SCIM_ACTOR = 'okta-scim';

/** Whether Okta, not an admin, set this suspension. */
export const suspendedByOkta = (s: { by: string | null } | null): boolean => s?.by === SCIM_ACTOR;
