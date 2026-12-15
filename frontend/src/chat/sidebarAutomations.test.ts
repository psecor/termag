// The redesigned sidebar's Automations: automations, not runs.
import { describe, expect, it } from 'vitest';
import type { AutomationView } from '../services/api';
import { automationChipTip, automationLine, cardRuns, sidebarAutomations, type AutomationRunRow } from './sidebarAutomations';

const run = (projectId: string, workstream: string, kind = 'automation'): AutomationRunRow =>
  ({ key: `${projectId}|${workstream}`, projectId, projectName: projectId, workstream, kind });
const auto = (projectId: string, over: Partial<AutomationView> = {}) =>
  ({ id: `a-${projectId}`, projectId, projectName: projectId, archived: false, owner: true, ...over }) as AutomationView;

describe('sidebarAutomations', () => {
  it('lists each automation once, its runs under it newest first, wherever they came in', () => {
    const listed = [run('babysitter', 'run-20261116-1500'), run('babysitter', 'run-20261116-1600'), run('babysitter', 'run-20261113-2230')];
    const out = sidebarAutomations({ listed, rows: listed, automations: [auto('babysitter')], working: () => false });
    expect(out.map(e => e.name)).toEqual(['babysitter']);
    expect(out[0].runs.map(r => r.workstream)).toEqual(['run-20261116-1600', 'run-20261116-1500', 'run-20261113-2230']);
    expect(out[0].lead?.workstream).toBe('run-20261116-1600');
    expect(out[0].automation?.id).toBe('a-babysitter');
  });

  it("leads with a working run, counts them, and counts runs listed elsewhere (Needs you) for the automation's state", () => {
    const listed = [run('nightly', 'run-20261116-0900'), run('nightly', 'run-20261115-0900')];
    const needsYou = run('nightly', 'run-20261116-1000');
    const out = sidebarAutomations({
      listed, rows: [...listed, needsYou], automations: [auto('nightly')], working: r => r.workstream === 'run-20261115-0900',
    });
    expect(out[0].runs).toHaveLength(2);
    expect(out[0].allRuns.map(r => r.workstream)).toEqual(['run-20261116-1000', 'run-20261116-0900', 'run-20261115-0900']);
    expect(out[0].live).toBe(1);
    expect(out[0].lead?.workstream).toBe('run-20261115-0900');
  });

  it('lists an automation before its first run, and one whose runs are listed before the list answers', () => {
    const listed = [run('early', 'run-20261116-0800')];
    const out = sidebarAutomations({ listed, rows: listed, automations: [auto('fresh')], working: () => false });
    expect(out.map(e => [e.name, e.runs.length, e.automation !== null])).toEqual([['early', 1, false], ['fresh', 0, true]]);
    expect(sidebarAutomations({ listed, rows: listed, automations: null, working: () => false }).map(e => e.name)).toEqual(['early']);
  });

  it("leaves out archived automations, others' (their runs are Shared with me's), main and what isn't a run", () => {
    const listed = [run('mine', 'main'), run('mine', 'ask-t1', 'normal')];
    const out = sidebarAutomations({
      listed, rows: listed, automations: [auto('gone', { archived: true }), auto('theirs', { owner: false }), auto('mine')], working: () => false,
    });
    expect(out.map(e => [e.name, e.runs.length])).toEqual([['mine', 0]]);
    // Not even while runs of an archived one are still listed (Bugbot, #1966).
    const leftover = [run('gone', 'run-20261116-0900')];
    expect(sidebarAutomations({ listed: leftover, rows: leftover, automations: [auto('gone', { archived: true })], working: () => false })).toEqual([]);
  });

  it("counts only its top-level sessions as runs: what a run started nests under that run (Bugbot, #1966)", () => {
    const r1 = run('nightly', 'run-20261116-0900');
    const ask = run('nightly', 'ask-t1');
    const lone = run('nightly', 'ask-t2');
    const parents = new Map([[ask.key, r1.key], [lone.key, 'elsewhere|main']]);
    const out = sidebarAutomations({
      listed: [r1, ask, lone], rows: [r1, ask, lone], automations: [auto('nightly')], working: r => r === ask, parentOf: r => parents.get(r.key) ?? null,
    });
    // The ask under the run isn't a run (nor does it count as one working); one whose starter isn't listed is.
    expect(out[0].runs.map(r => r.workstream)).toEqual(['run-20261116-0900', 'ask-t2']);
    expect(out[0].allRuns).toHaveLength(2);
    expect(out[0].live).toBe(0);
  });

  it('counts a session drawn as a run in the section though its starter is up in Needs you (Devin, #1966)', () => {
    const needsYou = run('nightly', 'run-20261116-0900');
    const ask = run('nightly', 'ask-t1');
    const out = sidebarAutomations({
      listed: [ask], rows: [needsYou, ask], automations: [auto('nightly')], working: r => r === ask,
      parentOf: r => (r === ask ? needsYou.key : null),
    });
    expect(out[0].runs.map(r => r.workstream)).toEqual(['ask-t1']);
    expect(out[0].allRuns.map(r => r.workstream)).toEqual(['run-20261116-0900', 'ask-t1']);
    expect(out[0].live).toBe(1);
  });

  it('puts one with a working run first, then by its newest run, then by name, one with no run last', () => {
    const rows = [run('b', 'run-20261116-0900'), run('a', 'run-20261116-0900'), run('c', 'run-20261116-1200'), run('d', 'run-20261110-0900')];
    const out = sidebarAutomations({
      listed: rows, rows, automations: [auto('z'), auto('a'), auto('b'), auto('c'), auto('d')], working: r => r.projectId === 'd',
    });
    expect(out.map(e => e.name)).toEqual(['d', 'c', 'a', 'b', 'z']);
  });
});

