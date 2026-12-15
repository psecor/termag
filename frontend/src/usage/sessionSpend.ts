// A chat's own spend on its header (Per chat; T11a),
// behind session-spend-enabled. Pure: the day the figure counts from and the
// words it reads as. The figure is GET /api/usage/spend/sessions's: the chat's
// whole lifetime in the ledger (UTC days, from the workstream's creation day
// through today), with the asks it sent that ran on the person's own boxes
// folded in. Not a month's: a chat's spend is the chat's (2026-12-07).
//
// What it says (the spend PRD and review feedback):
// - whose it is, on the figure itself: "This chat: $252" on a header, a bare
//   "$12" on a sidebar row, whose tip says it is that chat's;
// - its first day in its tip, "since Nov 28", and its scope said once there:
//   termag only, a list-price estimate before the flag source's discounts, asks
//   included, and the tokens it couldn't price;
// - nothing priced (no turns yet, or only unpriced models such as Fireworks
//   Auto, which the route counts as $0) folds into a quiet marker rather than
//   a "$0.00" on every header;
// - a chat no scan has seen yet (the route's `counted` false: created after its
//   box's last scan, nothing in the ledger) is "not counted yet", not "no priced
//   spend", and every tip says when the figure was counted, since the ledger only
//   moves when the box is scanned, every 5 minutes (#2541/#2552).
import { instantWords, moneyFine, TERMAG_ONLY, timeWords } from './pace';
import { tokensWords } from './spend';

const shortDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Below this the figure rounds to nothing a person could act on: the quiet marker. */
export const QUIET_BELOW_USD = 0.005;

/**
 * The first UTC day the figure counts, as the route counts it: the route's own `since` when it says one, else the
 * workstream's creation day; null when neither is known (an older backend and a row without its creation time).
 * The day ledger is never pruned by age, so no retention start comes before it.
 */
export function sessionSpendSince(createdAt: string | null | undefined, now: Date, since?: string | null): string | null {
  const today = dayKey(now);
  if (since && DAY.test(since)) return since <= today ? since : today;
  const created = createdAt ? new Date(createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) return null;
  const day = dayKey(created);
  return day <= today ? day : today;
}

/** "since Nov 28", "since Nov 28, 2025" for a day of an earlier year, or "since it started" for none known. */
export function sinceWords(day: string | null, now: Date): string {
  if (!day) return 'since it started';
  const d = new Date(`${day}T00:00:00Z`);
  const words = shortDay.format(d);
  return day.slice(0, 4) === dayKey(now).slice(0, 4) ? `since ${words}` : `since ${words}, ${day.slice(0, 4)}`;
}

/**
 * What the route says beyond the figure (`?split=1`): its first day, the tokens it counted $0, when the chat's box
 * was last scanned, and whether a scan has seen the chat yet. Older backends omit them.
 */
export interface SessionSpendExtra { since?: string | null; unpricedTokens?: number | null; scannedAt?: string | null; counted?: boolean | null }

/** How often the sampler scans a box, so how long a figure can stand still (backend tokenUsageSampler). */
export const SCAN_EVERY_MIN = 5;
const WEEK_MS = 6 * 86_400_000;

/**
 * " Counted as of Mon 3:40 PM EST; spend is counted every 5 minutes.": when the figure was counted (its box's last
 * scan), with the day for one more than a few days old; nothing when the route didn't say.
 */
export function countedWords(scannedAt: string | null | undefined, now: Date): string {
  const when = scanWords(scannedAt, now);
  return when ? ` Counted as of ${when}; spend is counted every ${SCAN_EVERY_MIN} minutes.` : '';
}

/** "Mon 3:40 PM EST" (with the date once it's a week old), or '' for no scan time. */
function scanWords(scannedAt: string | null | undefined, now: Date): string {
  const at = scannedAt ? Date.parse(scannedAt) : NaN;
  if (!Number.isFinite(at)) return '';
  return now.getTime() - at < WEEK_MS ? timeWords(scannedAt!) : instantWords(scannedAt!);
}

export interface SessionSpendView {
  /** True for the quiet marker: nothing priced in the chat's lifetime, or not counted yet. */
  quiet: boolean;
  /** True when no scan has seen the chat yet: its 0 is "not counted yet", not "nothing spent". */
  pending: boolean;
  /** What a header shows (chat mode's, Lab's top bar): "This chat: $12", or "This chat: –" for the quiet marker. */
  text: string;
  /** What a sidebar row shows, whose chat and first day left to the tip: "$12", or the quiet marker's "–" (T11b). */
  figure: string;
  /** The figure in words, for a screen reader. */
  label: string;
  /** The tip: whose figure it is, from when, and what it covers, said once. */
  tip: string;
  /** The tip without its lead: what the figure covers, for a line that has already said whose and since when. */
  about: string;
}

