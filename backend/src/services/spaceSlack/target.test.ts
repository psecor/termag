import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));

import {
  linkArgument, linkChoiceOptions, membersPhrase, linkChoices, resolveLinkTarget, slackTargetWords, targetPhrase, whoCanUse,
  type FilesProject, type TargetStore,
} from './target';

/**
 * Ana (u-ana) owns payments (files: ana-payments), drafts (no files yet) and old (archived); Bo (u-bo) owns ledger
 * (files: bo-ledger), which he shares with Ana; design is a team space. Cy (u-cy) is in none of them.
 */
function memoryStore(opts: { filesOn?: boolean } = {}) {
  const users = new Map([['ana', 'u-ana'], ['bo', 'u-bo'], ['cy', 'u-cy']]);
  // Who is in each Project files space (a viewer counts: the link's own check says what they can't do).
  const inSpace = new Map([['ana-payments', ['u-ana']], ['bo-ledger', ['u-bo', 'u-ana']]]);
  const projects = [
    { id: 'p1', userId: 'u-ana', name: 'Payments', files: 'ana-payments' as string | null },
    { id: 'p2', userId: 'u-ana', name: 'drafts', files: null as string | null },
    { id: 'p3', userId: 'u-bo', name: 'ledger', files: 'bo-ledger' as string | null },
    { id: 'p4', userId: 'u-ana', name: 'old', files: null as string | null, archived: true },
  ] as Array<{ id: string; userId: string; name: string; files: string | null; archived?: boolean }>;
  const spaces = new Map([['ana-payments', 's1'], ['bo-ledger', 's3'], ['design', 's4']]);
  const names: Record<string, string> = { 'u-ana': 'Ana', 'u-bo': 'Bo' };
  const ensured: string[] = [];
  const store: TargetStore = {
    async projectsOfSpaces(ids) {
      const out = new Map<string, FilesProject>();
      for (const p of projects) {
        const id = p.files ? spaces.get(p.files) : undefined;
        if (id && ids.includes(id)) out.set(id, { name: p.name, userId: p.userId, ownerName: names[p.userId], ownerUsername: [...users].find(([, v]) => v === p.userId)![0] });
      }
      return out;
    },
    async projectByName(userId, name) {
      const p = projects.find(x => x.userId === userId && x.name.toLowerCase() === name.toLowerCase());
      return p ? { id: p.id, filesSpaceName: p.files, archived: !!p.archived } : null;
    },
    async userByUsername(u) { const id = users.get(u.toLowerCase()); return id ? { id } : null; },
    async spaceIdByName(n) { return spaces.get(n) ?? null; },
    async inSpace(userId, n) { return (inSpace.get(n) ?? [userId]).includes(userId); },
    async ensureFiles(id) {
      if (!opts.filesOn) return null;
      const p = projects.find(x => x.id === id)!;
      p.files = `ana-${p.name}`; spaces.set(p.files, `s-${p.name}`); ensured.push(id);
      return p.files;
    },
  };
  return { store, ensured };
}

