import { describe, expect, it } from 'vitest';
import type { InboxRow } from '../mobile/inbox';
import type { PrEarlier, PrLane, PrPipelineResponse, PrRow } from '../services/api';
import { parsePrQuery, prLinkNote, prSessionLinks, prSessionRows, repoMatches } from './prSessions';

function pr(over: Partial<PrRow>): PrRow {
  return {
    kind: 'pr', lane: 'checks', repo: 'example-org/termag', number: 1, title: 't', url: 'u', author: 'me',
    headRefName: 'feat', baseRefName: 'main', at: null, badges: [], failingChecks: [], pendingChecks: [], waitingOn: [],
    blockedBy: null, mergedAt: null, mergeCommit: null, deploy: null, workstream: null, requestedAt: null, reviewTarget: null,
    ...over,
  };
}
const ws = (projectId: string, workstream = 'main') => ({ projectId, projectName: projectId, workstream });
const lane = (id: PrLane['id'], rows: PrRow[]): PrLane => ({ id, label: id, rows });
const res = (lanes: PrLane[], earlier: PrEarlier[] = []) =>
  ({ connected: true, viewer: 'me', lanes, earlier, prod: { sha: null, source: 'unknown' }, boxes: 0, checkouts: [], notes: [], fetchedAt: '' }) as unknown as PrPipelineResponse;
const session = (projectId: string, workstream = 'main') => ({ key: `${projectId}|${workstream}`, projectId, workstream }) as InboxRow;

describe('parsePrQuery', () => {
  it('reads a pasted pull-request URL, with a tab or anchor after it', () => {
    expect(parsePrQuery('https://github.com/example-org/termag/pull/2270')).toEqual({ repo: 'example-org/termag', number: 2270 });
    expect(parsePrQuery('  https://github.com/example-org/termag/pull/2270/files#diff-1 ')).toEqual({ repo: 'example-org/termag', number: 2270 });
    expect(parsePrQuery('github.com/Example-Org/Termag/pull/9?notification_referrer_id=x')).toEqual({ repo: 'Example-Org/Termag', number: 9 });
  });
  it('reads #N, name#N and owner/name#N', () => {
    expect(parsePrQuery('#123')).toEqual({ repo: null, number: 123 });
    expect(parsePrQuery('termag#123')).toEqual({ repo: 'termag', number: 123 });
    expect(parsePrQuery('example-org/termag#123')).toEqual({ repo: 'example-org/termag', number: 123 });
  });
  it('leaves text, a bare number and other URLs to the text search', () => {
    for (const q of ['', 'fix the build', '123', '#', 'termag#', 'owner/#12', '#12 deploy', 'https://github.com/example-org/termag/issues/5', 'https://github.com/example-org/termag']) {
      expect(parsePrQuery(q)).toBeNull();
    }
  });
});

describe('repoMatches', () => {
  it('compares the full name with an owner, else the name, ignoring case', () => {
    expect(repoMatches({ repo: 'Example-Org/termag', number: 1 }, 'example-org/termag')).toBe(true);
    expect(repoMatches({ repo: 'other/termag', number: 1 }, 'example-org/termag')).toBe(false);
    expect(repoMatches({ repo: 'termag', number: 1 }, 'example-org/termag')).toBe(true);
    expect(repoMatches({ repo: 'term', number: 1 }, 'example-org/termag')).toBe(false);
    expect(repoMatches({ repo: null, number: 1 }, 'any/thing')).toBe(true);
  });
});

