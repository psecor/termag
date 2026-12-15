import { describe, expect, it } from 'vitest';
import { addSessionMoves, copyPlanText, copyResultText, sessionMoveDidSome, sessionMoveFailureText, sessionMoveResultText, sessionMoveText, earlierFilesSpaces, othersWhoSee, readPreviousFiles, writePreviousFiles, filesProjectOf, filesToolOpenItems, initialFilesChoice, moveFailureText, moveHalfDoneText, openItemName, openItemTip, openItemWhere, usableSpaces, useSpaceErrorText, otherSpaces, readOpenFolded, writeOpenFolded, FILES_TOOL_OPEN_FOLDED_KEY } from './filesTool';
import type { OpenItem } from './openItems';

const file = (id: string, path: string): OpenItem => ({ id, kind: 'file', space: 'notes', path, openedAt: 1 });
const chat: OpenItem = { id: 'c', kind: 'chat', projectId: 'p', workstream: 'main', openedAt: 1 };
const tab: OpenItem = { id: 't', kind: 'explorer', space: 'notes', openedAt: 1 };

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); }, m };
}

describe('the Files tool', () => {
  it('lists file tabs and new tabs in the person\'s order, never sessions', () => {
    expect(filesToolOpenItems([file('a', 'x.md'), chat, tab, file('b', 'docs/y.md')]).map(i => i.id)).toEqual(['a', 't', 'b']);
  });

  it('names a file by its own name and says its folder; a new tab says its space', () => {
    expect(openItemName(file('a', 'docs/plans/run.md'))).toBe('run.md');
    expect(openItemWhere(file('a', 'docs/plans/run.md'))).toBe('docs/plans');
    expect(openItemWhere(file('a', 'run.md'))).toBeNull();
    expect(openItemName(tab)).toBe('New tab');
    expect(openItemWhere(tab)).toBe('notes');
    expect(openItemTip(file('a', 'run.md'))).toBe('notes:run.md');
  });

  it('names the agents in no space as Agents, never by its internal (none)', () => {
    const agents: OpenItem = { id: 'n', kind: 'explorer', space: '(none)', openedAt: 1 };
    expect(openItemName(agents)).toBe('Agents');
    expect(openItemWhere(agents)).toBeNull();
    expect(openItemTip(agents)).not.toContain('(none)');
  });

  it('keeps the Open list unfolded until folded, per browser', () => {
    const s = memory();
    expect(readOpenFolded(s)).toBe(false);
    writeOpenFolded(s, true);
    expect(s.m.get(FILES_TOOL_OPEN_FOLDED_KEY)).toBe('1');
    expect(readOpenFolded(s)).toBe(true);
    writeOpenFolded(s, false);
    expect(s.m.has(FILES_TOOL_OPEN_FOLDED_KEY)).toBe(false);
    expect(readOpenFolded(null)).toBe(false);
  });
});

describe('Project files | My files', () => {
  const projects = [{ id: 'up-t', filesSpace: 'dev-termag' }, { id: 'up-d', filesSpace: null }];
  it('shows the open session\'s project, one of the person\'s own', () => {
    expect(filesProjectOf({ sessionProject: 'up-t', projects, myFiles: 'dev-my-files' })).toBe('up-t');
    expect(filesProjectOf({ sessionProject: 'up-d', projects, myFiles: null })).toBe('up-d');
    expect(filesProjectOf({ sessionProject: 'someone-elses', projects, myFiles: null })).toBeNull();
  });

  it('beside a file, the project whose files it is in, or beside My files the project last shown', () => {
    expect(filesProjectOf({ space: 'dev-termag', projects, myFiles: 'dev-my-files' })).toBe('up-t');
    expect(filesProjectOf({ space: 'dev-my-files', projects, myFiles: 'dev-my-files', lastProject: 'up-d' })).toBe('up-d');
    expect(filesProjectOf({ space: 'dev-my-files', projects, myFiles: 'dev-my-files' })).toBeNull();
    expect(filesProjectOf({ space: 'team-notes', projects, myFiles: 'dev-my-files', lastProject: 'up-t' })).toBeNull();
    expect(filesProjectOf({ projects, myFiles: null })).toBeNull();
  });

  it('opens on Project files, or on the file page\'s own My files or other space', () => {
    expect(initialFilesChoice(null, projects[0], 'dev-my-files')).toEqual({ kind: 'project' });
    expect(initialFilesChoice('dev-termag', projects[0], 'dev-my-files')).toEqual({ kind: 'project' });
    expect(initialFilesChoice('dev-my-files', projects[0], 'dev-my-files')).toEqual({ kind: 'mine' });
    expect(initialFilesChoice('team-notes', projects[0], 'dev-my-files')).toEqual({ kind: 'other', space: 'team-notes' });
  });

  it('lists Other spaces without any project\'s files or My files, by name', () => {
    const spaces = [{ name: 'zeta' }, { name: 'dev-termag' }, { name: 'dev-my-files' }, { name: 'alpha' }];
    expect(otherSpaces(spaces, projects, 'dev-my-files')).toEqual(['alpha', 'zeta']);
    expect(otherSpaces(spaces, [], null)).toEqual(['alpha', 'dev-my-files', 'dev-termag', 'zeta']);
  });
});