/**
 * The tip's split (review on #2549): of the figure, what ran in the chat itself and what in the asks it sent, as the
 * route splits it (by chat: an ask's rows are its own ask chat's). Nothing when it sent no priced asks, or when the
 * route didn't split it.
 */
export function splitWords(usd: number, asksUsd: number | null | undefined): string {
  if (asksUsd == null || !(asksUsd >= QUIET_BELOW_USD)) return '';
  // Under a cent the header reads "<$0.01" (moneyFine), which a split in cents would contradict (Bugbot on #2552).
  if (!(usd >= 0.01)) return '';
  // In whole cents, the chat's part what is left of the total: the parts always add up to the total they name
  // (Bugbot on #2552), which the tip says to the cent, since the header's figure is rounded.
  // Cents as the header's moneyFine rounds them (toFixed), so a half-cent total reads the same in both (Devin on #2552).
  const totalC = Math.round(Number(usd.toFixed(2)) * 100);
  // The asks' cents the same way, so a half-cent share doesn't read a cent high (Bugbot on #2552).
  const asksC = Math.min(totalC, Math.round(Number(asksUsd.toFixed(2)) * 100));
  return ` Of its ${cents(totalC)}, ${cents(totalC - asksC)} ran in this chat and ${cents(asksC)} in the asks it sent.`;
}

const centsFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cents = (c: number) => centsFormat.format(c / 100);

/** The tip's line for the tokens the route couldn't price: counted as $0, said, never priced. */
export function unpricedWords(tokens: number | null | undefined): string {
  if (tokens == null || !(tokens >= 1)) return '';
  return ` ${tokensWords(tokens)} tokens on models with no list price count as $0.`;
}

/**
 * A chat's figure for a workstream's `usd`, with its asks' share (`asksUsd`) in the tip when the route split it, and
 * the route's first day, unpriced tokens, scan time and `counted` (`extra`) when it said them.
 */
export function sessionSpendView(usd: number, createdAt: string | null | undefined, now: Date, asksUsd?: number | null, extra: SessionSpendExtra = {}): SessionSpendView {
  const since = sinceWords(sessionSpendSince(createdAt, now, extra.since), now);
  const scope = `${TERMAG_ONLY[0].toUpperCase()}${TERMAG_ONLY.slice(1)}, UTC days. It includes the asks this chat sent that ran on your own boxes.`;
  const unpriced = unpricedWords(extra.unpricedTokens);
  const counted = countedWords(extra.scannedAt, now);
  // Only an empty figure can be not counted yet: the route says so only for a chat with nothing in the ledger.
  if (extra.counted === false && !(usd >= QUIET_BELOW_USD)) {
    const when = scanWords(extra.scannedAt, now);
    const why = when ? `it started after its box's last scan, ${when}` : 'its box hasn\'t been scanned since it started';
    return {
      quiet: true,
      pending: true,
      text: 'This chat: not counted yet',
      figure: '…',
      label: 'This chat: spend not counted yet',
      tip: `This chat's spend isn't counted yet: ${why}. Spend is counted every ${SCAN_EVERY_MIN} minutes, so its first figure comes with the next scan. ${scope}`,
      about: `Spend is counted every ${SCAN_EVERY_MIN} minutes, so its first figure comes with the next scan. ${scope}`,
    };
  }
  if (!(usd >= QUIET_BELOW_USD)) {
    return {
      quiet: true,
      pending: false,
      text: 'This chat: –',
      figure: '–',
      label: `This chat: no priced spend ${since}`,
      tip: `No priced spend in this chat ${since}, its first day. Unpriced models, such as Fireworks Auto, count as $0.${unpriced} ${scope}${counted}`,
      about: `Unpriced models, such as Fireworks Auto, count as $0.${unpriced} ${scope}${counted}`,
    };
  }
  const money = moneyFine(usd);
  const about = `An estimate at list prices, before the flag source's discounts. ${scope}${splitWords(usd, asksUsd)}${unpriced}${counted}`;
  return {
    quiet: false,
    pending: false,
    text: `This chat: ${money}`,
    figure: money,
    label: `This chat: ${money} spent ${since}`,
    tip: `This chat's spend ${since}, its first day. ${about}`,
    about,
  };
}