describe('prSessionLinks', () => {
  const opened = pr({ number: 123, title: 'feat: search by PR', workstream: ws('p1', 'search'), linkedBy: 'created' });
  const sameNumber = pr({ repo: 'example-org/webapp', number: 123, title: 'webapp change', workstream: ws('p2'), linkedBy: 'branch' });
  const reviewed = pr({ lane: 'needs_my_review', repo: 'example-org/webapp', number: 77, title: 'their PR', workstream: ws('p3', 'review-77'), linkedBy: 'manual' });
  const unlinked = pr({ number: 124, title: 'no session' });
  const earlier: PrEarlier = { repo: 'example-org/termag', number: 50, workstream: ws('p4', 'old'), at: '2026-10-20T00:00:00Z', source: 'created' };
  const data = res([lane('checks', [opened, sameNumber, unlinked]), lane('needs_my_review', [reviewed])], [earlier]);

  it('scopes a qualified reference to its repository', () => {
    expect(prSessionLinks(data, parsePrQuery('https://github.com/example-org/termag/pull/123'))).toEqual([
      { repo: 'example-org/termag', number: 123, title: 'feat: search by PR', workstream: ws('p1', 'search'), how: 'created', at: null },
    ]);
    expect(prSessionLinks(data, parsePrQuery('webapp#123')).map(l => l.workstream.projectId)).toEqual(['p2']);
    expect(prSessionLinks(data, parsePrQuery('other/termag#123'))).toEqual([]);
  });
  it('finds the number in every repository for #N, the session that opened it first', () => {
    expect(prSessionLinks(data, parsePrQuery('#123')).map(l => [l.repo, l.how])).toEqual([
      ['example-org/termag', 'created'], ['example-org/webapp', 'branch'],
    ]);
  });
  it('finds older PRs no lane lists from the stored links', () => {
    expect(prSessionLinks(data, parsePrQuery('termag#50'))).toEqual([
      { repo: 'example-org/termag', number: 50, title: null, workstream: ws('p4', 'old'), how: 'created', at: '2026-10-20T00:00:00Z' },
    ]);
  });
  it('says how a review session is linked', () => {
    expect(prSessionLinks(data, parsePrQuery('#77')).map(l => l.how)).toEqual(['manual']);
  });
  it('finds nothing for a PR with no link, no query or no GitHub', () => {
    expect(prSessionLinks(data, parsePrQuery('#124'))).toEqual([]);
    expect(prSessionLinks(data, null)).toEqual([]);
    expect(prSessionLinks({ connected: false } as PrPipelineResponse, parsePrQuery('#123'))).toEqual([]);
    expect(prSessionLinks(null, parsePrQuery('#123'))).toEqual([]);
  });
  it('reads an older backend that sent no link source', () => {
    const plain = res([lane('checks', [pr({ number: 9, workstream: ws('p1') })])], [{ repo: 'a/b', number: 9, workstream: ws('p2'), at: null }]);
    expect(prSessionLinks(plain, parsePrQuery('#9')).map(l => l.how)).toEqual(['unknown', 'unknown']);
  });
});

describe('prLinkNote', () => {
  it('names how, the full name and the title when known', () => {
    const base = { repo: 'example-org/termag', number: 123, workstream: ws('p1'), at: null };
    expect(prLinkNote({ ...base, title: 'feat: x', how: 'created' })).toBe('Opened example-org/termag#123 · feat: x');
    expect(prLinkNote({ ...base, title: null, how: 'manual' })).toBe('Linked to example-org/termag#123');
    expect(prLinkNote({ ...base, title: null, how: 'checkout' })).toBe('On the branch of example-org/termag#123');
    expect(prLinkNote({ ...base, title: null, how: 'branch' })).toBe('Was on the branch of example-org/termag#123');
  });
});

describe('prSessionRows', () => {
  it('keeps only the sessions the list has, in the links\' order', () => {
    const links = [
      { repo: 'a/x', number: 1, title: null, workstream: ws('p1', 'search'), how: 'created' as const, at: null },
      { repo: 'a/y', number: 1, title: null, workstream: ws('gone'), how: 'branch' as const, at: null },
      { repo: 'a/z', number: 1, title: null, workstream: ws('p2'), how: 'manual' as const, at: null },
    ];
    const rows = [session('p2'), session('p1', 'search')];
    expect(prSessionRows(rows, links)).toEqual([
      { row: rows[1], note: 'Opened a/x#1' },
      { row: rows[0], note: 'Linked to a/z#1' },
    ]);
  });
  it('lists a session linked to the number in two repositories once', () => {
    const links = [
      { repo: 'a/x', number: 1, title: null, workstream: ws('p1'), how: 'created' as const, at: null },
      { repo: 'a/y', number: 1, title: null, workstream: ws('p1'), how: 'created' as const, at: null },
    ];
    expect(prSessionRows([session('p1')], links)).toEqual([{ row: session('p1'), note: 'Opened a/x#1; Opened a/y#1' }]);
  });
});
