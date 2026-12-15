import { createHash, randomBytes } from 'node:crypto';
import { parseAllowedUsers, resolveUnixUsername } from '../auth/allowedUsers';
import { prisma } from '../db';
import { SELFHOST_MODEL } from './selfhost';
import type { FlagUser } from './featureFlags';
import { boolVariation } from './featureFlags';

export const SELFHOST_ENTITLEMENT = 'chat-selfhost-enabled';
const TURN_TTL_MS = 30 * 60_000;
/**
 * How long a grant can live at most, counted from issue. An authorized model call slides the grant's
 * expiry forward (slideSelfhostTurnGrant), so a queued turn or one that runs long does not age out
 * mid-stream on the fixed 30-minute TTL; this hard cap keeps a turn from sliding forever (#2271).
 */
export const SELFHOST_GRANT_MAX_MS = 4 * 60 * 60_000;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const userFields = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/** An operator grants access to the verified Termag identity. The box and client never supply this decision. */
export async function selfhostAllowed(user: FlagUser): Promise<boolean> {
  return resolveUnixUsername(parseAllowedUsers(process.env.ALLOWED_USERS), user.googleEmail) === user.unixUsername
    && await boolVariation(SELFHOST_ENTITLEMENT, user, false);
}

/** One bearer per authorized send. Only its hash reaches Postgres. */
export async function issueSelfhostTurnGrant(scope: { userId: string; boxId: string; workstreamId: string }, now = new Date()): Promise<string> {
  const token = `dft_${randomBytes(32).toString('base64url')}`;
  await prisma.selfhostTurnGrant.deleteMany({ where: { expiresAt: { lte: now } } });
  await prisma.selfhostTurnGrant.create({
    data: { ...scope, tokenHash: hashToken(token), model: SELFHOST_MODEL, expiresAt: new Date(now.getTime() + TURN_TTL_MS) },
  });
  return token;
}

/**
 * Option (a) for a live turn (#2271): slide a grant's expiry to a fresh TURN_TTL_MS on each
 * authorized call, never past SELFHOST_GRANT_MAX_MS from issue. Returns the expiry to bound the
 * call with, or null once the grant is gone, expired, or at its cap. Revoking by deletion (turn end)
 * and the per-call ownership check stay the real stops.
 */
export async function slideSelfhostTurnGrant(id: string, now = new Date()): Promise<Date | null> {
  const grant = await prisma.selfhostTurnGrant.findUnique({ where: { id }, select: { expiresAt: true, createdAt: true } });
  if (!grant || grant.expiresAt <= now) return null;
  const cap = grant.createdAt.getTime() + SELFHOST_GRANT_MAX_MS;
  const next = new Date(Math.min(now.getTime() + TURN_TTL_MS, cap));
  if (next <= now) return null;
  if (next <= grant.expiresAt) return grant.expiresAt;
  // A revoke landing between the read and this update matches nothing: the grant is gone, so say so
  // rather than handing the caller an expiry that no longer backs a live row.
  const slid = await prisma.selfhostTurnGrant.updateMany({ where: { id, expiresAt: { gt: now } }, data: { expiresAt: next } });
  if (slid.count === 0) return null;
  return next;
}

export async function findSelfhostTurnGrant(token: string, now = new Date()) {
  if (!/^dft_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const grant = await prisma.selfhostTurnGrant.findUnique({
    where: { tokenHash: hashToken(token) },
    select: {
      id: true, boxId: true, model: true, expiresAt: true,
      user: { select: userFields },
      workstream: { select: { project: { select: {
        id: true, userId: true, archived: true,
        instance: { select: { id: true, name: true, kind: true, userId: true, region: true, ec2InstanceId: true, privateIp: true, status: true } },
      } } } },
    },
  });
  if (!grant || grant.expiresAt <= now) return null;
  const { project } = grant.workstream;
  const box = project.instance;
  if (project.archived || project.userId !== grant.user.id || !box || box.id !== grant.boxId
    || box.kind !== 'ec2' || box.userId !== grant.user.id || box.status !== 'ready') return null;
  return { id: grant.id, user: grant.user, box, projectId: project.id, model: grant.model, expiresAt: grant.expiresAt };
}

export async function revokeSelfhostTurnGrant(token: string): Promise<void> {
  await prisma.selfhostTurnGrant.deleteMany({ where: { tokenHash: hashToken(token) } });
}
