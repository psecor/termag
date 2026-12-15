import { CHAT_CODEX_CAPABILITY, CHAT_CODEX_FULL_POLICY_CAPABILITY } from './chatRunner';
import { TRUSTED_MODE, type ChatTrust } from './chatTrust';

export const CHAT_CODEX_MIGRATION_FLAG = 'chat-codex-migration-enabled';

/** Eligibility for a new Codex migration. Existing engine selections keep their own launch policy. */
export function codexRolloutFullAllowed(target: {
  agentCapabilities: readonly string[];
  engine: string | null;
  permissionMode: string;
  trust: ChatTrust;
  isOwner: boolean;
  ask: object | null;
  automationProject?: boolean;
  fromEnvironment?: boolean;
}, surface: { unattended: boolean; agentWritten: boolean; review: boolean }): boolean {
  return target.isOwner && !target.ask && !target.automationProject && !target.fromEnvironment
    && !surface.unattended && !surface.agentWritten && !surface.review
    && (target.engine === 'claude' || target.engine === 'codex')
    && target.trust.trusted && !target.trust.sessionReadOnly && target.permissionMode === TRUSTED_MODE
    && target.agentCapabilities.includes(CHAT_CODEX_CAPABILITY)
    && target.agentCapabilities.includes(CHAT_CODEX_FULL_POLICY_CAPABILITY);
}
