/**
 * Space memory in a native Codex pane, behind
 * `codex-pane-space-memory-enabled`: every `codex-session-start` goes out with `spaceMemory: true` when the flag is
 * on for the project's owner and box, and without it otherwise. The box (agent/codex-resource-env.js) turns the field
 * into the bridge's TERMAG_PANE_SPACE_MEMORY=1, and the bridge (agent/codex-pane-memory.js) loads nothing without it.
 * The field goes only to an agent whose hello announces CODEX_PANE_MEMORY_CAPABILITY (agent/codex-pane-memory.js),
 * as an agent/ change must; an older agent gets the payload as before, and an older orchestrator
 * never sends the field: either way the pane loads nothing.
 *
 * Applied in sendForProject (agentRegistry.ts), so each place that starts a Codex pane gets it without a change of
 * its own.
 */
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import { projectAgentCapabilities } from './agentRegistry';
import type { FlagBox, FlagUser } from './featureFlags';

export const CODEX_PANE_MEMORY_FLAG = 'codex-pane-space-memory-enabled' as const;
export const CODEX_PANE_MEMORY_CAPABILITY = 'codex-pane-memory-v1' as const;

export interface CodexPaneMemoryDeps {
  /** What the agent serving the project announced in its hello (agentRegistry projectAgentCapabilities). */
  capabilities(host: { userId: string; instanceId: string | null }): readonly string[];
  /** The flag for the project's owner and box; false when either can't be read. */
  flagOn(host: { userId: string; instanceId: string | null }): Promise<boolean>;
}

const USER_FIELDS = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

export const defaultCodexPaneMemoryDeps: CodexPaneMemoryDeps = {
  capabilities: (host) => projectAgentCapabilities(host),
  async flagOn({ userId, instanceId }) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: USER_FIELDS }) as FlagUser | null;
    if (!user) return false;
    const box = instanceId
      ? await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) as FlagBox | null
      : null;
    return boolVariation(CODEX_PANE_MEMORY_FLAG, user, false, box);
  },
};

/**
 * A codex-session-start payload with `spaceMemory: true` when the project's agent announces the capability and the
 * flag is on; any `spaceMemory` it had is dropped otherwise. The flag is not read for an agent without the capability.
 */
export async function withCodexPaneMemory<T extends Record<string, unknown>>(
  host: { userId: string; instanceId: string | null },
  payload: T,
  deps: CodexPaneMemoryDeps = defaultCodexPaneMemoryDeps,
): Promise<Record<string, unknown>> {
  const { spaceMemory: _ignored, ...rest } = payload;
  let on = false;
  if (!deps.capabilities(host).includes(CODEX_PANE_MEMORY_CAPABILITY)) return rest;
  try { on = await deps.flagOn(host); } catch (err) {
    console.warn(`[CODEX] pane space memory: flag not read, the pane loads none: ${(err as Error).message}`);
  }
  return on ? { ...rest, spaceMemory: true } : rest;
}
