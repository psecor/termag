/**
 * What routes/scim.ts runs on: the user table, the sign-in's create, and
 * services/suspension.ts. A suspension and its lift here are the admin's own
 *  with the actor `okta-scim`.
 */
import { prisma } from '../db';
import { adminUsersConfig, isAdminUser } from './admin/adminAccess';
import { isAdminEmail } from '../auth/adminUsers';
import { parseAllowedUsers, resolveUnixUsername } from '../auth/allowedUsers';
import { upsertAllowlistedUser } from '../routes/auth';
import { SCIM_ACTOR, SCIM_ID_PREFIX, linkedReason, type ScimDeps } from '../routes/scim';
import { liftSuspension, suspendUser } from './suspension';
import { findUserByEmail } from './userByEmail';

const select = { id: true, googleEmail: true, displayName: true, suspendedAt: true, suspendedBy: true, createdAt: true, googleId: true, suspendedReason: true } as const;

export function prismaScimDeps(bearerToken: string): ScimDeps {
  return {
    bearerToken,
    find: async email => {
      const u = await findUserByEmail(email);
      return u ? prisma.user.findUnique({ where: { id: u.id }, select }) : null;
    },
    findById: id => prisma.user.findUnique({ where: { id }, select }),
    list: async (skip, take) => {
      const [users, total] = await Promise.all([
        prisma.user.findMany({ select, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip, take }),
        prisma.user.count(),
      ]);
      return { users, total };
    },
    create: async (email, displayName) => {
      // The row sign-in would make (ALLOWED_USERS decides the unix username); the first sign-in keeps it.
      const made = await upsertAllowlistedUser({ email, sub: `${SCIM_ID_PREFIX.slice('okta:'.length)}${email}`, name: displayName }, 'okta');
      return made ? prisma.user.findUnique({ where: { id: made.id }, select }) : null;
    },
    suspend: async (userId, reason, actor) => {
      const r = await suspendUser(userId, reason, actor);
      // A step that failed (the mark above all) is not a deprovisioning: answer 500 so Okta retries, and the steps rerun over what is left.
      const failed = r?.steps.filter(s => s.outcome === 'failed');
      if (!r) throw new Error('user not found');
      if (failed?.length) throw new Error(`suspension incomplete: ${failed.map(s => `${s.step}: ${s.detail}`).join('; ')}`);
    },
    lift: async (userId, actor) => {
      const r = await liftSuspension(userId, actor, undefined, { onlyBy: SCIM_ACTOR });
      return 'refused' in r ? { refused: r.refused } : {};
    },
    rename: async (userId, email) => {
      const unixUsername = resolveUnixUsername(parseAllowedUsers(process.env.ALLOWED_USERS), email);
      if (!unixUsername) return false;
      // An admin never moves: a manual grant is the person's, and an ADMIN_USERS admin follows the address, so a fresh account at the old
      // address (still allowed to sign in) would be one, and a suspended row left behind would not hold it back.
      const row = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, googleEmail: true, role: true, adminSource: true } });
      if (!row || isAdminUser(row)) return false;
      // An address in ADMIN_USERS is an admin wherever it is held, so a row moved onto it would become one.
      if (isAdminEmail(adminUsersConfig(), email)) return false;
      try {
        // One conditional write: only while the row still holds the synthetic provider id (a sign-in that landed since the read replaced it with the
        // real subject, which must stay) and is not an admin and owns no box (a box stays with its row, so a row that has one cannot be pointed at another person's address). The first sign-in under the new
        // address then changes nothing: the address, provider id and unix username are what it would write.
        const r = await prisma.user.updateMany({
          where: { id: userId, googleId: { startsWith: SCIM_ID_PREFIX }, role: { not: 'admin' }, instances: { none: {} } },
          data: { googleEmail: email, googleId: `${SCIM_ID_PREFIX}${email}`, unixUsername },
        });
        return r.count === 1;
      } catch (err) {
        if ((err as { code?: unknown }).code === 'P2002') return false;
        throw err;
      }
    },
    linked: userId => prisma.user.findMany({ where: { OR: [{ suspendedReason: linkedReason(userId) }, { suspendedReason: { startsWith: `${linkedReason(userId)}; ` } }] }, select }),
    log: line => console.log(line),
  };
}
