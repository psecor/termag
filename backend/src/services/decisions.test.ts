import { describe, expect, it } from 'vitest';
import {
  DECISION_STATUSES,
  DecisionsParseError,
  MAX_DECISIONS_BYTES,
  filterDecisions,
  generateDecisionsTable,
  generatePRTable,
  parseDecisions,
  serializeDecisions,
  sortDecisionsForReview,
  updateDecisionsThread,
  updateDecisionStatus,
  type DecisionStatus,
} from './decisions';

function decisionSource(
  number: number,
  status: DecisionStatus = 'open',
  extraMetadata = '',
  logged = `2026-12-${String((number % 28) + 1).padStart(2, '0')}T10:00:00Z`,
): string {
  const id = `D-${String(number).padStart(3, '0')}`;
  return `## ${id} Decision ${number}\n`
    + `- status: ${status}\n`
    + '- decided-by: agent\n'
    + '- reversible: yes\n'
    + '- affects: backend, frontend\n'
    + `- logged: ${logged}\n`
    + extraMetadata
    + '\n**Context.**\n'
    + `Context for ${id}.\n\n`
    + '**Options.**\n'
    + '1. Keep the current behavior.\n'
    + '2. Change it.\n\n'
    + '**Choice.**\n'
    + 'Change it.\n\n'
    + '**If overridden.**\n'
    + 'Record the reason.\n\n';
}

function documentSource(count = 2): string {
  return '---\npr: 123\nrepo: example-org/termag\nbranch: feature/decisions\nthread: thread-abc\n---\n'
    + '# Decision log\n\nUnrelated introduction.\n\n'
    + Array.from({ length: count }, (_, index) => decisionSource(index + 1)).join('')
    + 'Unrelated trailing text.\n';
}

