import { describe, it, expect } from 'vitest';
import {
  TERMAG_REPO, assignLanes, authoredLane, branchLane, deployState, groupByLane, linkWorkstream, mergedLane, prKey,
  touchesBoxes, LANES, type BranchState, type LinkableWorkstream, type MergedPr, type OpenPr, type PipelineInput,
} from './prPipeline';

function open(over: Partial<OpenPr> = {}): OpenPr {
  return {
    repo: TERMAG_REPO, number: 1, title: 't', url: 'u', author: 'me', isDraft: false,
    headRefName: 'feat', baseRefName: 'main', updatedAt: '2026-10-09T00:00:00Z',
    reviewDecision: null, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMerge: false,
    checkRollup: 'SUCCESS', checks: [], requestedReviewers: [],
    ...over,
  };
}

function merged(over: Partial<MergedPr> = {}): MergedPr {
  return {
    repo: TERMAG_REPO, number: 2, title: 'm', url: 'u', author: 'me', headRefName: 'done', baseRefName: 'main',
    mergedAt: '2026-10-08T00:00:00Z', mergedBy: 'me', mergeCommit: 'a'.repeat(40), files: [],
    ...over,
  };
}

const ws = (branch: string, over: Partial<LinkableWorkstream> = {}): LinkableWorkstream =>
  ({ projectId: 'p1', projectName: 'termag', workstream: branch, branch, repo: null, ...over });

function input(over: Partial<PipelineInput> = {}): PipelineInput {
  return { viewer: 'me', authored: [], reviewRequested: [], merged: [], deploys: new Map(), branches: [], workstreams: [], ...over };
}

describe('authoredLane', () => {
  it('puts drafts in checks whatever their checks say', () => {
    expect(authoredLane(open({ isDraft: true, reviewDecision: 'APPROVED' }))).toBe('checks');
  });
  it('keeps a PR in checks while anything is running or red', () => {
    for (const r of ['PENDING', 'EXPECTED', 'FAILURE', 'ERROR']) expect(authoredLane(open({ checkRollup: r }))).toBe('checks');
  });
  it('treats no checks at all as green', () => {
    expect(authoredLane(open({ checkRollup: null }))).toBe('ready_to_merge');
  });
  it('green and waiting on a human is needs_approval', () => {
    expect(authoredLane(open({ reviewDecision: 'REVIEW_REQUIRED' }))).toBe('needs_approval');
    expect(authoredLane(open({ reviewDecision: 'CHANGES_REQUESTED' }))).toBe('needs_approval');
  });
  it('green and approved, or no review required, is ready_to_merge', () => {
    expect(authoredLane(open({ reviewDecision: 'APPROVED' }))).toBe('ready_to_merge');
    expect(authoredLane(open({ reviewDecision: null }))).toBe('ready_to_merge');
  });
  it('a conflict does not move a PR, it badges it', () => {
    const rows = assignLanes(input({ authored: [open({ reviewDecision: 'APPROVED', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })] }));
    expect(rows[0].lane).toBe('ready_to_merge');
    expect(rows[0].badges).toContain('conflict');
    expect(rows[0].blockedBy).toBe('merge conflict');
  });
  it('a change request badges the PR in needs_approval', () => {
    const rows = assignLanes(input({ authored: [open({ reviewDecision: 'CHANGES_REQUESTED' })] }));
    expect(rows[0]).toMatchObject({ lane: 'needs_approval', badges: ['changes-requested'] });
  });
});