describe("Project files' pointer to the project's earlier files", () => {
  const spaces = [
    { id: 's-termag', name: 'dev-termag' }, { id: 's-mine', name: 'dev-my-files' },
    { id: 's-general', name: 'termag-general' }, { id: 's-slack', name: 'termag-slack-dev' }, { id: 's-gone', name: 'not-reached' },
  ];
  const others = ['termag-general', 'termag-slack-dev'];

  it("names only the sessions' spaces among Other spaces: never Project files, My files or one the person doesn't reach", () => {
    const sessions = [
      { spaceId: 's-termag', open: false }, { spaceId: 's-mine', open: false }, { spaceId: null, open: false },
      { spaceId: 's-gone', open: false }, { spaceId: 'unknown-id', open: false }, { spaceId: 's-general', open: false },
    ];
    expect(earlierFilesSpaces(sessions, spaces, others)).toEqual(['termag-general']);
    expect(earlierFilesSpaces([{ spaceId: 's-termag', open: true }], spaces, others)).toEqual([]);
  });

  it("puts the open session's own first, then the one most of the project's sessions are in, then by name", () => {
    const busy = [{ spaceId: 's-slack', open: false }, { spaceId: 's-slack', open: false }, { spaceId: 's-general', open: false }];
    expect(earlierFilesSpaces(busy, spaces, others)).toEqual(['termag-slack-dev', 'termag-general']);
    expect(earlierFilesSpaces([...busy, { spaceId: 's-general', open: true }], spaces, others)).toEqual(['termag-general', 'termag-slack-dev']);
    expect(earlierFilesSpaces([{ spaceId: 's-slack', open: false }, { spaceId: 's-general', open: false }], spaces, others)).toEqual(['termag-general', 'termag-slack-dev']);
  });
});

describe('a move between Project files and My files', () => {
  const o = { name: 'run.png', path: 'screenshots/run.png', from: 'Project files' as const, to: 'My files' as const };
  it('says why each refusal left the file where it was', () => {
    expect(moveFailureText({ code: 'exists' }, o)).toBe('My files already has screenshots/run.png.');
    expect(moveFailureText({ code: 'destination_shared' }, o)).toBe("My files' screenshots/run.png is shared with everyone on termag. Make it private first, then move run.png again.");
    expect(moveFailureText({ code: 'changed_while_moving' }, o)).toContain('the newer version stayed in Project files');
    expect(moveFailureText({ code: 'changed' }, o)).toContain('Refresh');
    expect(moveFailureText({ code: 'memory_path' }, o)).toContain('.termag/');
    expect(moveFailureText({ code: 'file_not_found' }, o)).toBe("run.png isn't in Project files any more.");
    expect(moveFailureText({ code: 'quota_exceeded', error: 'My files is full' }, o)).toBe("Couldn't move run.png: My files is full");
    expect(moveFailureText(null, o)).toBe("Couldn't move run.png.");
  });

  it('never names a space by its name, only Project files and My files', () => {
    for (const code of ['exists', 'destination_shared', 'changed_while_moving', 'changed', 'memory_path', 'same_space', 'file_not_found', 'move_too_large']) {
      expect(moveFailureText({ code }, o)).not.toMatch(/\bspace\b/i);
    }
  });

  it('says a half-done move left it in both', () => {
    expect(moveHalfDoneText(o)).toBe("run.png is in My files now, but couldn't be removed from Project files, so it's in both.");
  });
});

