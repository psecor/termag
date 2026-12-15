/**
 * What Slack calls a linked space, and how a name typed in Slack finds one.
 *
 * Spaces stay the mechanism: a channel links to a space. But everything a
 * person reads in Slack names the space's *project*, the `UserProject` whose
 * Project files (`filesSpaceId`) it is: "linked to Ana's *payments* project".
 * A team space, which no project has as its files, reads "the *<name>*
 * space", the one place Slack says space. One helper, `slackTargetWords`,
 * gives every Slack string its noun, so the surfaces never drift apart.
 *
 * `resolveLinkTarget` turns what follows `/t link` into a space:
 *   1. `<name>`: the caller's own project of that name (case-insensitive);
 *   2. `<owner>/<name>`: that owner's project (`<owner>` is a termag username);
 *   3. a space's name, when no project matched;
 *   4. else not found, and the caller gets the picker (`linkChoices`), never a guess.
 * The link service's own checks (owner of the space, the channel) run on the
 * space it resolves to, unchanged.
 *
 * Project words need the Unify UX data: a project only has Project files where
 * project-files-enabled made them. For anyone else no project has files, so
 * everything reads as a space, as before (R20).
 */
import { prisma } from '../../db';

export interface TargetWords {
  kind: 'project' | 'space';
  /** The project's name, or the team space's. */
  name: string;
  /** The space underneath. */
  spaceName: string;
  /** A project's owner: termag user id, display name and username. */
  ownerUserId?: string;
  ownerName?: string;
  ownerUsername?: string;
  /** A team project's owners (T9): it is "yours" to each of them, as to its creator. */
  owners?: string[];
  /** A team project's owners' own names for it (their member rows), by user id: what `projectByName` finds it by for each. */
  ownerNames?: Record<string, string>;
}

/** A project that has Project files, from the space's side. */
export interface FilesProject {
  name: string;
  userId: string;
  ownerName: string;
  ownerUsername: string;
  /** A team project's owner members; absent for a personal project. */
  owners?: string[];
  /** Their own names for it, by user id (TargetWords.ownerNames). */
  ownerNames?: Record<string, string>;
}

/**
 * Whether a project is `userId`'s to call their own: a team project's owners'
 * (its creator only while they're one), else its creator's.
 */
const isYours = (p: { userId?: string; ownerUserId?: string; owners?: string[] }, userId: string | undefined): boolean =>
  userId !== undefined && (p.owners ? p.owners.includes(userId) : (p.userId ?? p.ownerUserId) === userId);

/** The name `userId` knows a project by: their own member row's when they have one, else the project's. */
const nameFor = (p: { name: string; ownerNames?: Record<string, string> }, userId: string | undefined): string =>
  (userId !== undefined ? p.ownerNames?.[userId] : undefined) ?? p.name;

export interface TargetStore {
  /** The projects whose Project files these spaces are, by space id. */
  projectsOfSpaces(spaceIds: string[]): Promise<Map<string, FilesProject>>;
  /** A person's project by name (case-insensitive), their name for it (a team project's member row): its id and its Project files' space name, if any. */
  projectByName(userId: string, name: string): Promise<{ id: string; filesSpaceName: string | null; archived: boolean } | null>;
  /** A termag user by username (case-insensitive). */
  userByUsername(username: string): Promise<{ id: string } | null>;
  /** A space's id by name, when it exists. */
  spaceIdByName(name: string): Promise<string | null>;
  /** Whether the person is a member of the space (any role). */
  inSpace(userId: string, spaceName: string): Promise<boolean>;
  /**
   * Makes the caller's project its Project files when it has none yet (spec 08's
   * ensureProjectFiles), only where project-files-enabled is on for them; the
   * space's name, or null.
   */
  ensureFiles(userProjectId: string, userId: string): Promise<string | null>;
}

/** The words for a space: its project's, else the team space's. */
export async function slackTargetWords(store: Pick<TargetStore, 'projectsOfSpaces'>, space: { id: string; name: string }): Promise<TargetWords> {
  const project = (await store.projectsOfSpaces([space.id])).get(space.id);
  return project ? projectWords(space.name, project) : spaceWords(space.name);
}

export function spaceWords(spaceName: string): TargetWords {
  return { kind: 'space', name: spaceName, spaceName };
}

function projectWords(spaceName: string, p: FilesProject): TargetWords {
  return {
    kind: 'project', name: p.name, spaceName, ownerUserId: p.userId, ownerName: p.ownerName, ownerUsername: p.ownerUsername,
    ...(p.owners && { owners: p.owners }), ...(p.ownerNames && { ownerNames: p.ownerNames }),
  };
}