describe('mergedLane and deployState', () => {
  it('other repositories stop at merged', () => {
    expect(mergedLane(merged({ repo: 'example-org/webapp' }), { state: 'deployed', boxes: 0, boxesUnknown: 0 })).toBe('merged');
  });
  it('termag merges are deployed only when the state says so', () => {
    expect(mergedLane(merged(), null)).toBe('merged_not_deployed');
    expect(mergedLane(merged(), { state: 'not_deployed' })).toBe('merged_not_deployed');
    // On prod with boxes behind is deployed: the boxes are a note on the row, not a lane.
    expect(mergedLane(merged(), { state: 'orchestrator_only', boxesBehind: 1, boxesUnknown: 0, boxes: 3 })).toBe('deployed');
    expect(mergedLane(merged(), { state: 'deployed', boxes: 0, boxesUnknown: 0 })).toBe('deployed');
  });
  it('unknown prod commit is unknown, not deployed', () => {
    expect(deployState(null, false, []).state).toBe('unknown');
  });
  it('not in prod is not deployed, whatever the boxes run', () => {
    expect(deployState(false, true, [true, true])).toEqual({ state: 'not_deployed' });
  });
  it('an orchestrator-only change is deployed once prod has it', () => {
    expect(deployState(true, false, [false])).toEqual({ state: 'deployed', boxes: 0, boxesUnknown: 0 });
  });
  it('a box-side change waits for every box that can answer', () => {
    expect(deployState(true, true, [true, false, null])).toEqual({ state: 'orchestrator_only', boxesBehind: 1, boxesUnknown: 1, boxes: 3 });
    expect(deployState(true, true, [true, null])).toEqual({ state: 'deployed', boxes: 2, boxesUnknown: 1 });
  });
  it('a truncated file list counts as box-side', () => {
    expect(touchesBoxes(['backend/src/index.ts'], true)).toBe(true);
  });
  it('termag merges into anything but main stop at merged', () => {
    expect(mergedLane(merged({ baseRefName: 'release-1' }), { state: 'deployed', boxes: 0, boxesUnknown: 0 })).toBe('merged');
    const rows = assignLanes(input({ merged: [merged({ baseRefName: 'stacked-base' })], deploys: new Map([[prKey(TERMAG_REPO, 2), { state: 'not_deployed' }]]) }));
    expect(rows[0]).toMatchObject({ lane: 'merged', deploy: null });
  });
  it('agent/ and deploy/ are box-side', () => {
    expect(touchesBoxes(['agent/agent.js'])).toBe(true);
    expect(touchesBoxes(['deploy/termag-reconcile'])).toBe(true);
    expect(touchesBoxes(['backend/src/index.ts', 'docs/agent/x.md'])).toBe(false);
    // What a box does not run: tests, docs and the untracked node_modules link (#296).
    expect(touchesBoxes(['agent/node_modules', '.gitignore'])).toBe(false);
    expect(touchesBoxes(['agent/agent.test.js', 'deploy/termag-status.test.sh', 'deploy/claude-hooks.md', 'deploy/pi-skills/metaterm/SKILL.md'])).toBe(false);
    expect(touchesBoxes(['deploy/claude-hooks.md', 'deploy/termag-status'])).toBe(true);
    // Orchestrator-only deploy/ files (orchestrator-setup.sh installs them; no box does).
    expect(touchesBoxes(['deploy/termag.service', 'deploy/apache.conf', 'deploy/nginx/termag-gateway.conf', 'deploy/claude-runner-orchestrator.sudoers', 'deploy/termag-otelcol.yaml'])).toBe(false);
  });
});

