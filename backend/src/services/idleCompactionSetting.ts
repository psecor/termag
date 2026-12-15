// Idle compaction's per-person setting: whether termag
// compacts this person's long Claude chats once they have sat idle long enough
// that the next message would otherwise rewrite a cold prompt cache.
//
// chat-idle-compaction-enabled is the kill switch: off, the setting is out of
// /auth/me, a write is refused, and nothing is compacted for this person. On,
// the person's own choice (User.idleCompaction) decides, and while they haven't
// chosen, chat-idle-compaction-default does.
//
// Both are read with no surface (withoutSurface), wherever they're read: the
// sweep reads them outside any request, so a rule on a request's surface would
// make Settings and the sweep disagree (Devin, #2351).
import { boolVariation } from './featureFlags';
import { withoutSurface } from './requestSurface';
import type { FlagUser } from './featureFlags';

export const IDLE_COMPACTION_FLAG = 'chat-idle-compaction-enabled';
export const IDLE_COMPACTION_DEFAULT_FLAG = 'chat-idle-compaction-default';
export const IDLE_COMPACTION_FULL_ACCESS_FLAG = 'chat-idle-compaction-full-access-enabled';

type SettingUser = FlagUser & { idleCompaction?: boolean | null };

/** Whether this person has the setting at all (the kill switch). */
export const idleCompactionAvailable = (user: FlagUser): Promise<boolean> =>
  withoutSurface(() => boolVariation(IDLE_COMPACTION_FLAG, user, false));

/** The setting's value: what they chose, else the default flag. Doesn't check the kill switch. */
export async function idleCompactionChosen(user: SettingUser): Promise<boolean> {
  if (typeof user.idleCompaction === 'boolean') return user.idleCompaction;
  return withoutSurface(() => boolVariation(IDLE_COMPACTION_DEFAULT_FLAG, user, false));
}

/** Whether this person's idle chats are compacted: the setting exists and is on. */
export async function idleCompactionOn(user: SettingUser): Promise<boolean> {
  return (await idleCompactionAvailable(user)) && idleCompactionChosen(user);
}

/**
 * Whether this person's Full access chats may be idle-compacted too, as bypassPermissions with nobody watching
 * (a trust call, made 11-24). Off, the sweep refuses them, as
 * before. Settings reads it to say whether Full access chats are left out.
 */
export const idleCompactionFullAccess = (user: FlagUser): Promise<boolean> =>
  withoutSurface(() => boolVariation(IDLE_COMPACTION_FULL_ACCESS_FLAG, user, false));
