// The person's own spend as the browser shows it:
// the answer of GET /api/usage/spend, and what the shared SpendSummary, the
// Chat widget headline and the Labs surfaces say about it. Pure, so every
// surface reads the numbers the same way. The ledger's own figure — termag
// only, an estimate at list prices — not the seat's.
import { moneyFine, moneyShort } from './pace';
import { modelWords } from './termag';
import { backendWords, ledgerModelWords } from './spendBreakdown';

export interface SpendBackend { backend: string; monthUsd: number; todayUsd: number; unpricedTokens: number }
/** One provider; `byBackend`, the same split by inference backend (Bedrock, Fireworks…), absent from an older backend. */
export interface SpendProvider { provider: string; monthUsd: number; todayUsd: number; unpricedTokens: number; byBackend?: SpendBackend[] }
export interface UnpricedModel { provider: string; model: string; backend: string; tokens: number }

/** `SpendSummary` on the backend (services/usageSpendSummary.ts), as GET /api/usage/spend answers it. */
export interface SpendSummaryData {
  month: { usd: number; from: string; to: string };
  today: { usd: number; date: string };
  byProvider: SpendProvider[];
  coverage: {
    /** Poller estimates' tokens: they add no dollars. */
    estimatedTokens: number;
    /** Tokens of models with no list price, counted $0. */
    unpricedTokens: number;
    unpriced: UnpricedModel[];
    unattributedUsd: number;
    attributableUsd: number;
    unattributedShare: number | null;
    excluded: { cloudUsd: number; homeOrTmpUsd: number };
  };
  /**
   * Cursor at Cursor's rates (backend services/cursorSpendEstimate.ts): an
   * estimate from the poller's tokens, in none of the figures above. Absent
   * while cursor-spend-estimate-enabled is off; null when no Cursor tokens were seen.
   */
  cursorEstimate?: CursorEstimate | null;
}

export interface CursorEstimate {
  usd: number;
  /** The UTC day only (the poller keeps UTC days), not the viewer's today: never shown as "today". */
  utcTodayUsd: number;
  tokens: number;
  rate: { name: string; usdPerMTok: number; asOf: string; source: string };
  basis: 'estimate';
}

const shortDayUtc = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fmtDay = (day: string) => shortDayUtc.format(new Date(`${day}T00:00:00Z`));

/**
 * "Dec 1–4": a window's two UTC day keys as dates. One day says it once
 * ("Dec 4"); across months both months are named ("Nov 27 – Dec 4"). Every
 * figure's dates are stated once at its surface, not per row.
 */
export function rangeWords(from: string, to: string): string {
  if (from === to) return fmtDay(from);
  const fromDay = fmtDay(from);
  const toDay = fmtDay(to);
  // Same month: the month is said once ("Dec 1–4"); the day keys' months agree by construction.
  const [fromMonth, fromDayNum] = fromDay.split(' ');
  const [toMonth, toDayNum] = toDay.split(' ');
  if (fromMonth !== undefined && fromMonth === toMonth) return `${fromMonth} ${fromDayNum}–${toDayNum}`;
  return `${fromDay} – ${toDay}`;
}

/**
 * A headline total: whole dollars ("$56", "$1.2k"), and cents below a dollar
 * ("$0.30", "<$0.01"), so a small positive month never reads as $0 beside a
 * today in cents.
 */
export function spendShort(v: number): string {
  return v > 0 && v < 1 ? moneyFine(v) : moneyShort(v);
}

/** "665k", "1.2M": a token count as a person reads it on a card. */
export function tokensWords(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return `${Math.round(n)}`;
}

