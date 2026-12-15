import { describe, expect, it } from 'vitest';
import { ANCHOR_MAX_BYTES, BODY_MAX, CommentInputError, movedCommentPath, parseAnchor, parseBody, threadViews, type PageCommentRecord } from './pageComments';

function code(fn: () => unknown): string {
  try { fn(); } catch (err) { return (err as CommentInputError).code; }
  return 'no error';
}

describe('parseBody', () => {
  it('trims, makes line endings \\n and drops control characters', () => {
    expect(parseBody('  hi\r\nthere\u0007 \r ')).toBe('hi\nthere');
  });
  it('refuses empty, non-text and too long bodies', () => {
    expect(code(() => parseBody('   '))).toBe('empty_comment');
    expect(code(() => parseBody(42))).toBe('invalid_comment');
    expect(code(() => parseBody('x'.repeat(BODY_MAX + 1)))).toBe('comment_too_long');
    expect(parseBody('x'.repeat(BODY_MAX))).toHaveLength(BODY_MAX);
  });
});

describe('parseAnchor', () => {
  const full = {
    id: 'goals', path: 'main>section:2>div:3', quote: { exact: 'survives restarts', prefix: 'The ', suffix: ' goal' },
    fp: { tag: 'div', cls: ['card', ''], text: 'Survives restarts', kids: 2 }, at: { x: 0.123456, y: 1 },
  };

  it('keeps the known fields, checked, and drops the rest', () => {
    expect(parseAnchor({ ...full, onclick: 'x', fp: { ...full.fp, style: 'x' } })).toEqual({
      v: 1, id: 'goals', path: 'main>section:2>div:3', quote: { exact: 'survives restarts', prefix: 'The ', suffix: ' goal' },
      fp: { tag: 'div', cls: ['card'], text: 'Survives restarts', kids: 2 }, at: { x: 0.1235, y: 1 },
    });
  });

  it('keeps a label beside a quote only when it is the quote with spaces and dots, at most 600 characters', () => {
    expect(parseAnchor({ quote: { exact: 'Phase 1EU' }, label: 'Phase 1 · EU' })).toEqual({ v: 1, quote: { exact: 'Phase 1EU' }, label: 'Phase 1 · EU' });
    expect(parseAnchor({ path: 'p', label: 'x' })).toEqual({ v: 1, path: 'p' });
    // Other words than the quote: dropped, so a thread is never named with what it doesn't keep (security review, #2613).
    expect(parseAnchor({ quote: { exact: 'Delete the risks section' }, label: 'Fix a typo' })).toEqual({ v: 1, quote: { exact: 'Delete the risks section' } });
    expect(parseAnchor({ quote: { exact: 'ab' }, label: 'a · b c' })).toEqual({ v: 1, quote: { exact: 'ab' } });
    expect(code(() => parseAnchor({ quote: { exact: 'x' }, label: 'x'.repeat(601) }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ quote: { exact: 'x' }, label: 3 }))).toBe('invalid_anchor');
  });

  it('keeps a Markdown block\'s section, a heading slug, and refuses anything else there', () => {
    expect(parseAnchor({ path: 'ol>li:2>p', quote: { exact: '5% of EU traffic' }, under: 'rollout' })).toEqual({ v: 1, path: 'ol>li:2>p', quote: { exact: '5% of EU traffic' }, under: 'rollout' });
    expect(parseAnchor({ quote: { exact: 'x' }, under: 'phase-1_eu-2' }).under).toBe('phase-1_eu-2');
    expect(parseAnchor({ quote: { exact: 'x' }, under: 'überblick' }).under).toBe('überblick');
    expect(parseAnchor({ quote: { exact: 'x' }, under: null })).toEqual({ v: 1, quote: { exact: 'x' } });
    // A trailing line break too: without the m flag, JavaScript's $ is only the end of the input (Bugbot).
    for (const under of ['', 'two words', 'a<b', 'x'.repeat(201), 3, ['rollout'], 'rollout\n', 'rollout\r', 'rollout\u2028', 'rollout\u2029']) {
      expect(code(() => parseAnchor({ quote: { exact: 'x' }, under }))).toBe('invalid_anchor');
    }
    // Alone it finds nothing: still an id, a path or a quote.
    expect(code(() => parseAnchor({ under: 'rollout' }))).toBe('invalid_anchor');
  });

  it('needs an id, a path or a quote', () => {
    expect(code(() => parseAnchor({ fp: { tag: 'p' } }))).toBe('invalid_anchor');
    expect(parseAnchor({ quote: { exact: 'x' } })).toEqual({ v: 1, quote: { exact: 'x' } });
  });

  it('refuses a malformed path, tag, fraction or count', () => {
    expect(code(() => parseAnchor({ path: 'div>p:0' }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ path: 'div > p' }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ path: 'div>"x"' }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ id: 'a', fp: { tag: 'DIV' } }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ id: 'a', at: { x: 2, y: 0 } }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ id: 'a', fp: { tag: 'p', kids: 1.5 } }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor(['a']))).toBe('invalid_anchor');
    expect(code(() => parseAnchor(null))).toBe('invalid_anchor');
  });

  it('caps every field, and the whole', () => {
    expect(code(() => parseAnchor({ id: 'x'.repeat(201) }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ quote: { exact: 'x'.repeat(501) } }))).toBe('invalid_anchor');
    expect(code(() => parseAnchor({ id: 'a', fp: { tag: 'p', cls: Array.from({ length: 17 }, () => 'c') } }))).toBe('invalid_anchor');
    // Every field at its cap still fits in ASCII; wide characters are what can outgrow the whole.
    const w = (n: number) => '\u20ac'.repeat(n);
    const big = { id: w(200), quote: { exact: w(500) }, fp: { tag: 'p', cls: Array.from({ length: 16 }, () => w(64)), text: w(160) } };
    expect(Buffer.byteLength(JSON.stringify(big)) > ANCHOR_MAX_BYTES).toBe(true);
    expect(code(() => parseAnchor(big))).toBe('invalid_anchor');
  });

  it('keeps a quote\'s prefix and suffix spaces, and drops control characters', () => {
    expect(parseAnchor({ quote: { exact: ' a\u0000b ', prefix: ' x ', suffix: '\n' } })).toEqual({ v: 1, quote: { exact: 'ab', prefix: ' x ', suffix: '\n' } });
  });
});