describe('branchLane', () => {
  const b = (over: Partial<BranchState>): BranchState => ({
    repo: TERMAG_REPO, branch: 'feat', baseBranch: 'main', aheadOfBase: 0, pushed: false, dirty: false, lastCommitAt: null,
    workstream: { projectId: 'p1', projectName: 'termag', workstream: 'feat' }, ...over,
  });
  it('a checkout with no GitHub origin never shows', () => {
    expect(branchLane(b({ repo: null, branch: 'master', dirty: true }))).toBeNull();
  });
  it('the base branch never shows', () => {
    expect(branchLane(b({ branch: 'main', aheadOfBase: 3, dirty: true }))).toBeNull();
  });
  it('pushed and ahead is needs_pr', () => {
    expect(branchLane(b({ pushed: true, aheadOfBase: 2 }))).toBe('needs_pr');
  });
  it('local commits or uncommitted changes are in_progress', () => {
    expect(branchLane(b({ aheadOfBase: 2 }))).toBe('in_progress');
    expect(branchLane(b({ dirty: true }))).toBe('in_progress');
  });
  it('an uncountable base shows the branch rather than dropping it', () => {
    expect(branchLane(b({ pushed: true, aheadOfBase: null }))).toBe('needs_pr');
    expect(branchLane(b({ aheadOfBase: null }))).toBe('in_progress');
    expect(branchLane(b({ branch: 'main', aheadOfBase: null }))).toBeNull();
  });
  it('nothing past base and clean is nothing', () => {
    expect(branchLane(b({ pushed: true }))).toBeNull();
  });
  it('a branch with a PR is not shown again', () => {
    const rows = assignLanes(input({
      authored: [open({ headRefName: 'feat' })],
      merged: [merged({ headRefName: 'old' })],
      branches: [b({ aheadOfBase: 1 }), b({ branch: 'old', aheadOfBase: 1 }), b({ branch: 'new', aheadOfBase: 1 })],
    }));
    expect(rows.filter(r => r.kind === 'branch').map(r => r.headRefName)).toEqual(['new']);
  });
  it('a squash-merged branch older than the merged window is not a Needs a PR', () => {
    const rows = assignLanes(input({
      branches: [b({ branch: 'shipped', pushed: true, aheadOfBase: 4 }), b({ branch: 'fresh', pushed: true, aheadOfBase: 1 })],
      mergedHeads: new Set([`${TERMAG_REPO}:shipped`]),
    }));
    expect(rows.map(r => r.headRefName)).toEqual(['fresh']);
  });
  it('does not claim Needs a PR when the authored search did not answer', () => {
    // Whether the pushed branch already has an open PR is unknown: a Needs a PR row would
    // offer to open a duplicate (2026-12-02). Unpushed work stays listed as In progress.
    const branches = [b({ branch: 'pushed', pushed: true, aheadOfBase: 2 }), b({ branch: 'local', aheadOfBase: 1, dirty: true })];
    const rows = assignLanes(input({ branches, openPrsUnread: true }));
    expect(rows.map(r => [r.headRefName, r.lane])).toEqual([['local', 'in_progress']]);
    // A complete read keeps both (insertion order: both have no lastCommitAt).
    expect(assignLanes(input({ branches })).map(r => [r.headRefName, r.lane]))
      .toEqual([['pushed', 'needs_pr'], ['local', 'in_progress']]);
  });
  it('does not claim Needs a PR for an unchecked head when the merged search is unread', () => {
    const pushed = b({ branch: 'shipped', pushed: true, aheadOfBase: 2 });
    const key = `${TERMAG_REPO.toLowerCase()}:shipped`;
    // The merged-head lookup did not answer for this head: its PR may have merged.
    expect(assignLanes(input({ branches: [pushed], mergedSearchUnread: true }))).toEqual([]);
    // Answered for, without a merged PR: Needs a PR is true even though the search missed.
    expect(assignLanes(input({ branches: [pushed], mergedSearchUnread: true, mergedHeadsChecked: new Set([key]) }))
      .map(r => [r.headRefName, r.lane])).toEqual([['shipped', 'needs_pr']]);
  });
});

describe('linkWorkstream', () => {
  it('links a unique branch match', () => {
    expect(linkWorkstream(TERMAG_REPO, 'feat', 'main', [ws('feat'), ws('other')])).toEqual({ projectId: 'p1', projectName: 'termag', workstream: 'feat' });
  });
  it('refuses to guess between two', () => {
    expect(linkWorkstream(TERMAG_REPO, 'feat', 'main', [ws('feat'), ws('feat', { projectId: 'p2' })])).toBeNull();
  });
  it('prefers a workstream whose repository is known to match', () => {
    const got = linkWorkstream(TERMAG_REPO, 'feat', 'main', [ws('feat'), ws('feat', { projectId: 'p2', repo: 'Example-Org/termag' })]);
    expect(got?.projectId).toBe('p2');
  });
  it('never links on a known other repository', () => {
    expect(linkWorkstream(TERMAG_REPO, 'feat', 'main', [ws('feat', { repo: 'example-org/webapp' })])).toBeNull();
  });
  it('never links base branches', () => {
    expect(linkWorkstream(TERMAG_REPO, 'main', 'main', [ws('main')])).toBeNull();
    expect(linkWorkstream(TERMAG_REPO, 'release', 'release', [ws('release')])).toBeNull();
  });
});

