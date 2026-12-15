/**
 * `codex-pane-thread-resume-enabled` (docs/agents/gotchas.md, status-codex-bridge):
 * whether the orchestrator asks a box to take a native Codex pane's own
 * thread back up (`resumeThread` on codex-session-start, from reconstruction,
 * a workstream rename, or a resume with no id) and relaunches a pane whose
 * Codex client is a dead `--remote` client (`codexOrphan`). Read for the pane's
 * owner and box. Off, and whenever the flag source can't answer, panes behave as
 * before: a relaunch starts a fresh conversation and a pane with Codex in the
 * foreground is left alone. The box-side fixes (readiness, exits, strays,
 * the `-a` resume line) need no flag: they reach a box with its agent's restart.
 */
import { boolVariation } from './featureFlags';
import { prisma } from '../db';

export const CODEX_PANE_THREAD_FLAG = 'codex-pane-thread-resume-enabled' as const;

export async function codexPaneThreadResumeOn(userId: string, instanceId: string | null): Promise<boolean> {
  try {
    const [user, box] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, googleEmail: true, displayName: true, unixUsername: true } }),
      instanceId ? prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null,
    ]);
    if (!user) return false;
    return await boolVariation(
      CODEX_PANE_THREAD_FLAG,
      { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' },
      false,
      box ? { id: box.id, name: box.name, kind: box.kind } : null,
    );
  } catch {
    return false;
  }
}
