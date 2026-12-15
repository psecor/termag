// Multiplayer chat's toast, bottom left in the sidebar's region (mock v3.2 screen 6): "Jo removed you" for a
// member, said once per removal for the tab's life, whichever view noticed it. There's no "waiting on your box"
// toast for the owner: a member's message always wakes the box (#2706), and the owner gets the woke push.
import { firstName } from '../../chat/chatPeople';
import type { ChatMembershipEnded } from '../../services/api';
import { addSidebarToast } from './sidebarToastActions';

const said = new Set<string>();
const REMOVED_MS = 10_000;

export function toastRemoved(e: ChatMembershipEnded): void {
  if (e.status !== 'removed' || said.has(`removed|${e.memberId}`)) return;
  said.add(`removed|${e.memberId}`);
  addSidebarToast({ title: `${firstName(e.owner.name)} removed you`, description: e.title ? `from ${e.title}` : 'from a chat' }, { timeout: REMOVED_MS });
}

/** For tests. */
export function resetChatToasts(): void { said.clear(); }