describe('parseDecisions and serializeDecisions', () => {
  it('round trips source exactly and parses every field', () => {
    const markdown = '---\npr: 123\nrepo: example-org/termag\nbranch: feature/decisions\nthread: thread-abc\n---\n'
      + '# Decisions\n\n'
      + decisionSource(3, 'superseded', '- superseded-by: D-004\n- revised: 2026-12-08T12:00:00Z\n- note: Replaced after review\n')
      + 'Trailing prose.\n';

    const document = parseDecisions(markdown, 123);

    expect(document).toMatchObject({ pr: 123, repo: 'example-org/termag', branch: 'feature/decisions', thread: 'thread-abc' });
    expect(document.entries).toHaveLength(1);
    expect(document.entries[0]).toMatchObject({
      id: 'D-003',
      title: 'Decision 3',
      status: 'superseded',
      decidedBy: 'agent',
      reversible: 'yes',
      affects: 'backend, frontend',
      context: 'Context for D-003.',
      options: ['Keep the current behavior.', 'Change it.'],
      choice: 'Change it.',
      ifOverridden: 'Record the reason.\n\nTrailing prose.',
      supersededBy: 'D-004',
      revised: '2026-12-08T12:00:00Z',
      note: 'Replaced after review',
    });
    expect(serializeDecisions(document)).toBe(markdown);
  });

  it('keeps source spans out of the JSON representation', () => {
    const serialized = JSON.stringify(parseDecisions(documentSource(1)));
    expect(serialized).not.toContain('source');
    expect(serialized).not.toContain('preamble');
    expect(JSON.parse(serialized)).toMatchObject({ pr: 123, branch: 'feature/decisions', thread: 'thread-abc' });
  });

  it.each(DECISION_STATUSES)('parses and updates the %s status', status => {
    const document = parseDecisions(documentSource(1));
    const updated = updateDecisionStatus(serializeDecisions(document), 'D-001', { status });
    expect(parseDecisions(updated).entries[0].status).toBe(status);
  });

  it('accepts the verdict-style update signature', () => {
    const updated = updateDecisionStatus(documentSource(1), 'D-001', 'superseded', {
      note: 'Reviewer note',
      supersededBy: 'D-002',
    });
    expect(parseDecisions(updated).entries[0]).toMatchObject({
      status: 'superseded',
      note: 'Reviewer note',
      supersededBy: 'D-002',
    });
  });

  it('accepts a string expected PR and rejects a mismatch', () => {
    expect(parseDecisions(documentSource(), '#123').entries).toHaveLength(2);
    expect(() => parseDecisions(documentSource(), 124)).toThrow('Decisions belong to PR 123, not 124');
  });

  it('validates the expected repository case-insensitively', () => {
    expect(parseDecisions(documentSource(), 123, 'Example-Org/Termag').repo).toBe('example-org/termag');
    expect(() => parseDecisions(documentSource().replace('repo: example-org/termag', 'repo: Example-Org/Termag')))
      .toThrow('Front matter repo must be owner/repo in lowercase');
    expect(() => parseDecisions(documentSource(), 123, 'example-org/other'))
      .toThrow('Decisions belong to repository example-org/termag, not example-org/other');
    expect(() => updateDecisionStatus(documentSource(1), 'D-001', { status: 'approved' }, 123, 'example-org/other'))
      .toThrow('Decisions belong to repository example-org/termag');
  });

  it('parses an agent model and preserves entries without one', () => {
    const withModel = parseDecisions(documentSource(1).replace('- decided-by: agent', '- decided-by: agent (opus 5.5)'));
    expect(withModel.entries[0]).toMatchObject({ decidedBy: 'agent', decidedByModel: 'opus 5.5' });
    const withoutModel = parseDecisions(documentSource(1));
    expect(withoutModel.entries[0].decidedBy).toBe('agent');
    expect(withoutModel.entries[0].decidedByModel).toBeUndefined();
  });

  it('accepts a person without a model and a model id containing parentheses', () => {
    const person = parseDecisions(documentSource(1).replace('- decided-by: agent', '- decided-by: person'));
    expect(person.entries[0]).toMatchObject({ decidedBy: 'person' });
    expect(person.entries[0].decidedByModel).toBeUndefined();
    const nested = parseDecisions(documentSource(1).replace('- decided-by: agent', '- decided-by: agent (opus 5.5 (fast))'));
    expect(nested.entries[0].decidedByModel).toBe('opus 5.5 (fast)');
    expect(() => parseDecisions(documentSource(1).replace('- decided-by: agent', '- decided-by: person (opus 5.5)')))
      .toThrow('only agent may name a model');
  });

  it('accepts inline section text and an inline first option', () => {
    const markdown = documentSource(1)
      .replace('**Context.**\nContext for D-001.', '**Context.** Inline context.')
      .replace('**Options.**\n1. Keep the current behavior.', '**Options.** 1. Inline first option.')
      .replace('**Choice.**\nChange it.', '**Choice.** Inline choice.')
      .replace('**If overridden.**\nRecord the reason.', '**If overridden.** Inline override cost.');
    const document = parseDecisions(markdown, 123, 'example-org/termag');

    expect(document.entries[0]).toMatchObject({
      context: 'Inline context.',
      options: ['Inline first option.', 'Change it.'],
      choice: 'Inline choice.',
      ifOverridden: 'Inline override cost.\n\nUnrelated trailing text.',
    });
    expect(serializeDecisions(document)).toBe(markdown);
  });
});

