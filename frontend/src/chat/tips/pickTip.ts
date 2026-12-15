// Composer tips: which tip, if any, shows above this composer now. Pure.
import type { TipState } from '../../services/api';
import type { Tip, TipContext, TipMoment } from './types';

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface PickInput {
  tips: readonly Tip<TipMoment>[];
  ctx: TipContext;
  /** The person's tip states from the server; null until they've been read, and nothing shows before. */
  states: readonly TipState[] | null;
  /** A card that needs the person is showing (a sign-in, a handoff, the trust note, a held message, an approval). */
  blocked: boolean;
}

export interface Picked { tip: Tip<TipMoment>; moment: TipMoment }

const time = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * The one tip to show, or null. Nothing while a turn runs, while a card that needs the person shows, in a chat they
 * don't own, or before the states are read. Of the tips whose `when` holds, the highest priority that is:
 * - not dismissed;
 * - not snoozed, and if a snooze has ended, about something that happened after it ended;
 * - already shown to them, or the only tip that has first shown them in the last day.
 */
export function pickTip({ tips, ctx, states, blocked }: PickInput): Picked | null {
  if (!states || blocked || ctx.chat.running || ctx.project.role === 'collaborator') return null;
  const byId = new Map(states.map(s => [s.tipId, s]));
  const shownToday = (except: string) => states.some(s => s.tipId !== except && (time(s.shownAt) ?? -Infinity) > ctx.now - DAY_MS);
  const ordered = [...tips].sort((a, b) => b.priority - a.priority);
  for (const tip of ordered) {
    const st = byId.get(tip.id);
    if (st?.kind === 'dismiss') continue;
    const until = st?.kind === 'snooze' ? time(st.until) : null;
    if (until != null && until > ctx.now) continue;
    let moment: TipMoment | null = null;
    try { moment = tip.when(ctx); } catch { moment = null; }
    if (!moment) continue;
    if (until != null && moment.at <= until) continue;
    if (!st?.shownAt && shownToday(tip.id)) continue;
    return { tip, moment };
  }
  return null;
}

/** A picked date's snooze end: 9 in the morning, local time, that day. */
export function snoozeUntilDay(year: number, month: number, day: number): Date {
  return new Date(year, month - 1, day, 9, 0, 0, 0);
}
