/**
 * What the admin Users actions answer (routes/admin/userSuspension.ts): Suspend
 * for one or more users, Lift, and Purge with a typed confirmation. The
 * request rules are here, apart from Express, so each can be tested; the work
 * itself is services/suspension.ts.
 */
import { prisma } from '../db';
import type { RouteResult } from '../routes/routeResult';
import { liftSuspension, purgeUser, suspendUser, type Actor } from './suspension';

export const SUSPEND_REASON_MAX = 300;
/** How many users one Suspend names; the dialog lists them all. */
export const SUSPEND_MAX_USERS = 50;

export function parseSuspendBody(body: unknown): { userIds: string[]; reason: string } | { error: string } {
  if (typeof body !== 'object' || body === null) return { error: 'body must be an object' };
  const { userIds, reason, confirm } = body as { userIds?: unknown; reason?: unknown; confirm?: unknown };
  if (confirm !== true) return { error: 'confirm: true is required' };
  if (!Array.isArray(userIds) || userIds.length === 0 || !userIds.every(id => typeof id === 'string' && id)) return { error: 'userIds must list at least one user id' };
  const ids = [...new Set(userIds as string[])];
  if (ids.length > SUSPEND_MAX_USERS) return { error: `at most ${SUSPEND_MAX_USERS} users at a time` };
  if (typeof reason !== 'string' || !reason.trim()) return { error: 'reason is required' };
  if (reason.trim().length > SUSPEND_REASON_MAX) return { error: `reason must be at most ${SUSPEND_REASON_MAX} characters` };
  return { userIds: ids, reason: reason.trim() };
}

export async function suspendUsersAnswer(userIds: string[], reason: string, actor: Actor & { id: string }): Promise<RouteResult> {
  // Never your own account: it would lock the only admin who could lift it.
  if (userIds.includes(actor.id)) return { status: 400, body: { error: 'You cannot suspend yourself' } };
  const results: Array<{ userId: string; email: string | null; ok: boolean; error?: string; steps?: unknown }> = [];
  for (const id of userIds) {
    try {
      const r = await suspendUser(id, reason, actor);
      results.push(r ? { userId: id, email: r.email, ok: true, steps: r.steps } : { userId: id, email: null, ok: false, error: 'User not found' });
    } catch (err) {
      results.push({ userId: id, email: null, ok: false, error: (err as Error).message.slice(0, 200) });
    }
  }
  return { status: 200, body: { results } };
}

export async function liftAnswer(userId: string, actor: Actor): Promise<RouteResult> {
  const r = await liftSuspension(userId, actor);
  if ('refused' in r) {
    return r.refused === 'not-found'
      ? { status: 404, body: { error: 'User not found' } }
      : { status: 409, body: { error: 'A purge of this user is running; lift the suspension once it ends' } };
  }
  return { status: 200, body: r };
}

/** The purge's typed confirmation: the user's email, as the dialog asks it. */
export function purgeConfirmed(email: string, typed: unknown): boolean {
  return typeof typed === 'string' && typed.trim().toLowerCase() === email.toLowerCase();
}

export async function purgeAnswer(userId: string, typed: unknown, actor: Actor): Promise<RouteResult> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { googleEmail: true, suspendedAt: true } });
  if (!user) return { status: 404, body: { error: 'User not found' } };
  // Refused before the confirmation is judged: a purge of an active user is never an option.
  if (!user.suspendedAt) return { status: 409, body: { error: 'Only a suspended user can be purged; suspend them first' } };
  if (!purgeConfirmed(user.googleEmail, typed)) return { status: 400, body: { error: "Type the user's email to confirm the purge" } };
  const r = await purgeUser(userId, actor);
  if ('refused' in r) {
    if (r.refused === 'not-found') return { status: 404, body: { error: 'User not found' } };
    return { status: 409, body: { error: r.refused === 'purge-in-progress' ? 'A purge of this user is already running' : 'Only a suspended user can be purged; suspend them first' } };
  }
  return { status: 200, body: r };
}
