/**
 * Which KMS key a new box's root volume is encrypted with: the box
 * key BOX_ROOT_VOLUME_KMS_KEY_ID names (terraform box_ebs_kms.tf, shared with
 * a security scanner so it scans box snapshots without copying them) while the boolean flag
 * `box-root-volume-cmk-enabled` is on for the launch, else the account's
 * default EBS key (aws/ebs), as before.
 *
 * Read per launch: for the owner when a person's box launches (their own row,
 * keyed as box-image and box-default-size key them, flagIdentity's rule, so a
 * target on them is a real test box; with no request surface, so a surface
 * rule never applies), and for
 * the warm pool's fixed context (POOL_FLAG_CONTEXT) when a warm-pool or
 * environment-pool box launches, so the pools switch on their own rule only
 * after owner-targeted boxes look right. Off, unset, the flag source absent or an
 * evaluation error: aws/ebs. Without BOX_ROOT_VOLUME_KMS_KEY_ID the flag is
 * not read at all.
 *
 * Turning it off changes new launches only. A volume keeps the key it was
 * created with, so boxes launched with the box key keep needing it to start.
 * Not part of the pool spec hash: turning it on does not roll the pool; warm
 * boxes take it from their next relaunch.
 */
import { boolVariation, boolVariationForContext } from './featureFlags';
import { POOL_FLAG_CONTEXT } from './poolLdContext';
import { withoutSurface } from './requestSurface';
import { prisma } from '../db';

export const BOX_ROOT_VOLUME_CMK_FLAG = 'box-root-volume-cmk-enabled' as const;

/** The owner's row as their flag user context needs it; null when it cannot be read. */
export type OwnerLookup = (userId: string) => Promise<{
  id: string; googleEmail: string; displayName: string; unixUsername: string; defaultAgentProvider: string;
  earlyAccess?: readonly string[] | null; earlyAccessOff?: readonly string[] | null;
} | null>;

/**
 * A Claude-runner auto-user still on its `claude:<accountId>` placeholder is
 * flagged under that id, as claudeRunnerOwner.flagIdentity keys box-image and
 * box-default-size for it (routes/claudeRunner.ts), so one target reaches all
 * three. Inlined rather than imported: that module loads the Slack app, which
 * the launch path has no use for. boxRootVolumeKms.test.ts holds the two together.
 */
export const AUTO_USER_ID_PREFIX = 'claude:';
export function ownerFlagKey<T extends { id: string; googleId?: string | null }>(row: T): T {
  return row.googleId && row.googleId.startsWith(AUTO_USER_ID_PREFIX) ? { ...row, id: row.googleId } : row;
}

const ownerRow: OwnerLookup = async id => {
  const row = await prisma.user.findUnique({
    where: { id },
    select: { id: true, googleId: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  });
  return row ? ownerFlagKey(row) : null;
};

/**
 * The key to name on the root volume a launch starting now creates, or
 * undefined for the account default. `ownerId` is the box's owner; null for a
 * pool box, which has none when it launches.
 */
export async function rootVolumeKmsKeyFor(
  keyId: string | undefined,
  ownerId: string | null,
  deps: {
    owner: OwnerLookup;
    forUser: (user: NonNullable<Awaited<ReturnType<OwnerLookup>>>) => Promise<boolean>;
    forPool: () => Promise<boolean>;
  } = {
    owner: ownerRow,
    forUser: user => withoutSurface(() => boolVariation(BOX_ROOT_VOLUME_CMK_FLAG, user, false)),
    forPool: () => boolVariationForContext(BOX_ROOT_VOLUME_CMK_FLAG, POOL_FLAG_CONTEXT, false),
  },
): Promise<string | undefined> {
  if (!keyId) return undefined;
  let on: boolean;
  if (ownerId) {
    // An unreadable row is off: no owner context, no targeting to match.
    const user = await deps.owner(ownerId).catch(() => null);
    on = user ? await deps.forUser(user) : false;
  } else {
    on = await deps.forPool();
  }
  return on ? keyId : undefined;
}