describe('resolveLinkTarget (tech spec §18.2)', () => {
  it('a plain name is the caller\'s own project, case-insensitively', async () => {
    const { store } = memoryStore();
    expect(await resolveLinkTarget(store, 'u-ana', 'payments')).toEqual({ kind: 'resolved', spaceName: 'ana-payments' });
    expect(await resolveLinkTarget(store, 'u-ana', 'PAYMENTS')).toEqual({ kind: 'resolved', spaceName: 'ana-payments' });
  });

  it('a plain name never finds someone else\'s project', async () => {
    const { store } = memoryStore();
    expect(await resolveLinkTarget(store, 'u-ana', 'ledger')).toEqual({ kind: 'not_found', asked: 'ledger' });
  });

  it('owner/project names another owner\'s project', async () => {
    const { store } = memoryStore();
    expect(await resolveLinkTarget(store, 'u-ana', 'bo/ledger')).toEqual({ kind: 'resolved', spaceName: 'bo-ledger' });
    expect(await resolveLinkTarget(store, 'u-ana', 'Bo/Ledger')).toEqual({ kind: 'resolved', spaceName: 'bo-ledger' });
    expect(await resolveLinkTarget(store, 'u-ana', 'nobody/ledger')).toMatchObject({ kind: 'not_found' });
  });

  it("never resolves to Project files the caller isn't in, so no refusal names their space (Devin)", async () => {
    const { store } = memoryStore();
    expect(await resolveLinkTarget(store, 'u-cy', 'bo/ledger')).toEqual({ kind: 'not_found', asked: 'bo/ledger' });
    expect(await resolveLinkTarget(store, 'u-cy', 'ana/payments')).toEqual({ kind: 'not_found', asked: 'ana/payments' });
  });

  it('a space name is accepted when no project matched (team spaces)', async () => {
    const { store } = memoryStore();
    expect(await resolveLinkTarget(store, 'u-ana', 'design')).toEqual({ kind: 'resolved', spaceName: 'design' });
  });

  it('your own project without Project files gets them first, only where project-files-enabled is on', async () => {
    const off = memoryStore();
    expect(await resolveLinkTarget(off.store, 'u-ana', 'drafts')).toMatchObject({ kind: 'not_found' });
    // Never another space that shares the project's name: the picker instead.
    const shared = memoryStore();
    shared.store.spaceIdByName = async n => (n === 'drafts' ? 's-team-drafts' : null);
    expect(await resolveLinkTarget(shared.store, 'u-ana', 'drafts')).toEqual({ kind: 'not_found', asked: 'drafts' });
    const on = memoryStore({ filesOn: true });
    expect(await resolveLinkTarget(on.store, 'u-ana', 'drafts')).toEqual({ kind: 'resolved', spaceName: 'ana-drafts' });
    expect(on.ensured).toEqual(['p2']);
  });

  it('an archived project is not found, and gets no files made', async () => {
    const { store, ensured } = memoryStore({ filesOn: true });
    expect(await resolveLinkTarget(store, 'u-ana', 'old')).toEqual({ kind: 'not_found', asked: 'old' });
    expect(await resolveLinkTarget(store, 'u-ana', 'ana/old')).toEqual({ kind: 'not_found', asked: 'ana/old' });
    expect(ensured).toEqual([]);
  });

  it('never makes files for another owner\'s project', async () => {
    const { store, ensured } = memoryStore({ filesOn: true });
    expect(await resolveLinkTarget(store, 'u-bo', 'ana/drafts')).toMatchObject({ kind: 'not_found' });
    expect(ensured).toEqual([]);
  });
});

describe('slackTargetWords and the phrases (tech spec §18.3)', () => {
  it('a project\'s files read as its owner\'s project; a team space as the space', async () => {
    const { store } = memoryStore();
    const p = await slackTargetWords(store, { id: 's1', name: 'ana-payments' });
    expect(p).toEqual({ kind: 'project', name: 'Payments', spaceName: 'ana-payments', ownerUserId: 'u-ana', ownerName: 'Ana', ownerUsername: 'ana' });
    expect(targetPhrase(p)).toBe("Ana's *Payments* project");
    expect(whoCanUse(p)).toBe("Members of the *Payments* project's files can use termag here.");
    expect(membersPhrase(p)).toBe("the *Payments* project's files");
    const s = await slackTargetWords(store, { id: 's4', name: 'design' });
    expect(targetPhrase(s)).toBe('the *design* space');
    expect(whoCanUse(s)).toBe('Members of the *design* space can use termag here.');
    expect(membersPhrase(s)).toBe('the *design* space');
  });

  it('linkArgument: your own project by name, another\'s as owner/name, a spaced name by its files\' space', () => {
    const p = { kind: 'project' as const, name: 'ledger', spaceName: 'bo-ledger', ownerUserId: 'u-bo', ownerName: 'Bo', ownerUsername: 'bo' };
    expect(linkArgument(p, 'u-bo')).toBe('ledger');
    expect(linkArgument(p, 'u-ana')).toBe('bo/ledger');
    expect(linkArgument({ ...p, name: 'Big ledger' }, 'u-bo')).toBe('bo-ledger');
    expect(linkArgument({ kind: 'space', name: 'design', spaceName: 'design' })).toBe('design');
    // A `/` would read as owner/project.
    expect(linkArgument({ ...p, name: 'API/v2' }, 'u-bo')).toBe('bo-ledger');
  });
});

describe('linkChoices (the picker)', () => {
  it('lists projects first, then Other spaces, with another owner\'s project labelled by its owner', async () => {
    const { store } = memoryStore();
    const choices = await linkChoices(store, 'u-ana', [{ id: 's4', name: 'design' }, { id: 's3', name: 'bo-ledger' }, { id: 's1', name: 'ana-payments' }]);
    expect(choices).toEqual({
      projects: [{ spaceName: 'bo-ledger', label: "Bo's ledger" }, { spaceName: 'ana-payments', label: 'Payments' }],
      spaces: [{ spaceName: 'design', label: 'design' }],
    });
    expect(linkChoiceOptions(choices).map(g => g.label.text)).toEqual(['Projects', 'Other spaces']);
    expect(linkChoiceOptions({ projects: [], spaces: choices.spaces }).map(g => g.label.text)).toEqual(['Other spaces']);
  });
});