describe('use an existing space', () => {
  it('offers the person\'s own, not the current one, by name', () => {
    const spaces = [{ name: 'zeta', role: 'owner' }, { name: 'team', role: 'editor' }, { name: 'mine', role: 'owner' }, { name: 'alpha', role: 'owner' }];
    expect(usableSpaces(spaces, 'mine')).toEqual(['alpha', 'zeta']);
    expect(usableSpaces(spaces, null)).toEqual(['alpha', 'mine', 'zeta']);
    expect(usableSpaces(spaces, null, ['zeta', 'mine'])).toEqual(['alpha']);
  });

  it('says why a choice was refused', () => {
    expect(useSpaceErrorText({ code: 'space_in_use' })).toContain("already a project's files or your My files");
    expect(useSpaceErrorText({ code: 'space_not_owned' })).toContain('you own');
    expect(useSpaceErrorText({ code: 'space_not_found' })).toContain("doesn't exist");
    expect(useSpaceErrorText({ error: 'Slow down' })).toBe('Slow down');
    expect(useSpaceErrorText(null)).toBe("Couldn't save that. Try again.");
  });
});

describe('Use as Project files', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
  };

  it('keeps the Project files a project had before a switch, per project, and forgets it on null', () => {
    const s = store();
    expect(readPreviousFiles(s, 'up-1')).toBeNull();
    writePreviousFiles(s, 'up-1', 'hbrook-termag');
    writePreviousFiles(s, 'up-2', 'hbrook-webapp');
    expect(readPreviousFiles(s, 'up-1')).toBe('hbrook-termag');
    expect(readPreviousFiles(s, 'up-2')).toBe('hbrook-webapp');
    writePreviousFiles(s, 'up-1', null);
    expect(readPreviousFiles(s, 'up-1')).toBeNull();
    expect(readPreviousFiles(s, 'up-2')).toBe('hbrook-webapp');
  });

  it('reads a garbled store as nothing kept, and survives no store at all', () => {
    expect(readPreviousFiles({ getItem: () => 'not json' }, 'up-1')).toBeNull();
    expect(readPreviousFiles({ getItem: () => '["a"]' }, 'up-1')).toBeNull();
    expect(readPreviousFiles(null, 'up-1')).toBeNull();
    expect(() => writePreviousFiles(null, 'up-1', 'x')).not.toThrow();
  });

  it("keeps a file page in the Project files a switch replaced with its project, so Files offers it back (Devin, #1946)", () => {
    const projects = [{ id: 'up-1', filesSpace: 'team-notes' }, { id: 'up-2', filesSpace: 'dev-other' }];
    const previousFiles = (id: string) => (id === 'up-1' ? 'dev-termag' : null);
    expect(filesProjectOf({ space: 'dev-termag', projects, myFiles: null, previousFiles })).toBe('up-1');
    // A project's current files still win, and a space no one replaced is still nobody's.
    expect(filesProjectOf({ space: 'dev-other', projects, myFiles: null, previousFiles })).toBe('up-2');
    expect(filesProjectOf({ space: 'somewhere', projects, myFiles: null, previousFiles })).toBeNull();
    expect(filesProjectOf({ space: 'dev-termag', projects, myFiles: null })).toBeNull();
    // Reused as My files since: the project last shown, never the former one (Bugbot, Devin, #1946).
    expect(filesProjectOf({ space: 'dev-termag', projects, myFiles: 'dev-termag', lastProject: 'up-2', previousFiles })).toBe('up-2');
    expect(filesProjectOf({ space: 'dev-termag', projects, myFiles: 'dev-termag', previousFiles })).toBeNull();
  });

  it('names who else is in a space: no one, one, two, three, then a count', () => {
    const m = (userId: string, displayName: string) => ({ userId, displayName, email: `${userId}@example.com` });
    expect(othersWhoSee([m('me', 'Me')], 'me')).toBeNull();
    expect(othersWhoSee([m('me', 'Me'), m('a', 'Ana')], 'me')).toBe('Ana');
    expect(othersWhoSee([m('a', 'Ana'), m('b', 'Bo')], 'me')).toBe('Ana and Bo');
    expect(othersWhoSee([m('a', 'Ana'), m('b', 'Bo'), m('c', 'Cy')], 'me')).toBe('Ana, Bo and Cy');
    expect(othersWhoSee([m('a', 'Ana'), m('b', 'Bo'), m('c', 'Cy'), m('d', 'Di')], 'me')).toBe('Ana, Bo, Cy and 1 other');
    expect(othersWhoSee([m('a', ''), m('b', 'Bo'), m('c', 'Cy'), m('d', 'Di'), m('e', 'Ed')], 'me')).toBe('a@example.com, Bo, Cy and 2 others');
  });
});

