import { describe, it, expect } from 'vitest';
import type { UserProjectView } from '../services/api';
import { holderTag, holdersByRepo, nameIssueOf, pasteLookupFrom, repoRowsFor, suggestedProjectName } from './newProject';

const view = (id: string, name: string, repos: string[], archived = false): UserProjectView => ({
  id, name, archived, lastActiveAt: '2026-11-17T00:00:00Z', filesSpace: null, checkouts: [],
  repos: repos.map(k => ({ repoKey: k, name: k.split('/')[1], url: `https://github.com/${k}.git`, defaultBranch: 'main' })),
} as unknown as UserProjectView);

describe('suggestedProjectName', () => {
  it('names a project after its repositories, as the record names a backfilled one', () => {
    expect(suggestedProjectName([])).toBe('');
    expect(suggestedProjectName([{ fullName: 'example-org/termag' }])).toBe('termag');
    expect(suggestedProjectName([{ fullName: 'example-org/termag' }, { fullName: 'example-org/termag-desktop' }])).toBe('termag + termag-desktop');
    expect(suggestedProjectName([{ fullName: 'a/dev' }, { fullName: 'a/b' }, { fullName: 'a/c' }, { fullName: 'a/d' }])).toBe('dev + 3 more');
  });
  it('stays within the 60 characters a project name allows (Bugbot)', () => {
    const long = 'x'.repeat(70);
    expect(suggestedProjectName([{ fullName: `a/${long}` }])).toBe('x'.repeat(60));
    const forty = 'y'.repeat(40);
    expect(suggestedProjectName([{ fullName: `a/${forty}` }, { fullName: `a/${forty}` }])).toBe(`${forty} + 1 more`);
    expect(suggestedProjectName([{ fullName: `a/${long}` }, { fullName: 'a/b' }, { fullName: 'a/c' }])).toBe(`${'x'.repeat(51)} + 2 more`);
    for (const n of [suggestedProjectName([{ fullName: `a/${long}` }, { fullName: `a/${long}` }])]) expect(n.length).toBeLessThanOrEqual(60);
  });
});

describe('holdersByRepo and holderTag', () => {
  const projects = [view('1', 'LaunchPad', ['example-org/launchpad-ui'], true), view('2', 'termag', ['example-org/termag']), view('3', 'Desktop app', ['example-org/termag-desktop', 'Example-Org/termag'])];
  const holders = holdersByRepo(projects);
  it('lists the projects holding each repository, live ones first, ignoring case', () => {
    expect(holders.get('example-org/termag')).toEqual([{ name: 'termag', archived: false }, { name: 'Desktop app', archived: false }]);
    expect(holderTag(holders.get('example-org/termag'))).toBe('in termag +1');
    expect(holderTag(holders.get('example-org/launchpad-ui'))).toBe('in LaunchPad (archived)');
    expect(holderTag(holders.get('example-org/ld-relay'))).toBeNull();
  });
});

describe('repoRowsFor', () => {
  const catalog = [
    { fullName: 'example-org/termag', defaultBranch: 'main', pushedAt: '2026-11-01T00:00:00Z' },
    { fullName: 'example-org/ld-relay', defaultBranch: 'main', pushedAt: '2026-11-16T00:00:00Z' },
    { fullName: 'example-org/webapp', defaultBranch: 'main' },
    { fullName: 'example-team/ld-tools', defaultBranch: 'main', pushedAt: null },
  ];
  it('puts the most recently pushed first, the rest as listed', () => {
    expect(repoRowsFor(catalog, '').map(r => r.fullName)).toEqual(['example-org/ld-relay', 'example-org/termag', 'example-org/webapp', 'example-team/ld-tools']);
  });
  it('narrows by owner/name, ignoring case', () => {
    expect(repoRowsFor(catalog, ' LD-').map(r => r.fullName)).toEqual(['example-org/ld-relay', 'example-team/ld-tools']);
    expect(repoRowsFor(catalog, 'team/').map(r => r.fullName)).toEqual(['example-team/ld-tools']);
  });
});

describe('nameIssueOf', () => {
  const projects = [view('1', 'termag', []), view('2', 'LaunchPad', [], true)];
  it('says empty, taken (ignoring case) or archived; a new name has no issue', () => {
    expect(nameIssueOf(projects, '  ')).toEqual({ kind: 'empty' });
    expect(nameIssueOf(projects, 'TERMAG')).toMatchObject({ kind: 'taken', project: { id: '1' } });
    expect(nameIssueOf(projects, 'launchpad')).toMatchObject({ kind: 'archived', project: { id: '2' } });
    expect(nameIssueOf(projects, 'Relay streaming')).toBeNull();
  });
});

describe('pasteLookupFrom', () => {
  it('reads a found repository as a pick with its default branch', () => {
    expect(pasteLookupFrom('example-org/x', { ok: true, repo: { fullName: 'example-org/X', url: 'https://github.com/example-org/X.git', defaultBranch: 'main', private: true } }))
      .toEqual({ kind: 'found', repo: { fullName: 'example-org/X', url: 'https://github.com/example-org/X.git', defaultBranch: 'main' }, private: true });
  });
  it('says plainly why one can\'t be added, keeping an SSO link', () => {
    expect(pasteLookupFrom('acme/payments', { ok: false, code: 'github_repo_not_found', error: 'x' }))
      .toEqual({ kind: 'refused', fullName: 'acme/payments', text: "termag can't see acme/payments. It doesn't exist, or your GitHub connection can't read it.", ssoUrl: null });
    expect(pasteLookupFrom('acme/payments', { ok: false, code: 'github_repo_sso_required', error: 'acme needs SSO', ssoUrl: 'https://github.com/orgs/acme/sso' }))
      .toEqual({ kind: 'refused', fullName: 'acme/payments', text: 'acme needs SSO', ssoUrl: 'https://github.com/orgs/acme/sso' });
    expect(pasteLookupFrom('acme/payments', { ok: false })).toMatchObject({ kind: 'refused', text: expect.stringContaining("can't see acme/payments") });
  });
});