/**
 * Slack's mrkdwn escapes (&, <, >), for names people choose: a project called
 * `<!channel>` must not mention the channel, nor `<https://…|x>` make a link.
 */
export function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** "Ana's *payments* project", or "the *design* space". */
export function targetPhrase(w: TargetWords): string {
  return w.kind === 'project'
    ? `${slackEscape(w.ownerName ?? 'its owner')}'s *${slackEscape(w.name)}* project`
    : `the *${slackEscape(w.name)}* space`;
}

/** The phrase at the start of a sentence. */
export function TargetPhrase(w: TargetWords): string {
  const p = targetPhrase(w);
  return p.charAt(0).toUpperCase() + p.slice(1);
}

/** Whose members can use termag in a linked channel: "the *payments* project's files", or "the *design* space". */
export function membersPhrase(w: TargetWords): string {
  return w.kind === 'project' ? `the *${slackEscape(w.name)}* project's files` : `the *${slackEscape(w.name)}* space`;
}

/** Who can use termag in a linked channel, with no role names (§18.3). */
export function whoCanUse(w: TargetWords): string {
  return `Members of ${membersPhrase(w)} can use termag here.`;
}

/**
 * What to type after `/t link` for this target: your own name for your own
 * project (a team project's owner's is their member row's), `owner/name` for
 * another's (the creator's name for it), a space's name.
 */
export function linkArgument(w: TargetWords, actorUserId?: string): string {
  if (w.kind === 'space') return w.spaceName;
  const yours = isYours(w, actorUserId) || !w.ownerUsername;
  // `owner/name` finds a team project only through its creator's member row: once they're no owner, its space names it.
  if (!yours && w.owners && !w.owners.includes(w.ownerUserId ?? '')) return w.spaceName;
  const name = nameFor(w, yours ? actorUserId : w.ownerUserId);
  // `/t link` takes one word, and a `/` means owner/project: a project whose name has either is named by its files' space.
  if (/[\s/]/.test(name)) return w.spaceName;
  return yours ? name : `${w.ownerUsername}/${name}`;
}

export type ResolvedTarget = { kind: 'resolved'; spaceName: string } | { kind: 'not_found'; asked: string };

/** What follows `/t link`, as a space name (1–3 above), or not found (the picker). */
export async function resolveLinkTarget(store: TargetStore, callerUserId: string, text: string): Promise<ResolvedTarget> {
  const asked = text.trim();
  const slash = asked.indexOf('/');
  if (slash > 0) {
    // 2: another owner's (or your own, spelled out). Their files must exist: only they can make them here (a team
    // project's member names it as their own, 1 below, where ensureFiles checks their role).
    const owner = await store.userByUsername(asked.slice(0, slash));
    const project = owner ? await store.projectByName(owner.id, asked.slice(slash + 1)) : null;
    // An archived project takes no new links, and gets no Project files made for it.
    if (project?.archived) return { kind: 'not_found', asked };
    // Only Project files the caller is in: anyone else's would be refused naming that space (link.ts checkOwner).
    if (project?.filesSpaceName) {
      return await store.inSpace(callerUserId, project.filesSpaceName) ? { kind: 'resolved', spaceName: project.filesSpaceName } : { kind: 'not_found', asked };
    }
    if (project && owner!.id === callerUserId) {
      const made = await store.ensureFiles(project.id, callerUserId);
      if (made) return { kind: 'resolved', spaceName: made };
    }
    return { kind: 'not_found', asked };
  }
  // 1: your own project.
  const own = asked ? await store.projectByName(callerUserId, asked) : null;
  if (own?.archived) return { kind: 'not_found', asked };
  if (own?.filesSpaceName) return { kind: 'resolved', spaceName: own.filesSpaceName };
  if (own) {
    // Your project, but no files can be made for it: the picker, never another space that happens to share its name.
    const made = await store.ensureFiles(own.id, callerUserId);
    return made ? { kind: 'resolved', spaceName: made } : { kind: 'not_found', asked };
  }
  // 3: a space by name (team spaces, and any space you know by its name).
  const spaceName = asked.toLowerCase();
  if (spaceName && await store.spaceIdByName(spaceName)) return { kind: 'resolved', spaceName };
  return { kind: 'not_found', asked };
}

export interface LinkChoice {
  /** The space to link to. */
  spaceName: string;
  /** What the picker shows: the project's name (with its owner's when not yours), or the space's. */
  label: string;
}