describe('Copy into Project files', () => {
  const bytes = (n: number) => `${n} B`;
  it("says what the copy takes, what it skips, and that the source doesn't change", () => {
    expect(copyPlanText({ files: 3, bytes: 30, existing: 1, memory: 2 }, 'termag-general', 'termag', bytes)).toEqual({
      toCopy: 2,
      lines: [
        "termag-general has 3 files (30 B). They go into termag's Project files at the same paths, and nothing in termag-general changes: they're copied, not moved.",
        '1 file already at the same path in Project files is skipped, not replaced.',
        "Agents' memory (.termag/) stays in termag-general.",
      ],
    });
    expect(copyPlanText({ files: 2, bytes: 5, existing: 2, memory: 0 }, 'x', 'p', bytes)).toEqual({
      toCopy: 0, lines: ["x has 2 files (5 B). They go into p's Project files at the same paths, and nothing in x changes: they're copied, not moved.", 'Every one is already in Project files, so there is nothing new to copy.'],
    });
    expect(copyPlanText({ files: 0, bytes: 0, existing: 0, memory: 0 }, 'x', 'p', bytes)).toEqual({ toCopy: 0, lines: ['x has no files to copy.'] });
    // Project files too big to count: the copy checks each one.
    expect(copyPlanText({ files: 4, bytes: 8, existing: null, memory: 0 }, 'x', 'p', bytes)).toEqual({
      toCopy: 4, lines: ["x has 4 files (8 B). They go into p's Project files at the same paths, and nothing in x changes: they're copied, not moved.", 'Any already at the same path in Project files are skipped, not replaced.'],
    });
  });

  it('says what a copy did: copied, then each kind of skip with a few of its paths', () => {
    expect(copyResultText({ copied: 1, skipped: [] }, 'x')).toEqual(['Copied 1 file into Project files.']);
    expect(copyResultText({
      copied: 4,
      skipped: [
        { path: 'a.md', reason: 'exists' }, { path: 'b.md', reason: 'exists' }, { path: 'c.md', reason: 'exists' },
        { path: 'big.iso', reason: 'too_large' }, { path: 'old.md', reason: 'gone' }, { path: 'live.md', reason: 'changed' },
      ],
    }, 'termag-general')).toEqual([
      'Copied 4 files into Project files.',
      'Skipped 3 files already there, not replaced: a.md, b.md and 1 more.',
      'Skipped 1 file changed in termag-general while copying: live.md. Copy again to take it.',
      'Skipped 1 file over 5 GiB: big.iso.',
      '1 file left termag-general while copying: old.md.',
    ]);
    expect(copyResultText({ copied: 0, skipped: [{ path: 'a.md', reason: 'exists' }] }, 'x')).toEqual([
      'Nothing new was copied.', 'Skipped 1 file already there, not replaced: a.md.',
    ]);
  });
});

