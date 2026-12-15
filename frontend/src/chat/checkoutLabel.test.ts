import { describe, expect, it } from 'vitest';
import { checkoutLabel, checkoutLine, checkoutText } from './checkoutLabel';
import { branchChip } from './sessionTitle';
import type { Project, WorkstreamCheckout } from '../types';

const SHA = 'c55c59f8'.padEnd(40, '0');
const SHA2 = '7e54f58c6'.padEnd(40, '1');
const entry = (o: Partial<WorkstreamCheckout> = {}): WorkstreamCheckout => ({ repo: null, branch: null, head: SHA, base: 'main', aheadOfBase: 0, ...o });
const two = (a: Partial<WorkstreamCheckout>, b: Partial<WorkstreamCheckout>) =>
  ({ branch: 'hello-there-i-run-a', checkout: [entry({ repo: 'termag', ...a }), entry({ repo: 'termag-desktop', head: SHA2, ...b })] });

describe('checkoutText', () => {
  it('names a branch, and a detached HEAD by its commit and whether the default branch has it', () => {
    expect(checkoutText(entry({ branch: 'feat' }))).toBe('feat');
    expect(checkoutText(entry())).toBe('main @ c55c59f');
    expect(checkoutText(entry({ aheadOfBase: 2 }))).toBe('detached @ c55c59f');
    expect(checkoutText(entry({ aheadOfBase: null }))).toBe('detached @ c55c59f');
    expect(checkoutText(entry({ base: null }))).toBe('detached @ c55c59f');
    expect(checkoutText(entry({ head: null }))).toBeNull();
  });
});

describe('checkoutLine: one repository', () => {
  it('follows the live checkout over the branch the session was created on, with no count or tip', () => {
    expect(checkoutLine({ branch: 'hello', checkout: [entry({ branch: 'other' })] })).toEqual({ text: 'other', more: 0, tip: null, allDefault: false });
    expect(checkoutLine({ branch: 'hello', checkout: [entry()] })).toMatchObject({ text: 'main @ c55c59f', allDefault: true });
  });

  it('falls back to the created branch with no checkout recorded, and to none for no session', () => {
    expect(checkoutLine({ branch: 'hello' })).toEqual({ text: 'hello', more: 0, tip: null, allDefault: false });
    expect(checkoutLine({ branch: 'hello', checkout: [] }).text).toBe('hello');
    expect(checkoutLine({ branch: 'hello', checkout: [entry({ head: null })] }).text).toBe('hello');
    expect(checkoutLine(undefined).text).toBeNull();
  });
});

describe('checkoutLine: several repositories (option A)', () => {
  it('collapses equal labels to one', () => {
    const line = checkoutLine(two({ branch: 'hello-there-i-run-a' }, { branch: 'hello-there-i-run-a' }));
    expect(line).toEqual({
      text: 'hello-there-i-run-a', more: 0, allDefault: false,
      tip: 'termag: hello-there-i-run-a (c55c59f)\ntermag-desktop: hello-there-i-run-a (7e54f58)',
    });
  });

  it('shows the first repository\'s label and +N otherwise: both detached at origin/main on their own commits', () => {
    const line = checkoutLine(two({}, {}));
    expect(line).toEqual({
      text: 'main @ c55c59f', more: 1, allDefault: true,
      tip: 'termag: detached at origin/main (c55c59f)\ntermag-desktop: detached at origin/main (7e54f58)',
    });
    expect(checkoutLabel(two({}, {}))).toBe('main @ c55c59f +1');
  });

  it('one on a branch and one on main; one detached off main', () => {
    expect(checkoutLine(two({ branch: 'feat-sidebar' }, { branch: 'main' }))).toMatchObject({ text: 'feat-sidebar', more: 1, allDefault: false });
    expect(checkoutLine(two({ branch: 'feat-sidebar' }, { aheadOfBase: 3 }))).toMatchObject({
      text: 'feat-sidebar', more: 1, tip: 'termag: feat-sidebar (c55c59f)\ntermag-desktop: detached (7e54f58)',
    });
  });

  it('leaves out a repository it knows nothing of', () => {
    expect(checkoutLine(two({ branch: 'feat' }, { head: null }))).toMatchObject({ text: 'feat', more: 0, tip: 'termag: feat (c55c59f)' });
  });
});

describe('branchChip', () => {
  const project = (ws: Partial<Project['workstreams'][number]>) => ({
    workstreams: [{ name: 'main', branch: 'main' }, { name: 'ws', branch: 'hello', ...ws }],
  }) as unknown as Pick<Project, 'workstreams'>;

  it('follows the checkout, and keeps quiet when every repository is on its default branch', () => {
    expect(branchChip(project({ checkout: two({}, {}).checkout }), 'ws')).toBeNull();
    expect(branchChip(project({ checkout: two({ branch: 'feat' }, {}).checkout }), 'ws')).toBe('feat +1');
    expect(branchChip(project({ checkout: [entry({ aheadOfBase: 2 })] }), 'ws')).toBe('detached @ c55c59f');
  });

  it('says the created branch before a checkout is recorded', () => {
    expect(branchChip(project({}), 'ws')).toBe('hello');
    expect(branchChip(project({ branch: 'main' }), 'ws')).toBeNull();
  });
});
