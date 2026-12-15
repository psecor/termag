import { describe, expect, it } from 'vitest';
import {
  authorsOfVersions, eventsFor, memoryProvenanceStore, mergeReasons, mixedReasonsFor, sessionMemoryVersions,
  settleSessionMix, spaceAuthors, writtenByOthers, MAX_EVENTS_CHECKED, type AuthorsDeps, type StoredVersion, type WriteEvent,
} from './provenance';

const RUNNER = 'u-runner';
const EDITOR = 'u-editor';
const put = (actorUserId: string, path: string, versionId: string | null, action = 'file.put'): WriteEvent => ({ actorUserId, action, path, versionId });

function deps(events: WriteEvent[], versions: StoredVersion[], truncated = false, eventsTruncated = false): AuthorsDeps & { listed: number; maxEvents: number | null } {
  const d = {
    listed: 0,
    maxEvents: null as number | null,
    async writeEvents(_s: string, max: number) { d.maxEvents = max; return { events, truncated: eventsTruncated }; },
    async versions() { d.listed++; return { versions, truncated }; },
  };
  return d;
}

describe('authorsOfVersions', () => {
  it('names the writer of each version by (path, versionId)', () => {
    const a = authorsOfVersions([{ path: 'a.md', versionId: 'v1' }], [put(RUNNER, 'a.md', 'v1')]);
    expect([...a.authors]).toEqual([RUNNER]);
    expect(a.unattributed).toEqual([]);
    expect(writtenByOthers(RUNNER, a)).toBe(false);
  });

  it('fails closed: a version with no write event counts as someone else\'s', () => {
    const a = authorsOfVersions([{ path: 'a.md', versionId: 'v-old' }], [put(RUNNER, 'a.md', 'v1')]);
    expect(a.unattributed).toEqual([{ path: 'a.md', versionId: 'v-old' }]);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
  });

  it('a version with no versionId (an unversioned store) is unattributed', () => {
    expect(writtenByOthers(RUNNER, authorsOfVersions([{ path: 'a.md', versionId: null }], [put(RUNNER, 'a.md', null)]))).toBe(true);
  });

  it('counts every write event\'s author, an earlier version someone else wrote included', () => {
    const a = authorsOfVersions([{ path: 'a.md', versionId: 'v2' }], [put(RUNNER, 'a.md', 'v2'), put(EDITOR, 'a.md', 'v1')]);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
  });

  it('a listing that stopped at its cap fails closed', () => {
    expect(writtenByOthers(RUNNER, authorsOfVersions([], [put(RUNNER, 'a.md', 'v1')], true))).toBe(true);
  });

  it('ignores reads, removes and other actions', () => {
    const a = authorsOfVersions([], [{ actorUserId: EDITOR, action: 'file.get', path: 'a.md', versionId: null }, { actorUserId: EDITOR, action: 'file.rm', path: 'a.md', versionId: null }]);
    expect(a.authors.size).toBe(0);
  });
});

describe('eventsFor (moves)', () => {
  it('a move into scope carries its source\'s writers', () => {
    const events = [put(EDITOR, 'drafts/a.md', 'v1'), put(RUNNER, 'drafts/a.md -> .termag/memory/a.md', 'v9', 'file.mv')];
    const scoped = eventsFor(events, p => p.startsWith('.termag/'));
    expect(scoped.map(e => e.actorUserId).sort()).toEqual([EDITOR, RUNNER]);
    // The moved version is matched by its destination.
    expect(authorsOfVersions([{ path: '.termag/memory/a.md', versionId: 'v9' }], scoped).unattributed).toEqual([]);
  });

  it('follows a file moved twice back to its first writer', () => {
    const events = [put(EDITOR, 'x.md', 'v1'), put(RUNNER, 'x.md -> y.md', 'v2', 'file.mv'), put(RUNNER, 'y.md -> .termag/memory/z.md', 'v3', 'file.mv')];
    expect(eventsFor(events, p => p.startsWith('.termag/')).some(e => e.actorUserId === EDITOR)).toBe(true);
  });
});

