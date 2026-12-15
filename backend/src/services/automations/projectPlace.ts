/**
 * Where an automation lives, under automations-rework-enabled: the project
 * it belongs to (Automation.userProjectId, or none) and where the notes its runs share are kept, said as a choice
 * rather than a space name: its project's Project files, the owner's My files, or only on the box. A create or PATCH
 * may carry `userProjectId` (a project of the owner's, not archived, or null) and `notes`; both resolve here into
 * what the row stores, `userProjectId` and `spaceName`, before the route's own checks of a space run.
 */
import { prisma } from '../../db';
import { ownedProject } from '../projectAccess';
import { ensureMyFiles, ensureProjectFiles, myFilesSpaceName } from '../projectFiles';

export type NotesPlace = 'project' | 'mine' | 'box';
/** What the page says of a row's notes: the three choices, or a space picked before the rework. */
export type NotesView = NotesPlace | 'space';

export const NOTES_PLACES: readonly NotesPlace[] = ['project', 'mine', 'box'];

/** Pure: the notes choice a create defaults to, given its project. */
export function defaultNotes(userProjectId: string | null): NotesPlace {
  return userProjectId ? 'project' : 'mine';
}

/** Pure: what the page says of a row's notes, from its space and the two the choice could have made. */
export function notesView(i: { spaceName: string | null; projectFiles: string | null; myFiles: string | null }): NotesView {
  if (!i.spaceName) return 'box';
  if (i.projectFiles && i.spaceName === i.projectFiles) return 'project';
  if (i.myFiles && i.spaceName === i.myFiles) return 'mine';
  return 'space';
}

export type PlaceResult =
  | { ok: true; userProjectId?: string | null; spaceName?: string | null }
  | { ok: false; status: number; error: string; code: string };

/**
 * The project and notes a request asks for, resolved: `userProjectId` checked as one the person is an editor or an
 * owner of (services/projectAccess.ts), `notes` made into the
 * space it means (Project files or My files, made now if the person has none yet). `current` is the row's project
 * for a PATCH that names only `notes`. Absent fields stay absent.
 */
export async function resolvePlace(userId: string, body: Record<string, unknown>, current: { userProjectId: string | null } | null): Promise<PlaceResult> {
  const out: { userProjectId?: string | null; spaceName?: string | null } = {};
  if (body.userProjectId !== undefined) {
    if (body.userProjectId !== null && typeof body.userProjectId !== 'string') return { ok: false, status: 400, error: 'userProjectId must be a project id or null', code: 'bad_project' };
    if (typeof body.userProjectId === 'string') {
      const reach = await ownedProject(userId, body.userProjectId, 'editor');
      if (!reach.ok || reach.project.archivedAt) {
        return { ok: false, status: 400, error: reach.ok || reach.status === 404 ? "That project isn't one of yours" : "Only a project's editors and owners can put automations in it", code: 'bad_project' };
      }
    }
    out.userProjectId = body.userProjectId as string | null;
  }
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string' || !(NOTES_PLACES as readonly string[]).includes(body.notes)) {
      return { ok: false, status: 400, error: 'notes is project, mine or box', code: 'bad_notes' };
    }
    const notes = body.notes as NotesPlace;
    if (notes === 'box') out.spaceName = null;
    else if (notes === 'mine') {
      // The notes mirror grants the space to the automation's box, so My files only while its owner has it on their
      // boxes (User.myFilesOnBoxes, the opt-out; Devin, #2353).
      const prefs = await prisma.user.findUnique({ where: { id: userId }, select: { myFilesOnBoxes: true } });
      if (prefs?.myFilesOnBoxes === false) {
        return { ok: false, status: 409, error: "My files isn't on your boxes (Settings › My files); keep the notes in Project files or only on the box", code: 'my_files_off_boxes' };
      }
      const mine = await ensureMyFiles(userId);
      if (!mine) return { ok: false, status: 400, error: "Your My files couldn't be made", code: 'no_my_files' };
      out.spaceName = mine.space.name;
    } else {
      const projectId = out.userProjectId !== undefined ? out.userProjectId : current?.userProjectId ?? null;
      if (!projectId) return { ok: false, status: 400, error: 'Project files need the automation to have a project', code: 'no_project' };
      const files = await ensureProjectFiles(projectId, userId);
      if (!files) return { ok: false, status: 400, error: "That project's files couldn't be made", code: 'no_project_files' };
      out.spaceName = files.name;
    }
  }
  return { ok: true, ...out };
}

// A list of automations reads each owner's My files name once, not once per automation (Devin, #2353).
const MY_FILES_TTL_MS = 60_000;
const myFilesNames = new Map<string, { name: string | null; at: number }>();
async function myFilesNameCached(userId: string, now = Date.now()): Promise<string | null> {
  const hit = myFilesNames.get(userId);
  if (hit && now - hit.at < MY_FILES_TTL_MS) return hit.name;
  const name = await myFilesSpaceName(userId);
  myFilesNames.set(userId, { name, at: now });
  return name;
}

/** The view's project and notes for a row: its project's name, and which choice its notes are (notesView). */
export async function placeView(a: { userId: string; userProjectId: string | null; spaceName: string | null }): Promise<{ userProjectId: string | null; userProjectName: string | null; notes: NotesView }> {
  const project = a.userProjectId
    ? await prisma.userProject.findUnique({ where: { id: a.userProjectId }, select: { name: true, filesSpace: { select: { name: true, deletedAt: true } } } })
    : null;
  const projectFiles = project?.filesSpace && !project.filesSpace.deletedAt ? project.filesSpace.name : null;
  const myFiles = a.spaceName ? await myFilesNameCached(a.userId) : null;
  return { userProjectId: a.userProjectId, userProjectName: project?.name ?? null, notes: notesView({ spaceName: a.spaceName, projectFiles, myFiles }) };
}

/**
 * placeView for whoever is looking. Its owner, and a member of its project (a team project's automations are shared
 * with its members), is told the project, by name or id, and which space the notes are; a sharee sees the notes as a
 * named space or only on the box (Devin, #2353).
 */
export async function placeViewFor(a: { userId: string; userProjectId: string | null; spaceName: string | null }, viewerId: string): ReturnType<typeof placeView> {
  if (a.userId === viewerId) return placeView(a);
  if (a.userProjectId && (await ownedProject(viewerId, a.userProjectId, 'viewer')).ok) return placeView(a);
  return { userProjectId: null, userProjectName: null, notes: a.spaceName ? 'space' : 'box' };
}

/**
 * Why `userId` can't run an automation in `userProjectId` (team projects T9-5):
 * it runs as its creator, so only while they're a member of the project it's
 * in. Null when they are, or when it's in no project. Leaving or being removed
 * pauses their automations there (`runner_left`, services/projectMembers.ts
 * rehomeLeaver); this keeps a resume, an edit or a run by hand from starting
 * one again until they rejoin or move it to a project of theirs. The scheduler
 * asks it for every run too (scheduler.ts admitInputs).
 */
export async function runnerOutside(
  userId: string, userProjectId: string | null, db: Parameters<typeof ownedProject>[3] = prisma,
): Promise<{ status: 409; error: string; code: 'runner_left' } | null> {
  if (!userProjectId) return null;
  const reach = await ownedProject(userId, userProjectId, 'viewer', db);
  if (reach.ok) return null;
  return {
    status: 409, code: 'runner_left',
    error: "You're no longer a member of this automation's project. Rejoin it, or move the automation to one of your projects, to run it.",
  };
}
