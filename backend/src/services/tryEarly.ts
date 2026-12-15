// Try early: what each opt-in flag's row says for one
// person, and what switching one changes in their two lists. Pure, so it's
// tested on its own (tryEarly.test.ts); routes/tryEarly.ts reads the flag source
// and the user row around it.
//
// A row's state comes from two evaluations of the flag: `team`, for the
// person with no opt-ins (what the team's rollout gives them), and `mine`,
// with their opt-ins (what they get). The flag source's reason for `team` says
// whether the flag is off (the team paused it) or reaches them by its default
// rule (on for everyone, so nothing is left to try).
import { OPT_IN_FLAGS, optInSpec, type OptInFlagKey } from '../flags';

/** As the flag source serves the flag: its value and the kind of its reason (OFF, FALLTHROUGH, RULE_MATCH, TARGET_MATCH, …). */
export interface Served { value: boolean; reason: string }

/**
 * - `off`: the team's rollout doesn't give it to them, and they haven't switched it on;
 * - `on`: they switched it on, and get it;
 * - `team`: the team's rollout gives it to them (they can switch it off for themselves);
 * - `opted-out`: the team's rollout gives it to them, and they switched it off;
 * - `paused`: they switched it on, and the team has turned the flag off.
 */
export type TryEarlyState = 'off' | 'on' | 'team' | 'opted-out' | 'paused';

export interface TryEarlyLists { earlyAccess: string[]; earlyAccessOff: string[] }

export interface TryEarlyRow {
  flag: OptInFlagKey;
  title: string;
  line: string;
  /** Its primary What's new entry's id. */
  entry: string;
  /** The opt-in flags it needs, switched on with it. */
  requires: OptInFlagKey[];
  /** The opt-in flags that need it, switched off with it. */
  requiredBy: OptInFlagKey[];
  state: TryEarlyState;
}

/** A row's state, or null when it has no row for this person. */
export function rowState(team: Served | undefined, mine: Served | undefined, optedIn: boolean, optedOut: boolean): TryEarlyState | null {
  // the flag source couldn't answer (no client yet, the flag gone): no row rather than a guess.
  if (!team || !mine || team.reason === 'ERROR' || mine.reason === 'ERROR') return null;
  // Off for everyone: say why to someone who chose it; nobody else needs a row.
  if (team.reason === 'OFF') return optedIn ? 'paused' : null;
  if (team.value) {
    if (!mine.value) return 'opted-out';
    // On for everyone by its default rule: nothing left to try.
    return team.reason === 'FALLTHROUGH' ? null : 'team';
  }
  return mine.value ? 'on' : 'off';
}

const requiresOf = (key: OptInFlagKey) => (optInSpec(key).requires ?? []) as OptInFlagKey[];

/** `key` and every opt-in flag it needs, directly or through another, in that order. */
export function withRequires(key: OptInFlagKey): OptInFlagKey[] {
  const out: OptInFlagKey[] = [key];
  for (let i = 0; i < out.length; i++) for (const need of requiresOf(out[i])) if (!out.includes(need)) out.push(need);
  return out;
}

/** `key` and every opt-in flag that needs it, directly or through another, in that order. */
export function withRequiredBy(key: OptInFlagKey): OptInFlagKey[] {
  const out: OptInFlagKey[] = [key];
  for (let i = 0; i < out.length; i++) for (const k of OPT_IN_FLAGS) if (!out.includes(k) && requiresOf(k).includes(out[i])) out.push(k);
  return out;
}

/** Every row this person has, in registry order. */
export function tryEarlyRows(lists: TryEarlyLists, team: ReadonlyMap<string, Served>, mine: ReadonlyMap<string, Served>): TryEarlyRow[] {
  return OPT_IN_FLAGS.flatMap(flag => {
    const state = rowState(team.get(flag), mine.get(flag), lists.earlyAccess.includes(flag), lists.earlyAccessOff.includes(flag));
    if (!state) return [];
    const { title, line, entry } = optInSpec(flag);
    return [{ flag, title, line, entry, requires: requiresOf(flag), requiredBy: withRequiredBy(flag).slice(1), state }];
  });
}

/**
 * The first flag a switch wouldn't move, served with the lists it would write,
 * or null when it works: on needs the flag and everything it requires to come
 * out on, off needs the flag and everything that requires it to come out off.
 * That catches whatever stops the rules from reaching the person: the flag (or
 * one it needs) turned off, a team rule or target serving the other value
 * ahead of them, the rules not added yet, or the flag source not answering (no
 * value at all), so a switch never reports a change that didn't happen.
 */
export function unmetSwitch(flag: OptInFlagKey, on: boolean, served: ReadonlyMap<string, Served>): OptInFlagKey | null {
  for (const key of on ? withRequires(flag) : withRequiredBy(flag)) {
    const s = served.get(key);
    if (!s || s.reason === 'ERROR' || s.value !== on) return key;
  }
  return null;
}

/**
 * The lists after switching `flag` on or off, with `teamOn` saying which flags
 * the team's rollout gives the person. On: the flag and what it requires come
 * out of earlyAccessOff, and each one the team doesn't give them goes into
 * earlyAccess. Off: the flag and what needs it come out of earlyAccess, and
 * each one the team gives them goes into earlyAccessOff. Only opt-in flags are
 * kept, so a list never grows past the opt-in list.
 */
export function applyToggle(flag: OptInFlagKey, on: boolean, lists: TryEarlyLists, teamOn: (key: OptInFlagKey) => boolean): TryEarlyLists {
  const keep = (list: readonly string[]) => list.filter((k): k is OptInFlagKey => (OPT_IN_FLAGS as readonly string[]).includes(k));
  const early = new Set(keep(lists.earlyAccess));
  const off = new Set(keep(lists.earlyAccessOff));
  for (const key of on ? withRequires(flag) : withRequiredBy(flag)) {
    if (on) {
      off.delete(key);
      if (!teamOn(key)) early.add(key);
    } else {
      early.delete(key);
      if (teamOn(key)) off.add(key);
    }
  }
  // In registry order, so the same choices always make the same lists (and the same context).
  return { earlyAccess: OPT_IN_FLAGS.filter(k => early.has(k)), earlyAccessOff: OPT_IN_FLAGS.filter(k => off.has(k)) };
}
