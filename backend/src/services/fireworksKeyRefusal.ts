// Why the gateway would refuse a box owner's Fireworks calls, read before a
// chat turn starts on Fireworks (chatLaunch.ts) or a first message is held
// for a box coming up (routes/chat.ts holdUntilReady). Without it the turn
// starts, every call gets the gateway's 403, and Claude Code retries it as
// "authentication_failed" until someone stops it.
//
// The decision is the gateway's own (fireworksAuthz.ts decideForOwner): a
// stored key Fireworks rejected or that expired, or none while
// fireworks-own-key-required-enabled is on for the owner and box. The flag is
// read as the gateway reads it (routes/fireworksAuthz.ts keyRequired): the
// owner's row and the box, with no request surface. Anything unreadable (the
// key, the owner, the flag) is no refusal: the gateway still decides, and a
// chat never fails here on a blip.
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import { ADD_KEY_MESSAGE, expiredKeyMessage, REJECTED_KEY_MESSAGE } from './fireworksAuthz';
import { withoutSurface } from './requestSurface';

/** The code a refused send carries, so the chat links its note to Settings (frontend chat/fireworksKey.ts). */
export const FIREWORKS_KEY_CODE = 'fireworks-key';

const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/**
 * The gateway's refusal for this owner on this box (null: none, or unknown), as the person should read it.
 * `storedOnly`: only a stored key's (rejected, expired), which holds on any box; a missing key's depends on the box.
 */
export async function fireworksKeyRefusal(ownerId: string, instanceId: string | null, { storedOnly = false }: { storedOnly?: boolean } = {}): Promise<string | null> {
  try {
    // Loaded here, not at import: fireworksKey subscribes to the credential store when loaded.
    const { ownerKeyState, readFireworksKey } = await import('./fireworksKey');
    const owner = ownerKeyState(await readFireworksKey(ownerId));
    if (owner.state === 'invalid') return owner.reason === 'expired' ? expiredKeyMessage(owner.at) : REJECTED_KEY_MESSAGE;
    if (owner.state === 'valid' || storedOnly) return null;
    const [user, box] = await Promise.all([
      prisma.user.findUnique({ where: { id: ownerId }, select: LD_USER_SELECT }),
      instanceId ? prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null,
    ]);
    if (!user) return null;
    return await withoutSurface(() => boolVariation('fireworks-own-key-required-enabled', user, false, box)) ? ADD_KEY_MESSAGE : null;
  } catch (err) {
    console.warn(`[FIREWORKS-KEY] refusal for user=${ownerId} unreadable; leaving it to the gateway: ${(err as Error).message}`);
    return null;
  }
}