describe('threadViews', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 24, 12, 0, s));
  const row = (o: Partial<PageCommentRecord> & { id: string }): PageCommentRecord => ({
    spaceId: 's', targetKind: 'file', path: 'plan.html', threadId: null, anchor: { id: 'goals' }, body: 'b',
    authorUserId: 'alice', actorInstanceId: null, createdAt: at(0), resolvedAt: null, resolvedById: null, ...o,
  });
  const names = { person: (id: string) => id.toUpperCase(), box: (id: string) => (id === 'box1' ? 'alice-box' : null) };

  it('groups replies under their thread, oldest first, and says who may remove each', () => {
    const rows = [
      row({ id: 'r2', threadId: 't1', anchor: null, authorUserId: 'bob', createdAt: at(3) }),
      row({ id: 't1', createdAt: at(1), resolvedAt: at(4), resolvedById: 'bob' }),
      row({ id: 'r1', threadId: 't1', anchor: null, actorInstanceId: 'box1', createdAt: at(2) }),
      row({ id: 'orphan', threadId: 'gone', anchor: null }),
    ];
    const [t] = threadViews(rows, names, { userId: 'bob', moderator: false });
    expect(t).toMatchObject({
      id: 't1', anchor: { v: 1, id: 'goals' }, author: { userId: 'alice', name: 'ALICE' }, canRemove: false,
      resolved: { at: at(4).toISOString(), by: { userId: 'bob', name: 'BOB' } },
    });
    expect(t.replies.map(r => [r.id, r.author, r.canRemove])).toEqual([
      ['r1', { userId: 'alice', name: 'ALICE', box: 'alice-box' }, false],
      ['r2', { userId: 'bob', name: 'BOB' }, true],
    ]);
    expect(threadViews(rows, names, { userId: 'carol', moderator: true })[0].canRemove).toBe(true);
  });

  it('shows a stored anchor that no longer passes the checks as none', () => {
    expect(threadViews([row({ id: 't', anchor: { fp: { tag: 'p' } } })], names, { userId: 'a', moderator: false })[0].anchor).toBeNull();
  });
});

describe('movedCommentPath', () => {
  it('moves a file, and every path under a folder', () => {
    expect(movedCommentPath('plan.html', 'plan.html', 'old/plan.html')).toBe('old/plan.html');
    expect(movedCommentPath('plan.htm', 'plan.html', 'x')).toBeNull();
    expect(movedCommentPath('docs/a/plan.html', 'docs/', 'archive/docs/')).toBe('archive/docs/a/plan.html');
    expect(movedCommentPath('docs2/plan.html', 'docs/', 'x/')).toBeNull();
  });
});
