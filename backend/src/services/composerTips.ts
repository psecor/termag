/**
 * Composer tips: what a person has seen, snoozed and dismissed of the simple UI's tips above
 * the chat composer, kept per (person, tip) in `tip_states` so it holds on every device. The tips themselves (their
 * conditions, copy and actions) live in the browser's registry, frontend/src/chat/tips/registry.ts; the server keeps
 * only ids and times, and never decides whether a tip applies.
 *
 * Behind chat-composer-tips-enabled, read for the person.
 */
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';

export const COMPOSER_TIPS_FLAG = 'chat-composer-tips-enabled';
export const COMPOSER_TIPS_DISABLED = 'chat_composer_tips_disabled';

export const composerTipsEnabled = (user: FlagUser): Promise<boolean> => boolVariation(COMPOSER_TIPS_FLAG, user, false);

/** A registry id: lower-case words and dashes, as `idle-compaction`. */
export const isTipId = (id: unknown): id is string => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id);

export interface TipStateView {
  tipId: string;
  /** When it first showed this person, on any device (ISO), or null. */
  shownAt: string | null;
  kind: 'snooze' | 'dismiss' | null;
  /** A snooze's end (ISO); null for a dismiss or no answer. */
  until: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The menu's lengths. A month is 30 days. */
export const SNOOZE_MS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS } as const;
/** A date the person picks: from an hour off to a year off. */
export const CUSTOM_SNOOZE_MIN_MS = 60 * 60 * 1000;
export const CUSTOM_SNOOZE_MAX_MS = 366 * DAY_MS;

export type TipAnswer = { kind: 'snooze'; until: Date } | { kind: 'dismiss'; until: null };

/**
 * A PUT body as an answer: `{ snooze: 'day' | 'week' | 'month' }`, `{ snoozeUntil: <ISO time> }` (a date the person
 * picked, an hour to a year from now) or `{ dismiss: true }`. Exactly one of them; anything else is an error to show.
 */
export function answerOf(body: unknown, now: Date): { ok: true; answer: TipAnswer } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== 1) return { ok: false, error: 'Send one of snooze, snoozeUntil or dismiss' };
  if (keys[0] === 'dismiss') {
    return b.dismiss === true ? { ok: true, answer: { kind: 'dismiss', until: null } } : { ok: false, error: 'dismiss must be true' };
  }
  if (keys[0] === 'snooze') {
    const ms = typeof b.snooze === 'string' ? SNOOZE_MS[b.snooze as keyof typeof SNOOZE_MS] : undefined;
    if (!ms || !Object.prototype.hasOwnProperty.call(SNOOZE_MS, b.snooze as string)) return { ok: false, error: 'snooze must be day, week or month' };
    return { ok: true, answer: { kind: 'snooze', until: new Date(now.getTime() + ms) } };
  }
  if (keys[0] === 'snoozeUntil') {
    const t = typeof b.snoozeUntil === 'string' ? Date.parse(b.snoozeUntil) : NaN;
    if (!Number.isFinite(t)) return { ok: false, error: 'snoozeUntil must be a time' };
    const ahead = t - now.getTime();
    if (ahead < CUSTOM_SNOOZE_MIN_MS || ahead > CUSTOM_SNOOZE_MAX_MS) return { ok: false, error: 'snoozeUntil must be an hour to a year from now' };
    return { ok: true, answer: { kind: 'snooze', until: new Date(t) } };
  }
  return { ok: false, error: 'Send one of snooze, snoozeUntil or dismiss' };
}

type Row = { tipId: string; shownAt: Date | null; kind: string | null; until: Date | null };
export const tipStateView = (r: Row): TipStateView => ({
  tipId: r.tipId,
  shownAt: r.shownAt ? r.shownAt.toISOString() : null,
  kind: r.kind === 'snooze' || r.kind === 'dismiss' ? r.kind : null,
  until: r.kind === 'snooze' && r.until ? r.until.toISOString() : null,
});

const select = { tipId: true, shownAt: true, kind: true, until: true } as const;

export async function listTipStates(userId: string): Promise<TipStateView[]> {
  const rows = await prisma.tipState.findMany({ where: { userId }, select, orderBy: { tipId: 'asc' } });
  return rows.map(tipStateView);
}

/** The tip showed this person: keeps the first time, so a second device or a reload doesn't restart the day. */
export async function markTipShown(userId: string, tipId: string, now: Date): Promise<TipStateView> {
  await prisma.tipState.createMany({ data: [{ userId, tipId, shownAt: now }], skipDuplicates: true });
  await prisma.tipState.updateMany({ where: { userId, tipId, shownAt: null }, data: { shownAt: now } });
  return tipStateView(await prisma.tipState.findUniqueOrThrow({ where: { userId_tipId: { userId, tipId } }, select }));
}

/**
 * A snooze or a dismiss; a later one replaces it. An insert that skips a duplicate, then an update, as markTipShown
 * does: an upsert reads, then inserts, so a showing that made the row in between failed the answer on the unique key
 * (Bugbot, #2655). The row is never made with shownAt: only the browser's report of a showing says when it first
 * showed (Devin, #2655).
 */
export async function answerTip(userId: string, tipId: string, answer: TipAnswer): Promise<TipStateView> {
  const data = { kind: answer.kind, until: answer.until };
  await prisma.tipState.createMany({ data: [{ userId, tipId, ...data }], skipDuplicates: true });
  await prisma.tipState.updateMany({ where: { userId, tipId }, data });
  return tipStateView(await prisma.tipState.findUniqueOrThrow({ where: { userId_tipId: { userId, tipId } }, select }));
}

/** Undo an answer (the card's Undo after a dismiss by mistake): the tip may show again. Keeps when it showed. */
export async function clearTipAnswer(userId: string, tipId: string): Promise<void> {
  await prisma.tipState.updateMany({ where: { userId, tipId }, data: { kind: null, until: null } });
}
