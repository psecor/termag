// Invites to someone else's project (ProjectShare, backend routes/sharing.ts), as the chat's sidebar shows them
// (pages/chat/ShareInvites.tsx): who shared what, and what accepting gives. Lab's Invites section
// (components/ProjectControl.tsx) is the same list; either place may answer an invite.
import type { ProjectInvite } from '../types';

/** "Mitchell Suzuki shared FD-Peer-Reviews with you": the inviter by name, else their username. */
export function inviteLine(invite: Pick<ProjectInvite, 'projectName' | 'inviterName' | 'inviterUsername'>): string {
  const who = invite.inviterName?.trim() || invite.inviterUsername?.trim() || 'Someone';
  return `${who} shared ${invite.projectName} with you`;
}

/** What accepting gives, said before it is given: a share reaches the owner's box as the owner (docs/agents/domain-model.md). */
export const INVITE_NOTE = 'Accept to use its sessions. They run on their box, as them.';

/** The refusal's code while box-sharing-enabled is off for the invitee (backend services/boxSharingFlag.ts). */
const SHARING_DISABLED = 'sharing_disabled';

/** Why an Accept or Decline failed, in a sentence: the backend's own words, else the fallback. */
export function inviteErrorText(err: unknown, action: 'accept' | 'decline'): string {
  const data = (err as { response?: { status?: number; data?: { error?: unknown; code?: unknown } } })?.response;
  if (data?.data?.code === SHARING_DISABLED) return "Sharing isn't on for you yet, so this invite can't be accepted.";
  if (data?.status === 404) return 'That invite is gone: it was answered or withdrawn.';
  const msg = data?.data?.error;
  if (typeof msg === 'string' && msg.trim()) return msg;
  return action === 'accept' ? "Couldn't accept the invite" : "Couldn't decline the invite";
}

/** The list without one answered invite, so its row goes at once while the next read confirms it. */
export function withoutInvite(invites: readonly ProjectInvite[], id: string): ProjectInvite[] {
  return invites.filter(i => i.id !== id);
}