describe('assignLanes', () => {
  it('review requests go to needs_my_review, never the viewer\'s own', () => {
    const rows = assignLanes(input({
      reviewRequested: [open({ number: 5, author: 'someone', requestedReviewers: ['me', 'termag-team'] }), open({ number: 6, author: 'me' })],
    }));
    expect(rows.map(r => [r.number, r.lane])).toEqual([[5, 'needs_my_review']]);
    expect(rows[0].waitingOn).toEqual(['me', 'termag-team']);
  });
  it('puts a request that names the viewer in needs_my_review and a team-only one in team_review, unknown counting as mine', () => {
    const rows = assignLanes(input({
      reviewRequested: [
        open({ number: 5, author: 'a', requestedYou: true }), open({ number: 6, author: 'b', requestedYou: false }), open({ number: 7, author: 'c' }),
      ],
      authored: [open({ number: 8 })],
    }));
    const by = new Map(rows.map(r => [r.number, r]));
    expect([5, 6, 7].map(n => [by.get(n)!.lane, by.get(n)!.askedYou])).toEqual([['needs_my_review', true], ['team_review', false], ['needs_my_review', true]]);
    expect(by.get(8)).not.toHaveProperty('askedYou');
  });
  it("a review lane's row carries who reviewed it, and every open row GitHub's review decision", () => {
    const reviewers = { approved: ['alice'], changes: [], commented: [], botsApproved: [], botsChanges: [] };
    const rows = assignLanes(input({
      reviewRequested: [open({ number: 5, author: 'a', reviewDecision: 'APPROVED', reviewers }), open({ number: 6, author: 'b' })],
      authored: [open({ number: 8, reviewDecision: 'APPROVED' })],
    }));
    const by = new Map(rows.map(r => [r.number, r]));
    expect([by.get(5)!.reviewDecision, by.get(5)!.reviewers]).toEqual(['APPROVED', reviewers]);
    expect([by.get(6)!.reviewDecision, by.get(6)!.reviewers]).toEqual([null, null]);
    expect(by.get(8)).not.toHaveProperty('reviewers');
    // Every open row has GitHub's decision: a review group's member of your own is an authored-lane row.
    expect(by.get(8)!.reviewDecision).toBe('APPROVED');
  });
  it('a PR in two searches appears once, as authored', () => {
    const rows = assignLanes(input({ authored: [open({ number: 7 })], reviewRequested: [open({ number: 7, author: 'someone' })] }));
    expect(rows).toHaveLength(1);
    expect(rows[0].lane).toBe('ready_to_merge');
  });
  it('carries failing and pending check names', () => {
    const rows = assignLanes(input({ authored: [open({
      checkRollup: 'FAILURE',
      checks: [{ name: 'Bugbot', state: 'failed' }, { name: 'ci', state: 'pending' }, { name: 'lint', state: 'passed' }],
    })] }));
    expect(rows[0]).toMatchObject({ lane: 'checks', failingChecks: ['Bugbot'], pendingChecks: ['ci'] });
  });
  it('attaches deploy state to termag merges only', () => {
    const deploy = { state: 'deployed', boxes: 0, boxesUnknown: 0 } as const;
    const rows = assignLanes(input({
      merged: [merged(), merged({ repo: 'example-org/webapp', number: 3 })],
      deploys: new Map([[prKey(TERMAG_REPO, 2), deploy], [prKey('example-org/webapp', 3), deploy]]),
    }));
    expect(rows.find(r => r.number === 2)).toMatchObject({ lane: 'deployed', deploy });
    expect(rows.find(r => r.number === 3)).toMatchObject({ lane: 'merged', deploy: null });
  });
  it('links rows to workstreams and sorts newest first', () => {
    const rows = assignLanes(input({
      authored: [open({ number: 1, updatedAt: '2026-10-01T00:00:00Z' }), open({ number: 2, headRefName: 'x', updatedAt: '2026-10-05T00:00:00Z' })],
      workstreams: [ws('feat')],
    }));
    expect(rows.map(r => r.number)).toEqual([2, 1]);
    expect(rows[1].workstream?.workstream).toBe('feat');
    expect(rows[0].workstream).toBeNull();
  });
  it('review rows carry where Devin would run', () => {
    const rows = assignLanes(input({
      reviewRequested: [
        open({ number: 5, author: 'someone', headRefName: 'their-branch', requestedAt: '2026-10-08T00:00:00Z' }),
        open({ number: 6, author: 'someone', repo: 'example-org/webapp', headRefName: 'x' }),
      ],
      workstreams: [ws('main', { repo: TERMAG_REPO }), ws('feat', { repo: TERMAG_REPO })],
    }));
    expect(rows.find(r => r.number === 5)).toMatchObject({
      requestedAt: '2026-10-08T00:00:00Z', reviewTarget: { projectId: 'p1', workstream: 'main' },
    });
    expect(rows.find(r => r.number === 6)?.reviewTarget).toBeNull();
  });
  it('team review rows carry the same review fields', () => {
    const rows = assignLanes(input({
      reviewRequested: [open({ number: 9, author: 'someone', requestedYou: false, requestedAt: '2026-10-08T00:00:00Z' })],
      workstreams: [ws('main', { repo: TERMAG_REPO })],
    }));
    expect(rows[0]).toMatchObject({ lane: 'team_review', requestedAt: '2026-10-08T00:00:00Z', reviewTarget: { projectId: 'p1', workstream: 'main' } });
  });
  it('groupByLane returns every lane in order', () => {
    const lanes = groupByLane(assignLanes(input({ authored: [open()] })));
    expect(lanes.map(l => l.id)).toEqual(LANES.map(l => l.id));
    expect(lanes.find(l => l.id === 'ready_to_merge')?.rows).toHaveLength(1);
  });
});

