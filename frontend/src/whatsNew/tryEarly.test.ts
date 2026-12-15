import { describe, expect, it } from 'vitest';
import type { FlagKey } from '../flags';
import { switchError } from './TryEarlyPanel';
import { changeNote, includedEntries, statusLine, titleList, unseenTryEarly, visibleRows, type TryEarlyRow, type TryEarlyState } from './tryEarly';
import type { WhatsNewEntry } from './whatsNew';

const k = (s: string) => s as FlagKey;
const row = (flag: string, state: TryEarlyState, extra: Partial<TryEarlyRow> = {}): TryEarlyRow => ({
  flag: k(flag), title: flag.replace(/-enabled$/, ''), line: 'A line.', entry: flag.replace(/-enabled$/, ''), requires: [], requiredBy: [], state, ...extra,
});
const entry = (id: string, flags: string[], date = '2026-11-10'): WhatsNewEntry =>
  ({ id, title: `About ${id}`, surface: 'termag', category: 'new', date, flags: flags.map(k), body: 'Body.' });

const projects = row('user-projects-enabled', 'off', { title: 'Projects in the sidebar', entry: 'projects', requiredBy: [k('project-files-enabled')] });
const files = row('project-files-enabled', 'off', { title: 'Project files', entry: 'files', requires: [k('user-projects-enabled')] });

describe('visibleRows', () => {
  it('leaves out a row whose primary entry needs a flag outside Try early that is off', () => {
    const entries = [entry('projects', ['user-projects-enabled', 'simple-ui-chrome-refresh-enabled']), entry('files', ['project-files-enabled', 'user-projects-enabled'])];
    expect(visibleRows([projects, files], entries, () => false).map(r => r.flag)).toEqual(['project-files-enabled']);
    expect(visibleRows([projects, files], entries, f => f === 'simple-ui-chrome-refresh-enabled').map(r => r.flag)).toEqual(['user-projects-enabled', 'project-files-enabled']);
  });

  it('keeps a row whose entry this bundle doesn\'t have', () => {
    expect(visibleRows([projects], [], () => false)).toEqual([projects]);
  });
});

describe('includedEntries', () => {
  it('lists the entries its flag gates, the primary one first', () => {
    const entries = [entry('a', ['user-projects-enabled']), entry('projects', ['user-projects-enabled']), entry('other', ['light-mode-enabled'])];
    expect(includedEntries(projects, entries).map(e => e.id)).toEqual(['projects', 'a']);
  });
});

describe('statusLine', () => {
  const titleOf = (f: FlagKey) => (f === 'user-projects-enabled' ? 'Projects in the sidebar' : f);

  it('says why it is on, off or paused', () => {
    expect(statusLine(row('x', 'team'), [], titleOf)).toEqual({ tone: 'team', lead: 'On for you', text: "you're in the team's rollout" });
    expect(statusLine(row('x', 'on'), [], titleOf)).toMatchObject({ tone: 'on', lead: 'On for you', text: 'you switched it on' });
    expect(statusLine(row('x', 'opted-out'), [], titleOf)).toMatchObject({ tone: 'off', lead: 'Off for you' });
    expect(statusLine(row('x', 'paused'), [], titleOf)).toMatchObject({ tone: 'paused', lead: 'Paused by the team' });
    expect(statusLine(row('x', 'off'), [], titleOf)).toBeNull();
  });

  it('says what switching it on takes with it, until that is on', () => {
    expect(statusLine(files, [projects, files], titleOf)).toEqual({ tone: 'needs', text: 'Needs Projects in the sidebar, which turns on with it' });
    expect(statusLine(files, [{ ...projects, state: 'team' }, files], titleOf)).toBeNull();
  });
});

describe('changeNote', () => {
  it('names what a switch turned on or off with it', () => {
    expect(changeNote(k('project-files-enabled'), [projects, files], [{ ...projects, state: 'on' }, { ...files, state: 'on' }]))
      .toBe('Projects in the sidebar turned on too, because this needs it.');
    expect(changeNote(k('user-projects-enabled'), [{ ...projects, state: 'on' }, { ...files, state: 'on' }], [projects, files]))
      .toBe('Project files turned off too, because it needs this.');
    expect(changeNote(k('user-projects-enabled'), [projects, files], [{ ...projects, state: 'on' }, files])).toBeNull();
  });
});

describe('unseenTryEarly', () => {
  it('counts rows not seen yet, but never a paused one', () => {
    expect(unseenTryEarly([projects, files, row('light-mode-enabled', 'paused')], new Set(['user-projects-enabled']))).toEqual(['project-files-enabled']);
  });
});

describe('titleList', () => {
  it('joins titles as a sentence does', () => {
    expect([titleList([]), titleList(['A']), titleList(['A', 'B']), titleList(['A', 'B', 'C'])]).toEqual(['', 'A', 'A and B', 'A, B and C']);
  });
});

describe('switchError', () => {
  const refused = (code: string, flag?: string) => ({ response: { status: 409, data: { code, flag } } });

  it('names the flag a switch needed that could not move, or says why the row could not', () => {
    expect(switchError(refused('try_early_unavailable', 'user-projects-enabled'), files, true, [projects, files]))
      .toBe("It can't be switched on for you right now: Projects in the sidebar can't be.");
    expect(switchError(refused('try_early_unavailable', 'project-files-enabled'), files, false, [projects, files]))
      .toBe("It can't be switched off for you right now. The team may have paused it, or set it for you themselves.");
  });

  it('says to try again when another tab wrote first, or the request failed', () => {
    expect(switchError(refused('try_early_busy'), files, true, [files])).toMatch(/another tab/);
    expect(switchError(new Error('network'), files, true, [files])).toBe("Couldn't switch it. Try again in a moment.");
  });
});