describe('decision validation', () => {
  it.each([
    ['missing front matter', '# Decisions\n', 'must start with YAML-like front matter'],
    ['unterminated front matter', '---\npr: 123\n', 'missing its closing ---'],
    ['invalid PR', '---\npr: nope\nbranch: b\nthread: t\n---\n', 'pr must be a positive integer'],
    ['missing repo', '---\npr: 123\nbranch: b\nthread: t\n---\n', 'repo must be owner/repo'],
    ['invalid repo', '---\npr: 123\nrepo: termag\nbranch: b\nthread: t\n---\n', 'repo must be owner/repo'],
    ['missing branch', '---\npr: 123\nrepo: example-org/termag\nthread: t\n---\n', 'branch is required'],
    ['missing thread', '---\npr: 123\nrepo: example-org/termag\nbranch: b\n---\n', 'thread is required'],
  ])('rejects %s', (_name, markdown, message) => {
    expect(() => parseDecisions(markdown)).toThrow(message);
  });

  it('reports invalid metadata and duplicate decisions', () => {
    expect(() => parseDecisions(documentSource().replace('- status: open', '- status: maybe')))
      .toThrow('D-001 has invalid status "maybe"');
    expect(() => parseDecisions(documentSource().replace('- decided-by: agent', '- decided-by: nobody')))
      .toThrow('decided-by must be agent, user, or person');
    expect(() => parseDecisions(documentSource().replace('- reversible: yes', '- reversible: sometimes')))
      .toThrow('reversible must be yes, no, or costly');
    expect(() => parseDecisions(documentSource().replace('- logged:', '- date:')))
      .toThrow('missing metadata "logged"');
    expect(() => parseDecisions(documentSource(1) + decisionSource(1))).toThrow('Duplicate decision D-001');
  });

  it('rejects missing sections and malformed options', () => {
    expect(() => parseDecisions(documentSource().replace('**Choice.**', '**Decision.**')))
      .toThrow('D-001 is missing its Choice section');
    expect(() => parseDecisions(documentSource().replace('1. Keep the current behavior.', 'Keep the current behavior.')))
      .toThrow('Options must be a numbered list');
  });

  it('caps UTF-8 input at 1 MiB', () => {
    const oversized = '---\npr: 123\nrepo: example-org/termag\nbranch: b\nthread: t\n---\n' + 'é'.repeat(MAX_DECISIONS_BYTES);
    expect(() => parseDecisions(oversized)).toThrow(`${MAX_DECISIONS_BYTES}-byte limit`);
  });

  it('uses a typed error with a line for malformed front matter', () => {
    try {
      parseDecisions('---\nnot front matter\n---\n');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DecisionsParseError);
      expect(error).toMatchObject({ line: 2 });
    }
  });

  it('reports an entry-relative line for malformed initial metadata', () => {
    try {
      parseDecisions(documentSource(1).replace('- status: open', 'status: open'));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DecisionsParseError);
      expect(error).toMatchObject({ line: 1 });
    }
  });
});

describe('updateDecisionsThread', () => {
  it('replaces only the front matter thread and preserves the entries', () => {
    const markdown = documentSource(2);
    const updated = updateDecisionsThread(markdown, 'replacement-thread', 123, 'example-org/termag');
    expect(parseDecisions(updated).thread).toBe('replacement-thread');
    expect(parseDecisions(updated).entries.map(entry => entry.source))
      .toEqual(parseDecisions(markdown).entries.map(entry => entry.source));
    expect(updated).toContain('repo: example-org/termag\nbranch: feature/decisions\nthread: replacement-thread\n---');
  });

  it('validates the target and a single-line replacement', () => {
    expect(() => updateDecisionsThread(documentSource(), 'next\nthread')).toThrow('single-line');
    expect(() => updateDecisionsThread(documentSource(), 'next', 123, 'example-org/other'))
      .toThrow('Decisions belong to repository');
  });
});

