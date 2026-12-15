/**
 * Which CLI credential may stop, change or remove a box, or what runs on it
 * (routes/cliLifecycle.ts). A person's sign-in may, on any of their boxes. A
 * box's own credential (an agent on a box) may only on a box it created: a box
 * made with a box's credentials records that box as its parent
 * (Instance.parentInstanceId), so an agent can stop, resize or remove the box
 * it made for an ask, and
 * archive what is on it. It may not on its own box, whose parent is whatever
 * made it, nor on any other box of its owner's.
 */
import type { CliCredential } from './cliApi';

/**
 * targetParent: the target box's Instance.parentInstanceId, null for a box no
 * box made, undefined when the owner has no such box.
 */
export function boxCredentialMayChange(credential: CliCredential, targetParent: string | null | undefined): boolean {
  if (credential.kind !== 'box') return true;
  return credential.boxId !== null && targetParent === credential.boxId;
}