describe('cardRuns', () => {
  const runs = ['r5', 'r4', 'r3', 'r2', 'r1'];
  const none = () => false;

  it('draws no run until unfolded, then its newest, as before the rework', () => {
    expect(cardRuns(runs, { unfolded: false, latestFirst: false, isOpen: none })).toMatchObject({ shown: [], folds: true, more: false });
    expect(cardRuns(runs, { unfolded: true, latestFirst: false, isOpen: none })).toMatchObject({ shown: runs, folds: true, more: false });
  });

  it('under the rework, always draws the latest run, and folds the older ones', () => {
    expect(cardRuns(runs, { unfolded: false, latestFirst: true, isOpen: none })).toEqual({ shown: ['r5'], folds: true, more: false, older: 4 });
    expect(cardRuns(runs, { unfolded: true, latestFirst: true, isOpen: none })).toEqual({ shown: runs, folds: true, more: false, older: 4 });
  });

  it('keeps the run on screen drawn when folded, and has nothing to fold with one run or none', () => {
    expect(cardRuns(runs, { unfolded: false, latestFirst: true, isOpen: r => r === 'r2' }).shown).toEqual(['r5', 'r2']);
    expect(cardRuns(['r1'], { unfolded: false, latestFirst: true, isOpen: none })).toEqual({ shown: ['r1'], folds: false, more: false, older: 0 });
    expect(cardRuns([], { unfolded: false, latestFirst: true, isOpen: none })).toMatchObject({ shown: [], folds: false, more: false });
  });

  it("doesn't stand an older run in for the newest when that one is listed elsewhere (Pinned, Needs you; Devin, #2310)", () => {
    expect(cardRuns(['r4', 'r3'], { unfolded: false, latestFirst: true, isOpen: none, newestElsewhere: true })).toEqual({ shown: [], folds: true, more: false, older: 2 });
    expect(cardRuns(['r4', 'r3'], { unfolded: false, latestFirst: true, isOpen: r => r === 'r3', newestElsewhere: true }).shown).toEqual(['r3']);
    expect(cardRuns(['r4'], { unfolded: false, latestFirst: true, isOpen: none, newestElsewhere: true }).folds).toBe(true);
  });

  it('offers Show all once unfolded past the cap', () => {
    const many = Array.from({ length: 14 }, (_, i) => `r${14 - i}`);
    expect(cardRuns(many, { unfolded: true, latestFirst: true, isOpen: none })).toMatchObject({ more: true });
    expect(cardRuns(many, { unfolded: true, latestFirst: true, isOpen: none }).shown).toHaveLength(10);
  });
});

describe('automationLine', () => {
  it('says its schedule, what is running and how many runs it has', () => {
    expect(automationLine({ subtitle: 'every 30 min', live: 0, allRuns: [run('a', 'r1'), run('a', 'r2')] })).toBe('every 30 min · 2 runs');
    expect(automationLine({ subtitle: 'paused: kept failing', live: 1, allRuns: [run('a', 'r1')] })).toBe('paused: kept failing · 1 running · 1 run');
    expect(automationLine({ subtitle: null, live: 0, allRuns: [] })).toBe('no runs yet');
  });
});

describe('automationChipTip', () => {
  it('says its working runs, else why it rests, else what its last run did', () => {
    expect(automationChipTip({ live: 1, lead: 'working', age: '2m', resting: 'Paused' })).toBe('A run is working, the newest for 2m');
    expect(automationChipTip({ live: 2, lead: 'working', age: null, resting: null })).toBe('2 runs are working');
    expect(automationChipTip({ live: 0, lead: 'done', age: '30m', resting: 'The schedule is off; Run now still works' }))
      .toBe('The schedule is off; Run now still works');
    expect(automationChipTip({ live: 0, lead: 'done', age: '30m', resting: null })).toBe('Its last run finished 30m ago');
    expect(automationChipTip({ live: 0, lead: 'off', age: '2h', resting: null })).toBe('Its last run finished 2h ago');
    expect(automationChipTip({ live: 0, lead: 'unread', age: '5m', resting: null })).toBe('Its last run needs you, waiting 5m');
    expect(automationChipTip({ live: 0, lead: 'error', age: '1h', resting: null })).toBe('Its last run failed 1h ago');
    expect(automationChipTip({ live: 0, lead: null, age: null, resting: null })).toBe('No runs yet');
  });
});
