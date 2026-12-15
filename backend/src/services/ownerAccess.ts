/** What a suspended person is told at sign-in and by the CLI. */
export const SUSPENDED_MESSAGE = 'Your termag access is suspended';
/** What a refused box token's owner is told: the gateways' refusal. */
export const OWNER_SUSPENDED_MESSAGE = "This box's owner's termag access is suspended, so the box token is refused";

/**
 * Why a user's access is refused now, or null when it stands: an admin
 * suspended them (`suspendedAt`, services/suspension.ts). The one
 * check every box-token caller (routes/agentTokens.ts) shares; sign-in, web
 * sessions and device sign-ins read the same mark.
 */
export function ownerRefusal(user: { suspendedAt?: Date | null }): string | null {
  return user.suspendedAt ? OWNER_SUSPENDED_MESSAGE : null;
}
