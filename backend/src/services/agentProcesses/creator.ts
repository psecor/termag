/**
 * Whether a process can still run as its creator (T9-6; decisions.md, "A team
 * process runs as its creator until service accounts (B2)"). Every step runs
 * on the creator's box with their tokens, with no runner and no takeover, so a
 * creator who left the process's project, or for whom agent-processes-enabled
 * is off, stops it: the process suspends (processes.ts `stepBlocker`, `inspectCreator`) and
 * its owners decide, through Needs-you.
 *
 * Needs-you (userTasks.ts) raises the owners' `creator_unavailable` item from
 * this same check, so the item and the suspension agree.
 */
import type { SpaceRole } from '../spaces/spaceAccess';

export type CreatorProblem = 'left_project' | 'flag_off';

export interface CreatorDeps {
  /** The person's role in a project (services/projectAccess.ts `roleOf`), or null when they aren't a member. */
  roleIn(userId: string, projectId: string): Promise<SpaceRole | null>;
  /** agent-processes-enabled for the person (`user` context); null when the flag source couldn't answer, which is not an off. */
  enabled(userId: string): Promise<boolean | null>;
}

/** Why the process can't run as its creator now, or null when it can. */
export async function creatorProblem(deps: CreatorDeps, p: { createdById: string; userProjectId: string }): Promise<CreatorProblem | null> {
  if (!(await deps.roleIn(p.createdById, p.userProjectId))) return 'left_project';
  if ((await deps.enabled(p.createdById)) === false) return 'flag_off';
  return null;
}

/** The reason a person reads, on the refusal and on the suspension's record. */
export function creatorProblemText(problem: CreatorProblem, creator: string): string {
  return problem === 'left_project'
    ? `${creator} is no longer a member of the project. The process runs as its creator, so it can't run until they rejoin, or someone makes their own copy of it`
    : `Agent processes are off for ${creator}. The process runs as its creator, so its steps can't run until it's on for them again`;
}
