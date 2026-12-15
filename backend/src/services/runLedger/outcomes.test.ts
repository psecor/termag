import { describe, expect, it } from 'vitest';
import { ciPending, linksOf, markerOf, signalsOf, taskTypeOfTitle, type OutcomeNode } from './outcomes';

const LISTS = { agentLogins: ['devin-ai-integration[bot]', 'cursor[bot]', 'claude[bot]'], botLogins: [] };

describe('taskTypeOfTitle', () => {
  it("maps a title's conventional type as termag-pr-create does", () => {
    const cases: Array<[string, string]> = [
      ['feat(chat): x', 'feature'], ['fix: x', 'fix'], ['revert: x', 'fix'], ['Revert "feat: x"', 'fix'], ['perf(chat)!: x', 'perf'],
      ['docs(site): x', 'docs'], ['test: x', 'test'], ['refactor: x', 'refactor'], ['ci: x', 'chore'], ['build(deps): x', 'chore'],
      ['FEAT: x', 'feature'], ['Chat: x', 'other'], ['no type', 'other'],
    ];
    for (const [title, want] of cases) expect(taskTypeOfTitle(title), title).toBe(want);
  });
});

describe('markerOf', () => {
  const body = (line: string) => `<!-- TERMAG_PR_BODY_BEGIN -->\nx\n<!-- TERMAG_PR_BODY_END -->\n\n${line}\n<sub>Opened from termag</sub>\n`;

  it("reads the marker's model, effort and task", () => {
    expect(markerOf(body('<!-- termag: box=i-1 project=p model=claude-opus-5-5 effort=high task=fix -->')))
      .toEqual({ termagMarker: true, markerModel: 'claude-opus-5-5', markerEffort: 'high', markerTask: 'fix' });
  });

  it('knows an older marker, with none of the three, from no marker', () => {
    expect(markerOf(body('<!-- termag: box=i-1 project=p ask=thr1 -->'))).toEqual({ termagMarker: true, markerModel: null, markerEffort: null, markerTask: null });
    expect(markerOf('plain body').termagMarker).toBe(false);
    expect(markerOf(null).termagMarker).toBe(false);
  });

  it('drops a task off the list', () => {
    expect(markerOf(body('<!-- termag: box=b project=p task=bogus -->')).markerTask).toBeNull();
  });

  it('reads the wrapper metadata even when a bot appends a lookalike', () => {
    const wrapped = body('<!-- termag: box=b project=p model=actual effort=low task=fix -->');
    const lookalike = '<!-- termag: box=x project=y model=quoted effort=high task=docs -->';
    expect(markerOf(`${wrapped}\n${lookalike}\n`))
      .toEqual({ termagMarker: true, markerModel: 'actual', markerEffort: 'low', markerTask: 'fix' });
    expect(markerOf(`Legacy body\n  ${lookalike}\r\n`).markerModel).toBe('quoted');
  });

  it('recovers unique metadata after a note and before the footer', () => {
    const actual = '<!-- termag: box=b project=p model=actual task=fix -->';
    const lookalike = '<!-- termag: box=x project=y model=quoted task=docs -->';
    const wrapped = body(`Maintainer note: verified on staging\n\n${actual}`);
    expect(markerOf(`${wrapped}\n${lookalike}\n`)).toMatchObject({ termagMarker: true, markerModel: 'actual', markerTask: 'fix' });
    expect(markerOf(body(`Maintainer note\n${actual}\n${lookalike}`)).termagMarker).toBe(false);
    expect(markerOf(`${body('Maintainer note')}\n${lookalike}\n`).termagMarker).toBe(false);
    expect(markerOf(wrapped.replace('<sub>Opened from termag</sub>\n', '')).markerTask).toBe('fix');
    const example = `Maintainer note\n\`\`\`md\n${lookalike}\n\`\`\`\n`;
    expect(markerOf(body(example).replace('<sub>Opened from termag</sub>\n', '')).termagMarker).toBe(false);
    expect(markerOf(body(`${example}${actual}`)).markerTask).toBe('fix');
    expect(markerOf(body(`- \`\`\`md\n  Example\n  \`\`\`\n${actual}`)).markerTask).toBe('fix');
  });
});

