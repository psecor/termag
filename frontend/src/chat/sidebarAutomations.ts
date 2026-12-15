// The redesigned sidebar's Automations: the bottom row's section lists
// automations, not runs. Each automation once, with its schedule, its state (a live run, paused, off) and its latest
// run; its runs are under it, newest first, and on its page. A run that needs you (an approval, a failed turn) is in
// Needs you as any session is, and still counts for its automation's state here. Pure, so it's tested on its own;
// pages/chat/ProjectsList.tsx draws it.
import type { AutomationView } from '../services/api';
import { newestRunsFirst, shownRuns } from '../utils/automationRuns';
import type { RowStateKind } from './rowState';

/** What the section reads of a run: the session row of an automation's workstream other than main. */
export interface AutomationRunRow {
  key: string;
  projectId: string;
  projectName: string;
  workstream: string;
  kind?: string | null;
}

export interface SidebarAutomation<R extends AutomationRunRow> {
  projectId: string;
  /** The automation's name (its project's). */
  name: string;
  /** Its settings (schedule, timezone, paused), once the automations list has answered. */
  automation: AutomationView | null;
  /** The runs listed under it, newest first: the section's own (Needs you's and Pinned's stay there). */
  runs: R[];
  /** Every run it has in the list, newest first, wherever it's listed: what its state and counts read. */
  allRuns: R[];
  /** How many of its runs are working now. */
  live: number;
  /**
   * The run its card's mark and time are: a working one (the most recent to start), else its newest. Null with no run.
   */
  lead: R | null;
}

const automationSession = (r: AutomationRunRow) => r.kind === 'automation' && r.workstream !== 'main';

/**
 * The automations the section lists: every automation of the person's that isn't archived (from the list, before its
 * first run too), and any whose runs are listed though the list hasn't answered or doesn't have it. `listed` are the
 * section's rows; `rows` every session, for the runs listed elsewhere. Those with a working run first, then by their
 * newest run (newest first), then by name; one with no run after those with one.
 *
 * A run is a top-level session of the automation's project, as the explorers count them (utils/automationRuns.ts
 * groupRuns over the top of each tree): one started by another listed session (`parentOf`, an ask or a spawn a run
 * sent) nests under that session instead, and isn't a run of its own (Bugbot, #1966).
 */
export function sidebarAutomations<R extends AutomationRunRow>(input: {
  listed: readonly R[];
  rows: readonly R[];
  automations: readonly AutomationView[] | null;
  working: (row: R) => boolean;
  /** The key of the session that started this one (chat/agentTree.ts links), or null. */
  parentOf?: (row: R) => string | null;
}): Array<SidebarAutomation<R>> {
  const { listed, rows, automations, working, parentOf = () => null } = input;
  // Top-level among `keys`: started by nothing in them.
  const topIn = (keys: ReadonlySet<string>) => (r: R) => { const p = parentOf(r); return p === null || p === r.key || !keys.has(p); };
  const byProject = new Map<string, SidebarAutomation<R>>();
  const entry = (projectId: string, name: string): SidebarAutomation<R> => {
    let e = byProject.get(projectId);
    if (!e) {
      e = { projectId, name, automation: null, runs: [], allRuns: [], live: 0, lead: null };
      byProject.set(projectId, e);
    }
    return e;
  };
  // Archived, it no longer runs and has no card, whatever runs of it are still listed (Bugbot, #1966); shared with
  // you, its runs are in Shared with me.
  const left = new Set<string>();
  for (const a of automations ?? []) {
    if (a.archived || a.owner === false) { left.add(a.projectId); continue; }
    entry(a.projectId, a.projectName).automation = a;
  }
  const listedKeys = new Set(listed.map(r => r.key));
  const listedTop = topIn(listedKeys);
  const rowsTop = topIn(new Set(rows.map(r => r.key)));
  for (const r of listed) if (automationSession(r) && listedTop(r) && !left.has(r.projectId)) entry(r.projectId, r.projectName).runs.push(r);
  // What a card counts is what the list draws as a run: one in the section by the section's own trees (a session
  // whose starter is up in Needs you is a root there), one elsewhere by the whole list's (Devin, #1966).
  for (const r of rows) {
    if (!automationSession(r) || left.has(r.projectId) || !(listedKeys.has(r.key) ? listedTop(r) : rowsTop(r))) continue;
    const e = byProject.get(r.projectId);
    // A run listed elsewhere counts only for an automation the section has.
    if (e) e.allRuns.push(r);
    else if (listedKeys.has(r.key)) entry(r.projectId, r.projectName).allRuns.push(r);
  }
  const out = [...byProject.values()];
  for (const e of out) {
    e.runs = newestRunsFirst(e.runs, r => r.workstream);
    e.allRuns = newestRunsFirst(e.allRuns, r => r.workstream);
    const live = e.allRuns.filter(working);
    e.live = live.length;
    e.lead = live[0] ?? e.allRuns[0] ?? null;
  }
  const newest = (e: SidebarAutomation<R>) => e.allRuns[0]?.workstream ?? null;
  return out.sort((x, y) => {
    if ((x.live > 0) !== (y.live > 0)) return x.live > 0 ? -1 : 1;
    const nx = newest(x);
    const ny = newest(y);
    if (nx !== ny) {
      if (nx === null) return 1;
      if (ny === null) return -1;
      // Run names are their occurrence (run-<yyyymmdd>-<hhmm>), so they sort by time.
      const byTime = newestRunsFirst([nx, ny], n => n)[0] === nx ? -1 : 1;
      return byTime;
    }
    return x.name.localeCompare(y.name);
  });
}