describe('spaceAuthors', () => {
  it('memory scope reads memory paths only', async () => {
    const d = deps([put(EDITOR, 'notes/a.md', 'v1'), put(RUNNER, '.termag/memory/m.md', 'm1')], [{ path: '.termag/memory/m.md', versionId: 'm1' }, { path: 'notes/a.md', versionId: 'v1' }]);
    expect(writtenByOthers(RUNNER, await spaceAuthors('s', { scope: 'memory' }, d, RUNNER))).toBe(false);
  });

  it('files scope reads every path, and skips the listing when events already show another writer', async () => {
    const d = deps([put(EDITOR, 'notes/a.md', 'v1')], []);
    expect(writtenByOthers(RUNNER, await spaceAuthors('s', { scope: 'files' }, d, RUNNER))).toBe(true);
    expect(d.listed).toBe(0);
  });

  it('a space only the runner has written is not mixed', async () => {
    const d = deps([put(RUNNER, 'a.md', 'v1'), put(RUNNER, '.termag/memory/m.md', 'm1')], [{ path: 'a.md', versionId: 'v1' }, { path: '.termag/memory/m.md', versionId: 'm1' }]);
    expect(writtenByOthers(RUNNER, await spaceAuthors('s', { scope: 'files' }, d, RUNNER))).toBe(false);
    expect(writtenByOthers(RUNNER, await spaceAuthors('s', { scope: 'memory' }, d, RUNNER))).toBe(false);
  });

  it('a snapshot is judged on exactly its versions and their paths\' writers', async () => {
    const events = [put(RUNNER, '.termag/memory/m.md', 'm2'), put(EDITOR, '.termag/memory/other.md', 'o1')];
    const d = deps(events, []);
    // The session was served m.md only: other.md's writer is not in it.
    expect(writtenByOthers(RUNNER, await spaceAuthors('s', { scope: 'memory', paths: [{ path: '.termag/memory/m.md', versionId: 'm2' }] }, d))).toBe(false);
  });

  it('negative: write events past the cap are mixed, a snapshot or not, and the check asks for no more than the cap (review 4623154444)', async () => {
    const d = deps([put(RUNNER, '.termag/memory/m.md', 'm1')], [{ path: '.termag/memory/m.md', versionId: 'm1' }], false, true);
    const a = await spaceAuthors('s', { scope: 'memory' }, d, RUNNER);
    expect(a.truncated).toBe(true);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
    expect(d.listed).toBe(0);
    expect(d.maxEvents).toBe(MAX_EVENTS_CHECKED);
    const snap = await spaceAuthors('s', { scope: 'memory', paths: [{ path: '.termag/memory/m.md', versionId: 'm1' }] }, d);
    expect(writtenByOthers(RUNNER, snap)).toBe(true);
  });

  it('provenance, not membership: an editor\'s memory version still counts after they leave', async () => {
    // Nothing about membership is an input: the event's author is what counts.
    const d = deps([put(EDITOR, '.termag/memory/m.md', 'm1')], [{ path: '.termag/memory/m.md', versionId: 'm1' }]);
    const a = await spaceAuthors('s', { scope: 'memory', paths: [{ path: '.termag/memory/m.md', versionId: 'm1' }] }, d);
    expect([...a.authors]).toEqual([EDITOR]);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
  });
});

describe('mixedReasonsFor', () => {
  const none = authorsOfVersions([], []);
  it('is empty for the runner\'s own content and messages', () => {
    expect(mixedReasonsFor({ runnerUserId: RUNNER, memory: none, files: none, messageAuthors: [RUNNER, RUNNER], routerNote: false })).toEqual([]);
  });

  it('names memory, files, others\' messages (an unmapped Slack user included) and a router note', () => {
    const memory = authorsOfVersions([], [put(EDITOR, '.termag/memory/m.md', 'm1')]);
    const files = authorsOfVersions([{ path: 'a.md', versionId: null }], []);
    const reasons = mixedReasonsFor({ runnerUserId: RUNNER, memory, files, messageAuthors: [RUNNER, EDITOR, null], routerNote: true });
    expect(reasons).toEqual([
      { kind: 'memory', authors: [EDITOR], unattributed: 0 },
      { kind: 'files', authors: [], unattributed: 1, truncated: false },
      { kind: 'messages', authors: [EDITOR, null] },
      { kind: 'router-note' },
    ]);
  });

  it('merges reason lists without dropping authors', () => {
    expect(mergeReasons([{ kind: 'messages', authors: ['a'] }], [{ kind: 'messages', authors: ['b'] }, { kind: 'router-note' }]))
      .toEqual([{ kind: 'messages', authors: ['a', 'b'] }, { kind: 'router-note' }]);
  });
});

