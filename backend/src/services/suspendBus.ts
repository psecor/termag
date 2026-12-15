/**
 * A suspension told to every orchestrator process (
 * "Across processes"). The process that runs `suspendUser` sends the user's id as a
 * Postgres NOTIFY on SUSPEND_CHANNEL; every process (both halves of an
 * overlapping deploy) hears it over its one LISTEN connection
 * (services/pgListener.ts), forgets the gateways' remembered allows for the
 * user and closes the agent sockets it holds for them
 * (services/suspendListener.ts). An agent socket is checked at connect only,
 * so this is what ends one held by a process other than the one that ran the
 * suspension.
 */

export const SUSPEND_CHANNEL = 'termag_suspend';

export function suspendPayload(userId: string): string {
  return JSON.stringify({ u: userId });
}

/** The user id in a payload, or null for anything malformed. */
export function parseSuspendPayload(payload: string): string | null {
  let v: unknown;
  try { v = JSON.parse(payload); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const u = (v as Record<string, unknown>).u;
  return typeof u === 'string' && u ? u : null;
}