/**
 * The runs an automation's card draws under it, newest first, and whether its chevron and Show all are there. Until
 * the rework, none until it's unfolded, then its newest (and the one on screen). With automations-rework-enabled
 * ("typically I only care about the latest one") its latest run is always there, and the chevron
 * unfolds the older ones: so it folds only when there's more than one.
 */
export function cardRuns<R>(runs: readonly R[], opts: {
  unfolded: boolean; latestFirst: boolean; isOpen: (run: R) => boolean;
  /** Its newest run is listed elsewhere (Pinned, Needs you): no older one stands in for it under the card (Devin, #2310). */
  newestElsewhere?: boolean;
}): {
  shown: R[];
  /** Whether the chevron is there: there is something to fold. */
  folds: boolean;
  /** Show all on its page: unfolded, with runs beyond what's drawn. */
  more: boolean;
  /** How many the chevron folds: all but the latest drawn (all of them when the newest is elsewhere). */
  older: number;
} {
  const { unfolded, latestFirst, isOpen, newestElsewhere = false } = opts;
  const lead = latestFirst && !newestElsewhere ? 1 : 0;
  const shown = unfolded ? shownRuns(runs, isOpen) : lead ? shownRuns(runs, isOpen, 1) : runs.filter(isOpen).slice(0, 1);
  return { shown: latestFirst || unfolded ? shown : [], folds: runs.length > lead, more: unfolded && runs.length > shown.length, older: runs.length - lead };
}

/** What an automation's card says after its name: its schedule in words, or why it isn't running. */
export function automationLine(e: Pick<SidebarAutomation<AutomationRunRow>, 'live' | 'allRuns'> & { subtitle: string | null }): string {
  const runs = `${e.allRuns.length} ${e.allRuns.length === 1 ? 'run' : 'runs'}`;
  const live = e.live > 0 ? `${e.live} running` : null;
  return [e.subtitle, live, e.allRuns.length ? runs : 'no runs yet'].filter(Boolean).join(' · ');
}

/**
 * What an automation's card's chip means, in words, for its tooltip: its working runs, else why it's at rest
 * (`resting`: paused or switched off, automationsView.ts automationState), else what its newest run did and when.
 */
export function automationChipTip(a: { live: number; lead: RowStateKind | null; age: string | null; resting: string | null }): string {
  const { live, lead, age, resting } = a;
  if (live > 0) return `${live === 1 ? 'A run is' : `${live} runs are`} working${age ? `, the newest for ${age}` : ''}`;
  if (resting) return resting;
  if (!lead) return 'No runs yet';
  if (lead === 'approval' || lead === 'unread') return `Its last run needs you${age ? `, waiting ${age}` : ''}`;
  if (lead === 'error') return `Its last run failed${age ? ` ${age} ago` : ''}`;
  if (lead === 'working') return `Its last run is working${age ? `, for ${age}` : ''}`;
  return `Its last run finished${age ? ` ${age} ago` : ''}`;
}