describe('settleSessionMix (sticky for the session)', () => {
  it('a session that loaded someone else\'s content stays mixed after it is deleted, until a reset (Clear)', async () => {
    const store = memoryProvenanceStore();
    const at = new Date('2026-11-04T10:00:00Z');
    const first = await settleSessionMix(store, 'C1:1.0', [{ kind: 'memory', authors: [EDITOR], unattributed: 0 }], at);
    expect(first).toMatchObject({ mixed: true, mixedAt: at });
    // The memory is rewritten by the runner (or the editor is removed): the turn's own facts say nothing now.
    const later = await settleSessionMix(store, 'C1:1.0', [], new Date('2026-11-04T11:00:00Z'));
    expect(later.mixed).toBe(true);
    expect(later.mixedAt).toEqual(at);
    expect(later.reasons).toEqual([{ kind: 'memory', authors: [EDITOR], unattributed: 0 }]);
    // Clear: a fresh session checks again.
    await store.reset('C1:1.0');
    expect((await settleSessionMix(store, 'C1:1.0', [])).mixed).toBe(false);
  });

  it('keeps the first memory snapshot', async () => {
    const store = memoryProvenanceStore();
    await store.setMemoryVersions('k', [{ path: '.termag/memory/a.md', versionId: '1' }]);
    await store.setMemoryVersions('k', [{ path: '.termag/memory/a.md', versionId: '2' }]);
    expect((await store.get('k'))?.memoryVersions).toEqual([{ path: '.termag/memory/a.md', versionId: '1' }]);
  });
});

describe('sessionMemoryVersions', () => {
  const v = (versionId: string) => ({ path: '.termag/memory/a.md', versionId });
  it('the stored snapshot when there is one, else the current versions, plus anything served', () => {
    expect(sessionMemoryVersions([v('1')], null, [v('2')])).toEqual([v('1')]);
    expect(sessionMemoryVersions(null, null, [v('2')])).toEqual([v('2')]);
    expect(sessionMemoryVersions(null, [v('3'), v('2')], [v('2')])).toEqual([v('2'), v('3')]);
  });
});

