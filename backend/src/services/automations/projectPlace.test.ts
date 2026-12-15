import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ userProject: { findFirst: vi.fn(), findUnique: vi.fn() }, user: { findUnique: vi.fn() } }));
vi.mock('../../db', () => ({ prisma }));
const files = vi.hoisted(() => ({
  ensureMyFiles: vi.fn(async () => ({ space: { id: 's-mine', name: 'me-files' }, made: false })),
  ensureProjectFiles: vi.fn(async () => ({ id: 's-proj', name: 'me-termag-files' })),
  myFilesSpaceName: vi.fn(async () => 'me-files'),
}));
vi.mock('../projectFiles', () => files);
const access = vi.hoisted(() => ({ ownedProject: vi.fn() }));
vi.mock('../projectAccess', () => access);
const reached = (role: string, archivedAt: Date | null = null) => ({ ok: true, project: { id: 'up1', role, archivedAt } });
const NOT_MEMBER = { ok: false, status: 404, code: 'user_project_not_found', error: 'No such project' };

import { defaultNotes, notesView, placeView, placeViewFor, resolvePlace } from './projectPlace';

beforeEach(() => {
  vi.clearAllMocks();
  access.ownedProject.mockResolvedValue(reached('owner'));
  prisma.user.findUnique.mockResolvedValue({ myFilesOnBoxes: true });
});

describe('where an automation lives', () => {
  it('defaults its notes to Project files with a project, My files without', () => {
    expect(defaultNotes('up1')).toBe('project');
    expect(defaultNotes(null)).toBe('mine');
  });

  it("says which choice a row's space is, and a space picked before the rework as such", () => {
    expect(notesView({ spaceName: null, projectFiles: 'p', myFiles: 'm' })).toBe('box');
    expect(notesView({ spaceName: 'p', projectFiles: 'p', myFiles: 'm' })).toBe('project');
    expect(notesView({ spaceName: 'm', projectFiles: 'p', myFiles: 'm' })).toBe('mine');
    expect(notesView({ spaceName: 'team', projectFiles: 'p', myFiles: 'm' })).toBe('space');
  });

  it('checks the caller is an editor or owner of the live project, and makes Project files the notes’ space', async () => {
    expect(await resolvePlace('u1', { userProjectId: 'up1', notes: 'project' }, null)).toEqual({ ok: true, userProjectId: 'up1', spaceName: 'me-termag-files' });
    expect(access.ownedProject).toHaveBeenCalledWith('u1', 'up1', 'editor');
    expect(files.ensureProjectFiles).toHaveBeenCalledWith('up1', 'u1');
    access.ownedProject.mockResolvedValueOnce(NOT_MEMBER);
    expect(await resolvePlace('u1', { userProjectId: 'someone-elses' }, null)).toMatchObject({ ok: false, code: 'bad_project', error: "That project isn't one of yours" });
    access.ownedProject.mockResolvedValueOnce({ ok: false, status: 403, code: 'user_project_forbidden', error: 'x' });
    expect(await resolvePlace('u1', { userProjectId: 'a-team-one' }, null)).toMatchObject({ ok: false, code: 'bad_project', error: "Only a project's editors and owners can put automations in it" });
    access.ownedProject.mockResolvedValueOnce(reached('owner', new Date()));
    expect(await resolvePlace('u1', { userProjectId: 'archived' }, null)).toMatchObject({ ok: false, code: 'bad_project' });
  });

  it('uses the row’s project for a PATCH naming only its notes, and refuses Project files without one', async () => {
    expect(await resolvePlace('u1', { notes: 'project' }, { userProjectId: 'up1' })).toEqual({ ok: true, spaceName: 'me-termag-files' });
    expect(await resolvePlace('u1', { notes: 'project' }, { userProjectId: null })).toMatchObject({ ok: false, code: 'no_project' });
  });

  it('makes My files the space for mine, and no space for only on the box', async () => {
    expect(await resolvePlace('u1', { notes: 'mine' }, null)).toEqual({ ok: true, spaceName: 'me-files' });
    expect(await resolvePlace('u1', { notes: 'box', userProjectId: null }, null)).toEqual({ ok: true, userProjectId: null, spaceName: null });
    expect(await resolvePlace('u1', { notes: 'somewhere' }, null)).toMatchObject({ ok: false, code: 'bad_notes' });
  });

  it("refuses My files while its owner keeps My files off their boxes, since the mirror grants it to the box", async () => {
    prisma.user.findUnique.mockResolvedValueOnce({ myFilesOnBoxes: false });
    expect(await resolvePlace('u1', { notes: 'mine' }, null)).toMatchObject({ ok: false, status: 409, code: 'my_files_off_boxes' });
    expect(files.ensureMyFiles).not.toHaveBeenCalled();
  });

  it('leaves a request that names neither alone', async () => {
    expect(await resolvePlace('u1', { prompt: 'x' }, null)).toEqual({ ok: true });
    expect(access.ownedProject).not.toHaveBeenCalled();
  });

  it("views a row's project by name and its notes as a choice", async () => {
    prisma.userProject.findUnique.mockResolvedValue({ name: 'termag', filesSpace: { name: 'me-termag-files', deletedAt: null } });
    expect(await placeView({ userId: 'u1', userProjectId: 'up1', spaceName: 'me-termag-files' })).toEqual({ userProjectId: 'up1', userProjectName: 'termag', notes: 'project' });
    expect(await placeView({ userId: 'u1', userProjectId: null, spaceName: null })).toEqual({ userProjectId: null, userProjectName: null, notes: 'box' });
  });

  it("tells the owner and the project's members the project; a sharee sees a named space or the box", async () => {
    prisma.userProject.findUnique.mockResolvedValue({ name: 'termag', filesSpace: { name: 'me-termag-files', deletedAt: null } });
    const row = { userId: 'u1', userProjectId: 'up1', spaceName: 'me-termag-files' };
    expect(await placeViewFor(row, 'u1')).toEqual({ userProjectId: 'up1', userProjectName: 'termag', notes: 'project' });
    expect(access.ownedProject).not.toHaveBeenCalled();
    access.ownedProject.mockResolvedValueOnce(reached('viewer'));
    expect(await placeViewFor(row, 'u3')).toEqual({ userProjectId: 'up1', userProjectName: 'termag', notes: 'project' });
    expect(access.ownedProject).toHaveBeenCalledWith('u3', 'up1', 'viewer');
    prisma.userProject.findUnique.mockClear();
    access.ownedProject.mockResolvedValue(NOT_MEMBER);
    expect(await placeViewFor(row, 'u2')).toEqual({ userProjectId: null, userProjectName: null, notes: 'space' });
    expect(await placeViewFor({ ...row, spaceName: null }, 'u2')).toEqual({ userProjectId: null, userProjectName: null, notes: 'box' });
    expect(prisma.userProject.findUnique).not.toHaveBeenCalled();
  });

  it("looks up an owner's My files name once for a list of their automations", async () => {
    prisma.userProject.findUnique.mockResolvedValue(null);
    for (let i = 0; i < 3; i++) await placeView({ userId: 'u-list', userProjectId: null, spaceName: 'me-files' });
    expect(files.myFilesSpaceName).toHaveBeenCalledTimes(1);
  });
});