/**
 * The picker (§18.2, §18.10): the spaces the caller can link channels to,
 * grouped into their projects, then **Other spaces** (team spaces, and
 * anything no project names).
 */
export async function linkChoices(
  store: Pick<TargetStore, 'projectsOfSpaces'>, callerUserId: string, manageable: Array<{ id: string; name: string }>,
): Promise<{ projects: LinkChoice[]; spaces: LinkChoice[] }> {
  const projects = await store.projectsOfSpaces(manageable.map(s => s.id));
  const mine: LinkChoice[] = [];
  const other: LinkChoice[] = [];
  for (const s of manageable) {
    const p = projects.get(s.id);
    if (p) mine.push({ spaceName: s.name, label: isYours(p, callerUserId) ? nameFor(p, callerUserId) : `${p.ownerName}'s ${nameFor(p, p.userId)}` });
    else other.push({ spaceName: s.name, label: s.name });
  }
  const byLabel = (a: LinkChoice, b: LinkChoice) => a.label.localeCompare(b.label);
  return { projects: mine.sort(byLabel), spaces: other.sort(byLabel) };
}

/** Slack's static_select options for `linkChoices`: projects first, then Other spaces (Slack allows 100 per select). */
export function linkChoiceOptions(choices: { projects: LinkChoice[]; spaces: LinkChoice[] }) {
  const option = (c: LinkChoice) => ({ text: { type: 'plain_text', text: c.label.slice(0, 75) }, value: c.spaceName });
  const groups = [
    { label: { type: 'plain_text', text: 'Projects' }, options: choices.projects.slice(0, 100).map(option) },
    { label: { type: 'plain_text', text: 'Other spaces' }, options: choices.spaces.slice(0, 100 - Math.min(100, choices.projects.length)).map(option) },
  ].filter(g => g.options.length > 0);
  return groups;
}

/** The production store. */
export const prismaTargetStore: TargetStore = {
  async projectsOfSpaces(spaceIds) {
    if (!spaceIds.length) return new Map();
    const rows = await prisma.userProject.findMany({
      where: { filesSpaceId: { in: spaceIds } },
      select: {
        filesSpaceId: true, name: true, userId: true, teamAt: true, user: { select: { displayName: true, unixUsername: true } },
        members: { where: { role: 'owner' }, select: { userId: true, name: true } },
      },
    });
    return new Map(rows.map(r => [r.filesSpaceId!, {
      name: r.name, userId: r.userId, ownerName: r.user.displayName, ownerUsername: r.user.unixUsername,
      ...(r.teamAt && { owners: r.members.map(m => m.userId), ownerNames: Object.fromEntries(r.members.map(m => [m.userId, m.name])) }),
    }]));
  },
  async projectByName(userId, name) {
    const nameKey = name.trim().toLowerCase();
    const select = { id: true, archivedAt: true, filesSpace: { select: { name: true, deletedAt: true } } } as const;
    // Their name for it: a member row's (a team project's, theirs included), else a project with no rows yet.
    const member = await prisma.userProjectMember.findUnique({ where: { userId_nameKey: { userId, nameKey } }, select: { userProject: { select } } });
    const row = member?.userProject
      ?? await prisma.userProject.findFirst({ where: { userId, nameKey, members: { none: {} } }, select });
    if (!row) return null;
    return { id: row.id, filesSpaceName: row.filesSpace && !row.filesSpace.deletedAt ? row.filesSpace.name : null, archived: row.archivedAt !== null };
  },
  async userByUsername(username) {
    return prisma.user.findFirst({ where: { unixUsername: { equals: username, mode: 'insensitive' } }, select: { id: true } });
  },
  async spaceIdByName(name) {
    return (await prisma.space.findFirst({ where: { name, deletedAt: null }, select: { id: true } }))?.id ?? null;
  },
  async inSpace(userId, spaceName) {
    return await prisma.spaceMember.count({ where: { userId, space: { name: spaceName, deletedAt: null } } }) > 0;
  },
  async ensureFiles(userProjectId, userId) {
    // Loaded when needed: projectFiles.ts brings the grants and the flag source with it.
    const [{ ensureProjectFiles, projectFilesEnabled }, { prismaSpaceStore }] = await Promise.all([import('../projectFiles'), import('../spaces/spaceStorePrisma')]);
    const user = await prismaSpaceStore.ldUser(userId);
    if (!user || !await projectFilesEnabled(user)) return null;
    return (await ensureProjectFiles(userProjectId, userId))?.name ?? null;
  },
};