describe('sessionMoveText', () => {
  const plan = (o: Partial<{ sessions: number; otherProjects: number; automationRuns: number; otherPeople: number; files: number; copy: number; keptBoth: number; same: number }> = {}) => ({
    sessions: o.sessions ?? 3,
    stay: { otherProjects: o.otherProjects ?? 0, automationRuns: o.automationRuns ?? 0, otherPeople: o.otherPeople ?? 0 },
    memory: { files: o.files ?? 0, copy: o.copy ?? 0, keptBoth: o.keptBoth ?? 0, same: o.same ?? 0 },
  });

  it('offers nothing with none of the project\'s sessions there', () => {
    expect(sessionMoveText(plan({ sessions: 0, otherProjects: 4 }), 'jo-space', 'termag')).toBeNull();
  });

  it('names the count, what stays and why, and what the memory copy does', () => {
    expect(sessionMoveText(plan({ sessions: 12, otherProjects: 12, files: 5, copy: 3, keptBoth: 1, same: 1 }), 'jo-space', 'termag')).toEqual({
      label: "Also move termag's 12 sessions in jo-space to Project files, with their memory",
      notes: [
        '12 sessions belong to other projects, so they stay in jo-space.',
        "Their memory comes too: 3 memories copied, 1 kept beside Project files' own, as …-from-jo-space.md, 1 already there. Nothing in Project files is replaced, and jo-space doesn't change.",
        'A session already open keeps what it loaded until you clear it.',
      ],
    });
  });

  it('says each reason a session stays, one by one', () => {
    expect(sessionMoveText(plan({ sessions: 1, otherProjects: 1, automationRuns: 2, otherPeople: 1 }), 's', 'p')!.notes[0])
      .toBe("1 session belongs to other projects, 2 are automations' runs and 1 is other people's, so they stay in s.");
    expect(sessionMoveText(plan({ sessions: 1, automationRuns: 1 }), 's', 'p')!.notes[0]).toBe("1 is an automation's run, so it stays in s.");
    expect(sessionMoveText(plan({ sessions: 1 }), 's', 'p')!.notes[0]).toBe('s has no agent memory to copy.');
    expect(sessionMoveText(plan({ sessions: 1, files: 1, copy: 1 }), 's', 'p')).toMatchObject({
      label: "Also move p's 1 session in s to Project files, with its memory",
      notes: [expect.stringMatching(/^Its memory comes too: 1 memory copied\./), expect.any(String)],
    });
  });

  it('says when the prompt kept beside Project files\' own is too long to load', () => {
    expect(sessionMoveText({ ...plan({ files: 1, keptBoth: 1 }), memory: { files: 1, copy: 0, keptBoth: 1, same: 0, notLoaded: 1 } }, 'old', 'p')!.notes)
      .toContain("old's prompt is too long to load as a memory beside Project files' own: fold it into Project files' prompt.md by hand.");
  });

  it('says when copies push Project files\' own memories out of what loads, and what a run leaves out (#2047)', () => {
    const notes = sessionMoveText({ ...plan({ files: 3, copy: 3 }), memory: { files: 3, copy: 3, keptBoth: 0, same: 0, pushedOut: 2, skipped: [{ path: '.termag/memory/huge.md', reason: 'too_large' }] } }, 'old', 'p')!.notes;
    expect(notes).toContain("2 of Project files' own oldest memories stop loading: sessions load only the newest 200 memories.");
    expect(notes).toContain("1 memory won't be copied (too large, or no free name).");
  });

  it('never says "memory comes too" with nothing after it when every memory is left out (Bugbot, #2061)', () => {
    const notes = sessionMoveText({ ...plan({ files: 1 }), memory: { files: 1, copy: 0, keptBoth: 0, same: 0, skipped: [{ path: '.termag/memory/huge.md', reason: 'too_large' }] } }, 'old', 'p')!.notes;
    expect(notes.some(n => n.includes('comes too'))).toBe(false);
    expect(notes).toContain("1 memory won't be copied (too large, or no free name).");
  });

  it('says what a move did', () => {
    expect(sessionMoveResultText({ moved: 3, memory: { copied: 2, keptBoth: 1, same: 0 } }, 'jo-space'))
      .toBe("Moved 3 sessions to Project files, and copied 3 memories from jo-space (1 beside Project files' own).");
    expect(sessionMoveResultText({ moved: 1, memory: { copied: 0, keptBoth: 0, same: 2 } }, 'x')).toBe('Moved 1 session to Project files.');
    expect(sessionMoveResultText({ moved: 0, memory: { copied: 0, keptBoth: 0, same: 2 } }, 'x')).toBe('No sessions left to move from x.');
  });
});

describe('session move retries (Bugbot, #2050)', () => {
  const r = (moved: number, copied: number, skipped: string[] = []) => ({ moved, memory: { copied, keptBoth: 0, same: 0, skipped: skipped.map(path => ({ path, reason: 'changed' as const })) } });
  it('adds a retry to the first move, keeping only what the latest left out', () => {
    expect(addSessionMoves(r(3, 1, ['a.md']), r(0, 1))).toEqual(r(3, 2));
    expect(addSessionMoves(null, r(1, 0))).toEqual(r(1, 0));
  });
  it('counts memory alone as having done something', () => {
    expect(sessionMoveDidSome(r(0, 1))).toBe(true);
    expect(sessionMoveDidSome(r(0, 0))).toBe(false);
    expect(sessionMoveDidSome(null)).toBe(false);
  });
  it("never says sessions didn't move once they had", () => {
    expect(sessionMoveFailureText(r(3, 0, ['a.md']), 'offline')).toBe("The sessions moved, but the memory left out didn't copy: offline");
    expect(sessionMoveFailureText(null, 'offline')).toBe("The sessions didn't move: offline");
  });
});