describe('linksOf', () => {
  const at = (title: string, body: string, number = 50) => linksOf({ repo: 'Example-Org/Termag', number, title, body });

  it("reads the termag-pr skill's lines as trailers, across repos too", () => {
    const { links } = at('fix(chat): x', 'Summary.\n\nFixes: #12 ("feat: y")\nFollow-up to #13 ("feat: z")\nFixes: example-org/webapp#7 ("fix: w")');
    expect(links).toEqual([
      { toRepo: 'example-org/termag', toNumber: 12, kind: 'fixes', source: 'trailer' },
      { toRepo: 'example-org/termag', toNumber: 13, kind: 'follow-up', source: 'trailer' },
      { toRepo: 'example-org/webapp', toNumber: 7, kind: 'fixes', source: 'trailer' },
    ]);
  });

  it('reads other mentions as body links, a trailer for the same PR winning', () => {
    const { links } = at('fix: x', 'This fixes #20, a regression from #21, and is a follow-up to #22.\n\nFixes: #20');
    expect(links).toEqual(expect.arrayContaining([
      { toRepo: 'example-org/termag', toNumber: 20, kind: 'fixes', source: 'trailer' },
      { toRepo: 'example-org/termag', toNumber: 21, kind: 'fixes', source: 'body' },
      { toRepo: 'example-org/termag', toNumber: 22, kind: 'follow-up', source: 'body' },
    ]));
    expect(links).toHaveLength(3);
  });

  it("reads GitHub's Revert, by PR and by merge commit", () => {
    const sha = 'a'.repeat(40);
    const r = at('Revert "feat: y"', `Reverts example-org/termag#12\n\nThis reverts commit ${sha}.`);
    expect(r.links).toEqual([{ toRepo: 'example-org/termag', toNumber: 12, kind: 'reverts', source: 'revert' }]);
    expect(r.revertShas).toEqual([sha]);
  });

  it('ignores a number past what Postgres stores, which anyone can type into a PR', () => {
    expect(at('fix: x', 'Fixes: #2147483648\nFixes: #2147483647\nReverts example-org/termag#99999999999').links).toEqual([
      { toRepo: 'example-org/termag', toNumber: 2147483647, kind: 'fixes', source: 'trailer' },
    ]);
  });

  it('never links a PR to itself, and ignores a bare number or a plain mention', () => {
    expect(at('fix: x', 'Fixes: #50\nSee #9 and the follow-ups.', 50).links).toEqual([]);
  });
});

function node(over: Partial<OutcomeNode> = {}): OutcomeNode {
  const commit = (oid: string, message: string, suites: OutcomeNode['commits']['nodes'][number]['commit']['checkSuites']['nodes']) => ({ commit: { oid, message, checkSuites: { nodes: suites } } });
  const ok = (names: string[]) => ({ status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { nodes: names.map(name => ({ name })) } });
  return {
    id: 'PR_1', number: 1, title: 'feat: x', body: '', createdAt: '2026-11-01T00:00:00Z', mergedAt: '2026-11-02T00:00:00Z', repository: { nameWithOwner: 'example-org/termag' },
    reviews: { nodes: [
      { author: { login: 'cursor', __typename: 'Bot' }, state: 'COMMENTED', commit: { oid: 'c1' } },
      { author: { login: 'devin-ai-integration', __typename: 'Bot' }, state: 'COMMENTED', commit: { oid: 'c1' } },
      { author: { login: 'alice', __typename: 'User' }, state: 'CHANGES_REQUESTED', commit: { oid: 'c2' } },
      { author: { login: 'me', __typename: 'User' }, state: 'COMMENTED', commit: { oid: 'c3' } },
      { author: { login: 'alice', __typename: 'User' }, state: 'APPROVED', commit: { oid: 'c3' } },
    ] },
    reviewThreads: { nodes: [
      { comments: { nodes: [{ author: { login: 'cursor', __typename: 'Bot' } }] } },
      { comments: { nodes: [{ author: { login: 'cursor', __typename: 'Bot' } }] } },
      { comments: { nodes: [{ author: { login: 'devin-ai-integration', __typename: 'Bot' } }] } },
      { comments: { nodes: [{ author: { login: 'alice', __typename: 'User' } }] } },
      { comments: { nodes: [{ author: { login: 'me', __typename: 'User' } }] } },
    ] },
    commits: { totalCount: 4, nodes: [
      commit('c0', 'feat: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>', []),
      commit('c1', 'fix: y\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>', [ok(['backend', 'frontend', 'backend'])]),
      commit('c2', "Merge branch 'main' into x", [ok(['backend'])]),
      commit('c3', 'a hand edit', [{ status: 'COMPLETED', conclusion: 'FAILURE', checkRuns: { nodes: [{ name: 'tui' }] } }]),
    ] },
    ...over,
  };
}