describe('updateDecisionStatus', () => {
  it('changes only the targeted metadata and preserves unrelated text', () => {
    const markdown = documentSource();
    const updated = updateDecisionStatus(markdown, 'D-002', {
      status: 'superseded',
      note: 'Use the second approach',
      supersededBy: 'D-003',
      revised: '2026-12-08T13:00:00Z',
    });
    const before = parseDecisions(markdown);
    const after = parseDecisions(updated);

    expect(after.entries[0].source).toBe(before.entries[0].source);
    expect(after.entries[1]).toMatchObject({
      status: 'superseded',
      note: 'Use the second approach',
      supersededBy: 'D-003',
      revised: '2026-12-08T13:00:00Z',
    });
    expect(updated.startsWith(markdown.slice(0, markdown.indexOf('## D-001')))).toBe(true);
    expect(updated.endsWith('Unrelated trailing text.\n')).toBe(true);
  });

  it('replaces existing optional fields without disturbing other metadata', () => {
    const markdown = documentSource(1).replace(
      '- logged: 2026-12-02T10:00:00Z\n',
      '- logged: 2026-12-02T10:00:00Z\n- note: Old note\n- superseded-by: D-009\n',
    );
    const updated = updateDecisionStatus(markdown, 'D-001', {
      status: 'overridden',
      note: 'New $& $1 note',
      supersededBy: 'D-010',
    });
    expect(updated).toContain('- status: overridden\n');
    expect(updated).toContain('- note: New $& $1 note\n');
    expect(updated).toContain('- superseded-by: D-010\n');
    expect(updated).not.toContain('Old note');
    expect(updated).toContain('- logged: 2026-12-02T10:00:00Z\n');
  });

  it('preserves both changes across sequential concurrent-style updates', () => {
    const original = documentSource(120);
    const first = updateDecisionStatus(original, 'D-001', { status: 'approved', note: 'First update' });
    const second = updateDecisionStatus(first, 'D-120', {
      status: 'escalated',
      note: 'Second update',
      revised: '2026-12-08T14:00:00Z',
    });
    const document = parseDecisions(second);

    expect(document.entries[0]).toMatchObject({ id: 'D-001', status: 'approved', note: 'First update' });
    expect(document.entries[119]).toMatchObject({
      id: 'D-120',
      status: 'escalated',
      note: 'Second update',
      revised: '2026-12-08T14:00:00Z',
    });
    expect(document.entries[1].source).toBe(parseDecisions(original).entries[1].source);
  });

  it('rejects unknown ids and invalid updates', () => {
    expect(() => updateDecisionStatus(documentSource(), 'D-999', { status: 'open' })).toThrow('Unknown decision');
    expect(() => updateDecisionStatus(documentSource(), 'D-001', {
      status: 'superseded',
      supersededBy: 'another decision',
    })).toThrow('supersededBy must be a decision id');
    expect(() => updateDecisionStatus(documentSource(), 'D-001', {
      status: 'open',
      note: 'first line\nsecond line',
    })).toThrow('must be single-line values');
  });
});

describe('review views', () => {
  it('sorts actionable decisions first, then by newest logged date', () => {
    const document = parseDecisions('---\npr: 123\nrepo: example-org/termag\nbranch: b\nthread: t\n---\n'
      + decisionSource(1, 'moot', '', '2026-12-01T00:00:00Z')
      + decisionSource(2, 'overridden', '', '2026-12-02T00:00:00Z')
      + decisionSource(3, 'open', '', '2026-12-03T00:00:00Z')
      + decisionSource(4, 'escalated', '', '2026-12-04T00:00:00Z')
      + decisionSource(5, 'open', '', '2026-12-05T00:00:00Z')
      + decisionSource(6, 'superseded', '', '2026-12-06T00:00:00Z')
      + decisionSource(7, 'approved', '', '2026-12-07T00:00:00Z'));

    expect(sortDecisionsForReview(document.entries).map(decision => decision.id)).toEqual([
      'D-004', 'D-005', 'D-003', 'D-002', 'D-007', 'D-006', 'D-001',
    ]);
    expect(document.entries.map(decision => decision.id)).toEqual([
      'D-001', 'D-002', 'D-003', 'D-004', 'D-005', 'D-006', 'D-007',
    ]);
    expect(filterDecisions(document.entries, ['open', 'escalated']).map(decision => decision.id))
      .toEqual(['D-003', 'D-004', 'D-005']);
  });

  it('generates a PR table with escaped cells and review ordering', () => {
    const markdown = documentSource(2).replace('Decision 1', 'Decision | one');
    const document = parseDecisions(markdown);
    const table = generateDecisionsTable(document);

    expect(table).toContain('Decisions for PR #123');
    expect(table).toContain('| Decision | Title | Status | Decided by | Reversible | Affects | Logged |');
    expect(table).toContain('| D-001 | Decision \\| one | open | agent | yes | backend, frontend |');
    expect(table.indexOf('D-002')).toBeLessThan(table.indexOf('D-001'));
    expect(generatePRTable(document)).toBe(table);
  });

  it('handles 120 entries without changing source order', () => {
    const markdown = documentSource(120);
    const document = parseDecisions(markdown);

    expect(document.entries).toHaveLength(120);
    expect(document.entries[0].id).toBe('D-001');
    expect(document.entries[119].id).toBe('D-120');
    expect(serializeDecisions(document)).toBe(markdown);
    expect(generateDecisionsTable(document).split('\n')).toHaveLength(124);
  });
});
