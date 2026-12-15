// Try early: what What's new's Try early tab shows, as
// pure functions of the rows GET /api/try-early answers, the What's new
// entries and the flags that are on, so each is tested without a browser.
import type { FlagKey } from '../flags';
import { parseSeen } from './view';
import type { WhatsNewEntry } from './whatsNew';

/** As backend/src/services/tryEarly.ts has it. */
export type TryEarlyState = 'off' | 'on' | 'team' | 'opted-out' | 'paused';

export interface TryEarlyRow {
  flag: FlagKey;
  title: string;
  line: string;
  /** Its primary What's new entry's id. */
  entry: string;
  requires: FlagKey[];
  requiredBy: FlagKey[];
  state: TryEarlyState;
}

export interface TryEarlyAnswer { rows: TryEarlyRow[]; earlyAccess: string[]; earlyAccessOff: string[] }

/** The localStorage key holding the flags whose rows were already seen, as a JSON array. */
export const TRY_EARLY_SEEN_KEY = 'termag.tryEarly.seen';

/** Whether the person gets the feature now. */
export const isOnFor = (state: TryEarlyState) => state === 'on' || state === 'team';

/**
 * The rows to show: each one whose primary entry this person would see with
 * the row's flag on. A flag the entry also needs that isn't in Try early (the
 * chrome refresh, say) and is off for them would leave the switch doing
 * nothing they can see, so that row is left out.
 */
export function visibleRows(rows: readonly TryEarlyRow[], entries: readonly WhatsNewEntry[], isOn: (flag: FlagKey) => boolean): TryEarlyRow[] {
  const inTab = new Set<string>(rows.map(r => r.flag));
  return rows.filter(row => {
    const entry = entries.find(e => e.id === row.entry);
    return !entry || entry.flags.every(f => inTab.has(f) || isOn(f));
  });
}

/** The entries a row's flag gates: its primary entry first, then the rest newest first. */
export function includedEntries(row: TryEarlyRow, entries: readonly WhatsNewEntry[]): WhatsNewEntry[] {
  const mine = entries.filter(e => e.flags.includes(row.flag));
  return [...mine.filter(e => e.id === row.entry), ...mine.filter(e => e.id !== row.entry)];
}

/** "Projects in the sidebar", "A and B", "A, B and C". */
export function titleList(titles: readonly string[]): string {
  return titles.length < 2 ? titles.join('') : `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

/**
 * The line under a row's copy, or null: whether it's on for them and why, or
 * what switching it on takes with it. `titleOf` names another row's flag.
 */
export function statusLine(row: TryEarlyRow, rows: readonly TryEarlyRow[], titleOf: (flag: FlagKey) => string): { tone: 'on' | 'team' | 'off' | 'paused' | 'needs'; lead?: string; text: string } | null {
  switch (row.state) {
    case 'team': return { tone: 'team', lead: 'On for you', text: "you're in the team's rollout" };
    case 'on': return { tone: 'on', lead: 'On for you', text: 'you switched it on' };
    case 'opted-out': return { tone: 'off', lead: 'Off for you', text: 'the team has it on for you; switch it back on anytime' };
    case 'paused': return { tone: 'paused', lead: 'Paused by the team', text: "it's off for everyone for now, and comes back on for you if they turn it on again" };
    case 'off': {
      const needs = row.requires.filter(f => { const r = rows.find(x => x.flag === f); return r && !isOnFor(r.state); });
      return needs.length ? { tone: 'needs', text: `Needs ${titleList(needs.map(titleOf))}, which turns on with it` } : null;
    }
  }
}

/** After a switch: the other rows whose state it changed, as a note ("Project files turned off too"), or null. */
export function changeNote(flag: FlagKey, before: readonly TryEarlyRow[], after: readonly TryEarlyRow[]): string | null {
  const was = new Map(before.map(r => [r.flag, isOnFor(r.state)]));
  const moved = after.filter(r => r.flag !== flag && was.has(r.flag) && was.get(r.flag) !== isOnFor(r.state));
  if (!moved.length) return null;
  const on = moved.filter(r => isOnFor(r.state)).map(r => r.title);
  const off = moved.filter(r => !isOnFor(r.state)).map(r => r.title);
  return [on.length && `${titleList(on)} turned on too, because this needs ${on.length === 1 ? 'it' : 'them'}.`, off.length && `${titleList(off)} turned off too, because ${off.length === 1 ? 'it needs' : 'they need'} this.`]
    .filter(Boolean).join(' ');
}

export function parseTryEarlySeen(raw: string | null): Set<string> { return parseSeen(raw); }

/** The rows not seen yet, by flag. A paused row isn't new: there is nothing to try. */
export function unseenTryEarly(rows: readonly TryEarlyRow[], seen: ReadonlySet<string>): FlagKey[] {
  return rows.filter(r => r.state !== 'paused' && !seen.has(r.flag)).map(r => r.flag);
}