describe('signalsOf', () => {
  it("counts a PR's rounds, people's reviews and threads, bot findings, commits and CI", () => {
    expect(signalsOf(node(), { authorLogin: 'Me', agentPr: true, lists: LISTS })).toEqual({
      reviewRounds: 3, // c1, c2 and c3 (alice approved it); the author's own review counts for none
      humanChangeRequests: 1,
      humanReviewThreads: 1,
      bugbotFindings: 2,
      botFindings: 1,
      commits: 3, // the merge of main left out
      humanCommits: 1, // c3 has no agent trailer
      ciFirstPush: 'pass', // c1, the first head with Actions runs
      ciReruns: 1, // backend ran twice on c1
    });
  });

  it("still counts Bugbot's findings on a PR Cursor's agent opened, which GraphQL also names cursor", () => {
    const s = signalsOf(node(), { authorLogin: 'cursor', agentPr: true, lists: LISTS });
    expect(s.bugbotFindings).toBe(2);
    // A round only Bugbot reviewed still counts.
    const onlyBugbot = node({ reviews: { nodes: [{ author: { login: 'cursor', __typename: 'Bot' }, state: 'COMMENTED', commit: { oid: 'c1' } }] } });
    expect(signalsOf(onlyBugbot, { authorLogin: 'cursor', agentPr: true, lists: LISTS }).reviewRounds).toBe(1);
  });

  it('counts no human commits on a human PR, and fails CI when a suite of the first run failed', () => {
    const s = signalsOf(node({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'c0', message: 'x', checkSuites: { nodes: [
      { status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { nodes: [] } }, { status: 'COMPLETED', conclusion: 'FAILURE', checkRuns: { nodes: [] } },
    ] } } }] } }), { authorLogin: 'me', agentPr: false, lists: LISTS });
    expect(s.humanCommits).toBe(0);
    expect(s.ciFirstPush).toBe('fail');
  });

  it('knows when any suite is still running', () => {
    expect(ciPending(node())).toBe(false);
    expect(ciPending(node({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'c0', message: 'x', checkSuites: { nodes: [{ status: 'QUEUED', conclusion: null, checkRuns: { nodes: [] } }] } } }] } }))).toBe(true);
  });

  it('has no first-push CI when the head had more suites than were read', () => {
    const capped = node({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'c0', message: 'x', checkSuites: { totalCount: 6, nodes: [{ status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { nodes: [] } }] } } }] } });
    expect(signalsOf(capped, { authorLogin: 'me', agentPr: true, lists: LISTS }).ciFirstPush).toBeNull();
  });

  it('has no first-push CI when no head had runs, or they had not finished', () => {
    const none = node({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'c0', message: 'x', checkSuites: { nodes: [] } } }] } });
    expect(signalsOf(none, { authorLogin: 'me', agentPr: true, lists: LISTS }).ciFirstPush).toBeNull();
    const running = node({ commits: { totalCount: 1, nodes: [{ commit: { oid: 'c0', message: 'x', checkSuites: { nodes: [{ status: 'IN_PROGRESS', conclusion: null, checkRuns: { nodes: [] } }] } } }] } });
    expect(signalsOf(running, { authorLogin: 'me', agentPr: true, lists: LISTS }).ciFirstPush).toBeNull();
  });
});