describe('checksFailed (check names unread)', () => {
  it('a red rollup with no check names still marks the row as failing', () => {
    const [row] = assignLanes(input({ authored: [open({ checkRollup: 'FAILURE', checks: [] })] }));
    expect(row).toMatchObject({ lane: 'checks', failingChecks: [], checksFailed: true });
  });
  it('named failures and green or pending rollups', () => {
    const named = assignLanes(input({ authored: [open({ checkRollup: 'FAILURE', checks: [{ name: 'ci', state: 'failed' }] })] }))[0];
    expect(named).toMatchObject({ failingChecks: ['ci'], checksFailed: true });
    expect(assignLanes(input({ authored: [open({ checkRollup: 'PENDING', checks: [] })] }))[0].checksFailed).toBe(false);
    expect(assignLanes(input({ authored: [open()] }))[0].checksFailed).toBe(false);
  });
});

describe('a multi-repo workstream', () => {
  it('links one PR per repository to the same workstream, and lists each repository\'s unPRed branch', () => {
    const wsOf = (repo: string) => ws('feat', { projectName: 'acme', repo });
    const branch = (repo: string): BranchState => ({
      repo, branch: 'feat', baseBranch: 'main', aheadOfBase: 1, pushed: true, dirty: false, lastCommitAt: null,
      workstream: { projectId: 'p1', projectName: 'acme', workstream: 'feat' },
    });
    const rows = assignLanes(input({
      authored: [open({ repo: 'acme/web', number: 7 }), open({ repo: 'acme/api', number: 9 })],
      branches: [branch('acme/web'), branch('acme/api'), branch('acme/cli')],
      workstreams: [wsOf('acme/web'), wsOf('acme/api'), wsOf('acme/cli')],
    }));
    const link = { projectId: 'p1', projectName: 'acme', workstream: 'feat' };
    expect(rows.filter(r => r.kind === 'pr').map(r => [r.repo, r.workstream])).toEqual(expect.arrayContaining([['acme/web', link], ['acme/api', link]]));
    expect(rows.filter(r => r.kind === 'branch').map(r => [r.repo, r.lane])).toEqual([['acme/cli', 'needs_pr']]);
  });
});
