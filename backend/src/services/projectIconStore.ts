/**
 * Project icons' rows: storing an image
 * (checked by projectIcons.ts), choosing a project's icon, and the candidates
 * its picker offers, each with its image inline as a data: URI. Every read and write is by the
 * caller's id: an icon is its owner's alone, like the project it's on.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { memberOf, ownedProject } from './projectAccess';
import { checkIcon, iconChoiceOf, iconSrc, type IconChoice, type IconChoicePlan, type IconMime } from './projectIcons';
import type { RouteResult } from '../routes/routeResult';

/** An upload no project has shown for this long is deleted at the person's next upload. */
const UPLOAD_KEEP_MS = 24 * 60 * 60 * 1000;

/** What a person may upload: rasters only. An SVG reaches the server only from a repository, through the allowlist. */
export const UPLOAD_MIMES: readonly IconMime[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export type SavedIcon = { ok: true; id: string; mimeType: string } | { ok: false; error: string };

/**
 * Store an image as one of the person's icons: read from a repository (its
 * repoKey and path) or uploaded (repoKey ""). The same image again is the row
 * it already has.
 */
export async function saveIcon(
  userId: string, input: { data: Uint8Array; repoKey?: string; path?: string | null; only?: readonly IconMime[] },
): Promise<SavedIcon> {
  const checked = checkIcon(input.data);
  if (!checked.ok) return checked;
  if (input.only && !input.only.includes(checked.mimeType)) return { ok: false, error: 'Upload a PNG, JPEG, GIF or WebP image' };
  const repoKey = input.repoKey ?? '';
  const row = await prisma.projectIcon.upsert({
    where: { userId_repoKey_sha256: { userId, repoKey, sha256: checked.sha256 } },
    create: { userId, repoKey, path: input.path ?? null, sha256: checked.sha256, mimeType: checked.mimeType, data: checked.data },
    update: {},
    select: { id: true, mimeType: true },
  });
  return { ok: true, id: row.id, mimeType: row.mimeType };
}

/**
 * POST /api/user-projects/icons: an upload, a raster only (the picker sends a 128 × 128 PNG, 64 × 64 if that's over 32 KiB), stored like
 * any icon; the person's older uploads that no project shows are deleted.
 */
export async function saveUpload(userId: string, data: Uint8Array): Promise<SavedIcon> {
  const saved = await saveIcon(userId, { data, only: UPLOAD_MIMES });
  if (!saved.ok) return saved;
  await prisma.projectIcon.deleteMany({
    where: {
      userId, repoKey: '', id: { not: saved.id }, createdAt: { lt: new Date(Date.now() - UPLOAD_KEEP_MS) },
      projects: { none: {} },
      workstreams: { none: {} },
    },
  });
  return saved;
}

export const PROJECT_NOT_FOUND = { error: 'No such project', code: 'user_project_not_found' } as const;

async function changeIcon(
  tx: Prisma.TransactionClient, userId: string, currentId: string | null,
  plan: Extract<IconChoicePlan, { ok: true }>, write: () => Promise<unknown>,
): Promise<RouteResult> {
  const ids = [...new Set([currentId, plan.iconId].filter((id): id is string => !!id))].sort();
  if (ids.length) await tx.$queryRaw`
    SELECT id FROM project_icons WHERE "userId" = ${userId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE
  `;
  if (plan.iconId && !await tx.projectIcon.findFirst({ where: { id: plan.iconId, userId }, select: { id: true } })) {
    return { status: 404, body: { error: 'No such icon', code: 'project_icon_not_found' } };
  }
  await write();
  if (currentId && currentId !== plan.iconId) await tx.projectIcon.deleteMany({
    where: { id: currentId, userId, repoKey: '', projects: { none: {} }, workstreams: { none: {} } },
  });
  return { status: 200, body: { ok: true } };
}

export async function setSessionIcon(userId: string, projectId: string, name: string, plan: Extract<IconChoicePlan, { ok: true }>): Promise<RouteResult> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`
      SELECT w.id FROM workstreams w JOIN projects p ON p.id = w."projectId"
      WHERE w.name = ${name} AND w.archived = false AND p.id = ${projectId} AND p."userId" = ${userId} FOR UPDATE OF w
    `;
    const ws = await tx.workstream.findFirst({
      where: { name, archived: false, project: { id: projectId, userId } }, select: { id: true, iconId: true },
    });
    if (!ws) return { status: 404, body: { error: 'Session not found' } };
    return changeIcon(tx, userId, ws.iconId, plan, () => tx.workstream.update({
      where: { id: ws.id }, data: { iconChoice: plan.iconChoice, iconEmoji: plan.iconEmoji ?? null, iconId: plan.iconId },
    }));
  });
}

/**
 * PUT /api/user-projects/:id/icon: what the project shows. An image must be
 * one of the caller's icons. An upload the project showed before, which no
 * project shows now, is deleted.
 */
