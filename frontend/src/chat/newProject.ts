// New project's dialog, the pure pieces: the name it
// suggests from the repositories picked, which of the person's projects already have a repository (so a
// duplicate isn't made by accident), the repository rows it lists for a search, what a name is to the
// person's projects, and what a pasted repository's lookup answered (GET /api/github/repos/:owner/:name).
import type { UserProjectView } from '../services/api';
import type { CatalogEntry } from './useRepoCatalog';
import { nameMatch, type PickedRepo } from './projectPick';

/** The project record's name limit (backend services/userProjects.ts USER_PROJECT_NAME_MAX). */
export const PROJECT_NAME_MAX = 60;

/** What a new project works on: repositories (1 to 8), or none. */
export type NewProjectKind = 'repos' | 'empty';

const nameOf = (fullName: string) => fullName.slice(fullName.indexOf('/') + 1);

/**
 * The name a new project gets from its repositories until the person types one, as the record names a
 * backfilled project: one, its name; two, both ("termag +
 * termag-desktop"); three or more, the first and a count ("dev + 3 more"); none, nothing.
 */
export function suggestedProjectName(picked: readonly Pick<PickedRepo, 'fullName'>[]): string {
  const names = picked.map(r => nameOf(r.fullName));
  if (names.length === 0) return '';
  // Within the record's 60 characters, so a suggestion is always one the server takes; two that don't fit read
  // as the first and a count.
  const fit = (s: string) => (s.length <= PROJECT_NAME_MAX ? s : null);
  const cut = (s: string) => s.slice(0, PROJECT_NAME_MAX).trimEnd();
  if (names.length === 1) return cut(names[0]);
  const more = (n: number) => { const tail = ` + ${n} more`; return `${names[0].slice(0, PROJECT_NAME_MAX - tail.length).trimEnd()}${tail}`; };
  if (names.length === 2) return fit(`${names[0]} + ${names[1]}`) ?? more(1);
  return more(names.length - 1);
}

/** A project that already has a repository, as its row's tag says it: "in termag", "in LaunchPad (archived)". */
export interface RepoHolder { name: string; archived: boolean }

/** The person's projects holding each repository, by owner/name lowercased; live ones first. */
export function holdersByRepo(projects: readonly Pick<UserProjectView, 'name' | 'archived' | 'repos'>[]): Map<string, RepoHolder[]> {
  const out = new Map<string, RepoHolder[]>();
  for (const p of [...projects].sort((a, b) => Number(a.archived) - Number(b.archived))) {
    for (const r of p.repos) {
      const key = r.repoKey.toLowerCase();
      out.set(key, [...(out.get(key) ?? []), { name: p.name, archived: p.archived }]);
    }
  }
  return out;
}

/** A row's tag: the first project holding it, and how many more. Null when none does. */
export function holderTag(holders: readonly RepoHolder[] | undefined): string | null {
  if (!holders?.length) return null;
  const [first, ...rest] = holders;
  return `in ${first.name}${first.archived ? ' (archived)' : ''}${rest.length ? ` +${rest.length}` : ''}`;
}

/**
 * The repositories the dialog lists for a search: the person's (most recently pushed first when GitHub
 * said, else as listed), narrowed by owner/name, the picked ones kept in place so their check boxes stay
 * where they were.
 */
export function repoRowsFor(catalog: readonly CatalogEntry[], query: string): CatalogEntry[] {
  const q = query.trim().toLowerCase();
  const pushed = (e: CatalogEntry) => (e.pushedAt ? Date.parse(e.pushedAt) : Number.NEGATIVE_INFINITY);
  return catalog
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => !q || e.fullName.toLowerCase().includes(q))
    .sort((a, b) => pushed(b.e) - pushed(a.e) || a.i - b.i)
    .map(({ e }) => e);
}

/** What the typed name is to the person's projects, for its field. Empty and too long are the form's own. */
export type NameIssue =
  | { kind: 'empty' }
  | { kind: 'taken'; project: UserProjectView }
  | { kind: 'archived'; project: UserProjectView };

export function nameIssueOf(projects: readonly UserProjectView[], name: string): NameIssue | null {
  if (!name.trim()) return { kind: 'empty' };
  const hit = nameMatch(projects, name);
  if (hit.kind === 'live') return { kind: 'taken', project: hit.project };
  if (hit.kind === 'archived') return { kind: 'archived', project: hit.project };
  return null;
}

/** A pasted repository's lookup, as its row shows it. */
export type PasteLookup =
  | { kind: 'checking'; fullName: string }
  | { kind: 'found'; repo: PickedRepo; private: boolean }
  | { kind: 'refused'; fullName: string; text: string; ssoUrl: string | null };

/** The lookup's answer as a row: found, or why it can't be added (the route's error, said plainly). */
export function pasteLookupFrom(fullName: string, outcome:
  | { ok: true; repo: { fullName: string; url: string; defaultBranch: string | null; private: boolean } }
  | { ok: false; code?: string; error?: string; ssoUrl?: string | null }): PasteLookup {
  if (outcome.ok) {
    return { kind: 'found', repo: { fullName: outcome.repo.fullName, url: outcome.repo.url, defaultBranch: outcome.repo.defaultBranch }, private: outcome.repo.private };
  }
  const text = outcome.code === 'github_repo_not_found' || !outcome.error
    ? `termag can't see ${fullName}. It doesn't exist, or your GitHub connection can't read it.`
    : outcome.error;
  return { kind: 'refused', fullName, text, ssoUrl: outcome.ssoUrl ?? null };
}