/** A provider as people say it: "Claude", "Claude (cloud)", "Cursor". */
export function providerWords(provider: string): string {
  if (provider === 'claude-cloud') return 'Claude (cloud sessions)';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** A row of today's section: a provider, or one inference backend of it (`backend`), with its spend. */
export interface TodayProviderRow { provider: string; backend: string | null; todayUsd: number; monthUsd: number }

/**
 * Today's section's rows ("Claude · today $126"): each provider's spend today, cause-first (what drove today),
 * none at $0 today. Today's figures only: no row repeats the month (review on #2536). A provider whose spend today
 * ran on more than one inference backend is a row per backend ("Claude via Bedrock gateway", "Claude via
 * Fireworks", review on #2552), so the rows still add up to today; on one backend it stays one row.
 */
export function todayProviders(data: SpendSummaryData): TodayProviderRow[] {
  return data.byProvider.flatMap((p): TodayProviderRow[] => {
    if (!(p.todayUsd > 0)) return [];
    const ran = (p.byBackend ?? []).filter(b => b.todayUsd > 0);
    if (ran.length < 2) return [{ provider: p.provider, backend: null, todayUsd: p.todayUsd, monthUsd: p.monthUsd }];
    return ran.map(b => ({ provider: p.provider, backend: b.backend, todayUsd: b.todayUsd, monthUsd: b.monthUsd }));
  }).sort((a, b) => b.todayUsd - a.todayUsd || b.monthUsd - a.monthUsd);
}

const centsFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A figure in whole cents, on its own: under a cent is 0 (it reads "<$0.01"), else to the nearest cent. */
function ownCents(usd: number): number {
  return usd < 0.01 ? 0 : Math.round(usd * 100 + 1e-9);
}

/**
 * Today's section as shown: its total and each row's figure, always to the cent (12-07, followups.md #23).
 * Whole dollars would switch to cents only once a provider split by backend, so "$12" ($11.60) became "$11.70" when
 * $0.10 landed on a second backend and the figure read as falling.
 *
 * Each row and the total are rounded on their own, so a figure moves only with its own spend: apportioning cents
 * across rows (largest remainder) could take a cent from one provider when only another's spend rose (Devin on
 * #2582). Every figure only rises while spend does, and each says its own spend truly: a row from a cent up is
 * within half a cent of it, and a row under a cent says "<$0.01" (judged on the raw amount). So the rows as shown
 * can differ from the total by half a cent per row, more when several rows are under a cent (three of $0.009 read
 * "<$0.01" under $0.03, Bugbot on #2582), never by the dollars that whole-dollar rows did (Bugbot, Devin on #2552).
 * The total is the day's own spend, so sub-cent rows still count in it (Devin on #2582).
 */
export function todaySection(data: SpendSummaryData): { total: string; rows: Array<TodayProviderRow & { text: string }> } {
  const rows = todayProviders(data);
  const text = (c: number, usd: number) => (c === 0 && usd > 0 ? '<$0.01' : centsFormat.format(c / 100));
  const cents = rows.map(r => ownCents(r.todayUsd));
  const totalC = ownCents(data.today.usd);
  return { total: text(totalC, data.today.usd), rows: rows.map((r, i) => ({ ...r, text: text(cents[i], r.todayUsd) })) };
}

/** A today row's name: "Claude", or "Claude via Fireworks" for one backend of it (the breakdown's backend words). */
export function todayProviderWords(r: TodayProviderRow): string {
  return r.backend === null ? providerWords(r.provider) : `${providerWords(r.provider)} via ${backendWords(r.backend)}`;
}

/**
 * Each provider's usual inference backend in termag: Claude and Codex run on the Bedrock gateway, cloud sessions on
 * Anthropic, and a provider that is its own backend (Fireworks, Mistral) is its own. Any other pair is named.
 */
const USUAL_BACKEND: Record<string, string> = { claude: 'bedrock', codex: 'bedrock', 'claude-cloud': 'anthropic' };

/**
 * An unpriced model as people say it: "Fireworks Auto", "kimi-k4 (Fireworks)", else its provider. On a backend that
 * isn't the provider's usual one it says which, "Codex · gpt-6.2-sol on OpenAI", so the line explains why it has no
 * price yet (12-07, followups.md #26); a name that already says its backend ("(Fireworks)") isn't told twice.
 */
function unpricedName(m: UnpricedModel): string {
  // Auto is Fireworks' router: the scanner can file it under claude with backend fireworks (followups.md #6).
  if (m.model === 'auto' && (m.backend === 'fireworks' || m.provider === 'fireworks')) return 'Fireworks Auto';
  const name = m.model ? ledgerModelWords(m) : providerWords(m.provider);
  if (!m.backend || m.backend === m.provider || m.backend === (USUAL_BACKEND[m.provider] ?? m.provider)) return name;
  const on = backendWords(m.backend);
  return name.includes(on) ? name : `${name} on ${on}`;
}

/**
 * The one line the $0 providers fold into: "No price yet, $0: Fireworks Auto ·
 * 450k tokens", the biggest first (the route sorts by tokens), at most three
 * named. Null when every model had a price.
 */
export function unpricedWords(data: SpendSummaryData): string | null {
  if (data.coverage.unpricedTokens <= 0) return null;
  const names = [...new Set(data.coverage.unpriced.map(unpricedName))];
  const what = names.length === 0 ? 'some models' : names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  return `No price yet, $0: ${what} · ${tokensWords(data.coverage.unpricedTokens)} tokens`;
}

/**
 * The coverage note, what part of the number is an estimate or unattributed
 *: "$3 not yet tied to a project", and the estimate note when the
 * poller saw tokens the ledger has no dollars for. The scope ("termag only")
 * and the list-price caveat are stated once beside them, not per figure.
 */
export function coverageNotes(data: SpendSummaryData): string[] {
  const notes: string[] = [];
  if (data.coverage.unattributedUsd > 0) notes.push(`${moneyFine(data.coverage.unattributedUsd)} not yet tied to a project`);
  // With the Cursor estimate shown, its own line says what it is; the note only says it is not in the total.
  if (cursorEstimateWords(data)) notes.push('the Cursor estimate is not in the total');
  else if (data.coverage.estimatedTokens > 0) notes.push('estimates (terminal-only use) add tokens, no dollars');
  return notes;
}

/**
 * The Cursor estimate's own line, never a provider row and never added into
 * the termag total: "Cursor, estimate at Cursor's rates: ~$3 this month · 2M tokens at $1.25/M (Sep 2025 rate)".
 * The "~" and the label say it is no ledger figure; `title` names the rate it
 * used and its date. Null when the route sent none (flag off, or no Cursor
 * tokens seen).
 */
const monthYearUtc = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
/** "Sep 2025": the month a rate was published. */
function rateMonth(day: string): string {
  return monthYearUtc.format(new Date(`${day}T00:00:00Z`));
}

export function cursorEstimateWords(data: SpendSummaryData): { text: string; title: string } | null {
  const e = data.cursorEstimate;
  if (!e || e.tokens <= 0) return null;
  // Month only: the poller's days are UTC, so a "today" here would be another day than the card's Today (viewer's zone).
  return {
    // The rate and its date are in the text, not only the tooltip, so touch and keyboard readers see it is a past rate.
    text: `Cursor, estimate at Cursor's rates: ~${moneyFine(e.usd)} this month · ${tokensWords(e.tokens)} tokens at $${e.rate.usdPerMTok}/M (${rateMonth(e.rate.asOf)} rate)`,
    title: `Terminal Cursor tokens guessed from its context meter, priced at ${e.rate.name} ($${e.rate.usdPerMTok}/M tokens, Cursor's rate as of ${e.rate.asOf}). Not measured, and not in the termag total.`,
  };
}