export async function setProjectIcon(userId: string, projectId: string, plan: Extract<IconChoicePlan, { ok: true }>): Promise<RouteResult> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM user_projects WHERE id = ${projectId} FOR UPDATE`;
    // An editor's or an owner's (services/projectAccess.ts); the image must still be the caller's own.
    const reach = await ownedProject(userId, projectId, 'editor', tx);
    if (!reach.ok) return { status: reach.status, body: { error: reach.error, code: reach.code } };
    const project = await tx.userProject.findUniqueOrThrow({ where: { id: projectId }, select: { id: true, iconId: true } });
    return changeIcon(tx, userId, project.iconId, plan, () => tx.userProject.update({
      where: { id: project.id }, data: { iconChoice: plan.iconChoice, iconId: plan.iconId, iconEmoji: plan.iconEmoji ?? null },
    }));
  });
}

export interface IconCandidate {
  id: string;
  /** Where it was read from in its repository; null for an upload. */
  path: string | null;
  mimeType: string;
  /** The image, a data: URI (at most 32 KiB of image). */
  src: string;
}

export interface RepoIcons {
  repoKey: string;
  /** The candidate automatic shows for it, if any. */
  detectedId: string | null;
  /** When the repository was last read for icons; null: never. */
  checkedAt: string | null;
  candidates: IconCandidate[];
}

export interface ProjectIconsView {
  emoji?: string;
  choice: IconChoice;
  imageId: string | null;
  /** The image it shows when it's an upload, which no repository offers. */
  upload: IconCandidate | null;
  repos: RepoIcons[];
}

const CANDIDATE_SELECT = { id: true, path: true, mimeType: true, repoKey: true, createdAt: true, data: true } as const;

/** Each repository's stored candidates, its detected one first, then by path. */
export async function repoIcons(userId: string, repos: ReadonlyArray<{ repoKey: string; iconId?: string | null; iconsCheckedAt?: Date | null }>): Promise<RepoIcons[]> {
  const keys = repos.map(r => r.repoKey);
  const rows = keys.length === 0 ? [] : await prisma.projectIcon.findMany({ where: { userId, repoKey: { in: keys } }, select: CANDIDATE_SELECT });
  // A team project's repository row may name another member's candidate (their look stamped it last): the person's
  // own candidate at the same path is the detected one for them.
  const foreign = repos.map(r => r.iconId).filter((id): id is string => !!id && !rows.some(x => x.id === id));
  const pathOf = new Map(foreign.length === 0 ? [] : (await prisma.projectIcon.findMany({ where: { id: { in: foreign } }, select: { id: true, path: true } })).map(x => [x.id, x.path]));
  return repos.map(r => {
    const detected = r.iconId && (rows.find(x => x.id === r.iconId && x.repoKey === r.repoKey)
      ?? rows.find(x => x.repoKey === r.repoKey && x.path !== null && x.path === pathOf.get(r.iconId!)));
    const detectedId = detected ? detected.id : null;
    const mine = rows.filter(x => x.repoKey === r.repoKey)
      .sort((a, b) => Number(b.id === detectedId) - Number(a.id === detectedId) || (a.path ?? '').localeCompare(b.path ?? ''));
    return {
      repoKey: r.repoKey,
      detectedId,
      checkedAt: r.iconsCheckedAt?.toISOString() ?? null,
      candidates: mine.map(x => ({ id: x.id, path: x.path, mimeType: x.mimeType, src: iconSrc(x) })),
    };
  });
}

/** The detected icon each repository has in the person's projects (any of them; they're stamped together). */
export async function storedRepoIcons(userId: string, repoKeys: readonly string[]): Promise<Map<string, string>> {
  const rows = repoKeys.length === 0 ? [] : await prisma.userProjectRepo.findMany({
    where: { repoKey: { in: [...repoKeys] }, userProject: memberOf(userId, 'editor'), iconId: { not: null } }, select: { repoKey: true, iconId: true },
  });
  return new Map(rows.map(r => [r.repoKey, r.iconId as string]));
}

/**
 * A project's repositories, what its picker looks for icons in: an editor's or
 * an owner's, as only they change its icon. The refusal otherwise (404 for a
 * non-member, 403 for a viewer).
 */
export async function projectRepoKeys(userId: string, projectId: string): Promise<{ ok: true; keys: string[] } | { ok: false; status: 403 | 404; body: { error: string; code: string } }> {
  const reach = await ownedProject(userId, projectId, 'editor');
  if (!reach.ok) return { ok: false, status: reach.status, body: { error: reach.error, code: reach.code } };
  const project = await prisma.userProject.findUniqueOrThrow({ where: { id: projectId }, select: { repos: { select: { repoKey: true } } } });
  return { ok: true, keys: project.repos.map(r => r.repoKey) };
}

/** GET /api/user-projects/:id/icons: what its picker offers, and what it shows now; null for a non-member. */
export async function projectIconsFor(userId: string, projectId: string): Promise<ProjectIconsView | null> {
  const project = await prisma.userProject.findFirst({
    where: { AND: [{ id: projectId }, memberOf(userId)] },
    select: {
      iconChoice: true, iconId: true, iconEmoji: true,
      icon: { select: CANDIDATE_SELECT },
      repos: { select: { repoKey: true, iconId: true, iconsCheckedAt: true, position: true }, orderBy: { position: 'asc' } },
    },
  });
  if (!project) return null;
  const choice = iconChoiceOf(project);
  const upload = project.icon && project.icon.repoKey === ''
    ? { id: project.icon.id, path: null, mimeType: project.icon.mimeType, src: iconSrc(project.icon) } : null;
  return { ...choice, upload, repos: await repoIcons(userId, project.repos) };
}