describe('moves (review 4496916376): a move records no version id for its copy', () => {
  const T = Date.parse('2026-11-06T12:00:00Z');
  const at = (ms: number) => new Date(T + ms);
  const mv = (actor: string, path: string, ms = 0): WriteEvent => ({ actorUserId: actor, action: 'file.mv', path, versionId: null, at: at(ms) });

  it('the runner moving their own file stays the runner\'s: the copy, stored just before the move event, is attributed', () => {
    const events = [{ ...put(RUNNER, 'a.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'a.md -> b.md')];
    const a = authorsOfVersions([{ path: 'b.md', versionId: 'copy1', at: at(-2000) }], eventsFor(events, () => true));
    expect(writtenByOthers(RUNNER, a)).toBe(false);
  });

  it('a version at the destination from another time is not the copy, and one with no time fails closed', () => {
    const events = [{ ...put(RUNNER, 'a.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'a.md -> b.md')];
    expect(authorsOfVersions([{ path: 'b.md', versionId: 'old', at: at(-2 * 3600_000) }], events).unattributed).toHaveLength(1);
    expect(authorsOfVersions([{ path: 'b.md', versionId: 'copy1' }], events).unattributed).toHaveLength(1);
  });

  it('a file moved in from another writer\'s file carries that writer', () => {
    const events = [{ ...put(EDITOR, 'drafts/a.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'drafts/a.md -> .termag/memory/a.md')];
    const a = authorsOfVersions([{ path: '.termag/memory/a.md', versionId: 'copy', at: at(-1000) }], eventsFor(events, p => p.startsWith('.termag/')));
    expect(writtenByOthers(RUNNER, a)).toBe(true);
    expect(a.unattributed).toEqual([]);
  });

  it('a folder move follows each file back to the folder it came from (no fail-open on an editor\'s folder)', () => {
    const events = [{ ...put(EDITOR, 'drafts/x.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'drafts/ -> .termag/memory/')];
    const scoped = eventsFor(events, p => p.startsWith('.termag/'));
    expect(scoped.map(e => e.actorUserId).sort()).toEqual([EDITOR, RUNNER]);
    expect(writtenByOthers(RUNNER, authorsOfVersions([{ path: '.termag/memory/x.md', versionId: 'c', at: at(-500) }], scoped))).toBe(true);
    // A snapshot of the moved file alone still reaches the editor's write under the old folder.
    const snap = eventsFor(events, p => p === '.termag/memory/x.md', ['.termag/memory/x.md']);
    expect(snap.some(e => e.actorUserId === EDITOR)).toBe(true);
  });

  it('the runner\'s own folder move stays the runner\'s', () => {
    const events = [{ ...put(RUNNER, 'notes/x.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'notes/ -> archive/')];
    expect(writtenByOthers(RUNNER, authorsOfVersions([{ path: 'archive/x.md', versionId: 'c', at: at(-500) }], eventsFor(events, () => true)))).toBe(false);
  });
});

describe('a move of a file nobody is recorded writing (review 4590625515)', () => {
  const T = Date.parse('2026-11-06T12:00:00Z');
  const at = (ms: number) => new Date(T + ms);
  const mv = (actor: string, path: string, ms = 0): WriteEvent => ({ actorUserId: actor, action: 'file.mv', path, versionId: null, at: at(ms) });

  it("the runner moving an unattributed file doesn't make the copy theirs", () => {
    const events = [mv(RUNNER, 'old.md -> .termag/memory/old.md')];
    const a = authorsOfVersions([{ path: '.termag/memory/old.md', versionId: 'copy', at: at(-1000) }], eventsFor(events, p => p.startsWith('.termag/')));
    expect(a.unattributed).toHaveLength(1);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
  });

  it('nor does a folder move of files with no write events, while a file written before the move still is the copy', () => {
    const events = [{ ...put(RUNNER, 'notes/a.md', 'v1'), at: at(-3600_000) }, mv(RUNNER, 'notes/ -> .termag/memory/')];
    const scoped = eventsFor(events, p => p.startsWith('.termag/'));
    const a = authorsOfVersions([
      { path: '.termag/memory/a.md', versionId: 'c1', at: at(-500) },
      { path: '.termag/memory/b.md', versionId: 'c2', at: at(-400) },
    ], scoped);
    expect(a.unattributed.map(v => v.path)).toEqual(['.termag/memory/b.md']);
  });

  it('a source written only after the move is no history of the copy', () => {
    const events = [mv(RUNNER, 'a.md -> b.md'), { ...put(RUNNER, 'a.md', 'v2'), at: at(60_000 * 5) }];
    expect(authorsOfVersions([{ path: 'b.md', versionId: 'copy', at: at(-1000) }], events).unattributed).toHaveLength(1);
  });

  it('a file never written, moved twice, stays unattributed: the first move is no write (review 4590853945)', () => {
    const events = [mv(RUNNER, 'old.md -> mid.md', -3600_000), mv(RUNNER, 'mid.md -> .termag/memory/old.md')];
    const a = authorsOfVersions([{ path: '.termag/memory/old.md', versionId: 'copy', at: at(-1000) }], eventsFor(events, p => p.startsWith('.termag/')));
    expect(a.unattributed).toHaveLength(1);
    expect(writtenByOthers(RUNNER, a)).toBe(true);
    // Through folders, too.
    const folders = [mv(RUNNER, 'x/ -> y/', -3600_000), mv(RUNNER, 'y/ -> z/')];
    expect(authorsOfVersions([{ path: 'z/a.md', versionId: 'c', at: at(-200) }], eventsFor(folders, () => true)).unattributed).toHaveLength(1);
  });

  it('moves that go back and forth with no write end, and stay unattributed', () => {
    const events = [mv(RUNNER, 'a.md -> b.md', -7200_000), mv(RUNNER, 'b.md -> a.md', -3600_000), mv(RUNNER, 'a.md -> b.md')];
    expect(authorsOfVersions([{ path: 'b.md', versionId: 'c', at: at(-100) }], eventsFor(events, () => true)).unattributed).toHaveLength(1);
  });

  it('forty moves back and forth with no write: one bounded walk, still unattributed (review 4591059946)', () => {
    const events: WriteEvent[] = [];
    for (let k = 0; k < 40; k++) events.push(mv(RUNNER, k % 2 ? 'b.md -> a.md' : 'a.md -> b.md', (k - 41) * 3600_000));
    events.push(mv(RUNNER, 'a.md -> .termag/memory/a.md'));
    const started = Date.now();
    const a = authorsOfVersions([{ path: '.termag/memory/a.md', versionId: 'c', at: at(-100) }], eventsFor(events, p => p.startsWith('.termag/')));
    expect(a.unattributed).toHaveLength(1);
    // Unmemoised this was 2^28 calls (minutes); bounded it is a few thousand.
    expect(Date.now() - started).toBeLessThan(1000);
    // A put at the start of the chain still makes the last copy attributed.
    const written = [{ ...put(EDITOR, 'a.md', 'v1'), at: at(-50 * 3600_000) }, ...events];
    expect(authorsOfVersions([{ path: '.termag/memory/a.md', versionId: 'c', at: at(-100) }], eventsFor(written, p => p.startsWith('.termag/'))).unattributed).toEqual([]);
  });

  it('a file moved twice, through folders, keeps its first write', () => {
    const events = [{ ...put(RUNNER, 'x/a.md', 'v1'), at: at(-7200_000) }, mv(RUNNER, 'x/ -> y/', -3600_000), mv(RUNNER, 'y/ -> z/')];
    expect(writtenByOthers(RUNNER, authorsOfVersions([{ path: 'z/a.md', versionId: 'c', at: at(-200) }], eventsFor(events, () => true)))).toBe(false);
  });
});

describe('folder moves and a snapshot of one file (review 4497259878)', () => {
  it('only the moved file\'s own history counts, not an unrelated file under the source folder', () => {
    const events: WriteEvent[] = [
      put(RUNNER, 'a/x.md', 'v1'), put(EDITOR, 'a/y.md', 'v2'),
      { actorUserId: RUNNER, action: 'file.mv', path: 'a/ -> b/', versionId: null, at: new Date() },
    ];
    const snap = eventsFor(events, p => p === 'b/x.md', ['b/x.md']);
    expect(snap.map(e => e.path).sort()).toEqual(['a/ -> b/', 'a/x.md']);
    // The whole folder still counts when the scope takes the destination folder whole.
    expect(eventsFor(events, p => p.startsWith('b/')).some(e => e.path === 'a/y.md')).toBe(true);
  });
});

describe('folder moves that come back (review 4590624598)', () => {
  const T = Date.parse('2026-11-06T12:00:00Z');
  const at = (ms: number) => new Date(T + ms);
  const events: WriteEvent[] = [
    { actorUserId: EDITOR, action: 'file.put', path: 'a/sub/x.md', versionId: 'v1', at: at(0) },
    { actorUserId: RUNNER, action: 'file.mv', path: 'a/sub/ -> b/', versionId: null, at: at(1000) },
    { actorUserId: RUNNER, action: 'file.mv', path: 'b/ -> a/', versionId: null, at: at(2000) },
  ];

  it('ends, in files scope, and still finds the first writer', () => {
    const scoped = eventsFor(events, () => true);
    expect(scoped).toHaveLength(3);
    expect(scoped.map(e => e.actorUserId)).toContain(EDITOR);
  });

  it('ends for an exact-file snapshot, and follows a/x.md back to a/sub/x.md', () => {
    const scoped = eventsFor(events, p => p === 'a/x.md', ['a/x.md']);
    expect(scoped.map(e => e.path)).toEqual(['a/sub/x.md', 'a/sub/ -> b/', 'b/ -> a/']);
  }, 2000);

  it("a source's writes after the move are not the moved content's history", () => {
    const later: WriteEvent[] = [
      { actorUserId: RUNNER, action: 'file.put', path: 'drafts/a.md', versionId: 'v1', at: at(0) },
      { actorUserId: RUNNER, action: 'file.mv', path: 'drafts/a.md -> .termag/memory/a.md', versionId: null, at: at(1000) },
      { actorUserId: EDITOR, action: 'file.put', path: 'drafts/a.md', versionId: 'v2', at: at(2000) },
    ];
    expect(eventsFor(later, p => p.startsWith('.termag/')).map(e => e.actorUserId)).toEqual([RUNNER, RUNNER]);
  });
});
