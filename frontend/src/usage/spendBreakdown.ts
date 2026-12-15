// Settings › Usage's breakdown card (Frontend; T10): the person's own spend from the
// ledger, GET /api/usage/spend/breakdown (backend/src/services/usageSpendBreakdown.ts), by model, by backend, and by
// project → workstream → asks, per UTC day. Pure helpers for UsageBreakdownCard; the types mirror the route's.
import { askLinks, nestInOrder, type TreeRow } from '../chat/agentTree';
import { dayWords } from './pace';
import type { UsagePace } from './pace';
import { modelWords } from './termag';

export interface SpendCell { usd: number; unpricedTokens: number }
/** `alt`, with `?compare=1`: the figure on each of the breakdown's `compare` models, by model id. */
export interface SpendSeries extends SpendCell { days: Record<string, SpendCell>; alt?: Record<string, number> }
/** A model the person's picker offers, that a breakdown read with `?compare=1` prices every figure on. */
export interface CompareTarget { model: string; label: string; backend: string | null }
export interface ModelSpend extends SpendSeries { provider: string; model: string; backend: string }
export interface BackendSpend extends SpendSeries { backend: string }
export interface AskSpend extends SpendSeries {
  threadId: string;
  projectId: string;
  workstream: string;
  title: string | null;
  parent: { projectId: string; workstream: string };
}
export interface WorkstreamSpend extends SpendSeries { workstream: string; asks: AskSpend[] }
export interface ProjectSpend extends SpendSeries { projectId: string; name: string; color: string | null; kind: string; workstreams: WorkstreamSpend[] }

export type BreakdownBy = 'model' | 'backend' | 'project';
interface BreakdownBase<B extends BreakdownBy, R> {
  by: B;
  from: string;
  to: string;
  total: SpendSeries;
  rows: R[];
  unattributed: SpendSeries | null;
  estimatedTokens: number;
  /** With `?compare=1`: the models each node's `alt` prices on, in the picker's order. */
  compare?: CompareTarget[];
}
export type ModelBreakdown = BreakdownBase<'model', ModelSpend>;
export type BackendBreakdown = BreakdownBase<'backend', BackendSpend>;
export type ProjectBreakdown = BreakdownBase<'project', ProjectSpend>;

/** The card's two windows: the UTC month to date (the route's default, the headline's month) or the last 30 UTC days. */
export type SpendWindow = 'month' | '30';

/**
 * Whether the card goes first on the page, above the seat and provider sections (PRD, "Settings › Usage, for a
 * gateway user"): for anyone without a readable seat to pace, and when the pace route didn't answer. A seat user
 * keeps the seat hero first and finds the card under the person's cards.
 */
export function breakdownFirst(u: UsagePace | null): boolean {
  return !(u && u.seat && u.pace);
}

/** "Dec 1 – Dec 4", or "Dec 4" for one day: a window's UTC days, as every figure in the card names them. */
export function windowWords(from: string, to: string): string {
  return from === to ? dayWords(from) : `${dayWords(from)} – ${dayWords(to)}`;
}

/** "1.2M tokens": a token count as people read it. */
export function tokenWords(n: number): string {
  const v = n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`;
  return `${v.replace(/\.0(?=[BMk])/, '')} ${n === 1 ? 'token' : 'tokens'}`;
}

const PROVIDERS: Record<string, string> = { claude: 'Claude', codex: 'Codex', fireworks: 'Fireworks', pi: 'pi', mistral: 'Mistral', cursor: 'Cursor', devin: 'Devin' };
const BACKENDS: Record<string, string> = { anthropic: 'Anthropic', bedrock: 'Bedrock gateway', fireworks: 'Fireworks', openai: 'OpenAI', vercel: 'Vercel AI Gateway', selfhost: 'Self-hosted', mistral: 'Mistral' };

export function providerWords(provider: string): string {
  return PROVIDERS[provider] ?? (provider || 'Unknown');
}
export function backendWords(backend: string): string {
  return BACKENDS[backend] ?? (backend || 'Unknown backend');
}

/** A ledger model as people say it: "Opus 5.5", "glm-5p3 (Fireworks)", "Codex · gpt-6.2-sol". */
export function ledgerModelWords(r: Pick<ModelSpend, 'provider' | 'model'>): string {
  if (!r.model) return `${providerWords(r.provider)}, model unknown`;
  if (r.provider === 'codex') return `Codex · ${r.model.replace(/^us\.openai\./, '')}`;
  const words = modelWords(r.model);
  return r.provider === 'fireworks' && !words.endsWith('(Fireworks)') ? `${words} (Fireworks)` : words;
}

/**
 * Rows split into the priced ones and one folded line for everything at $0 (PRD: "providers at $0 are folded into
 * one line, not a row each"): an unpriced model (Fireworks Auto, one with no catalog price) is named there with its
 * tokens, never priced at a guessed rate.
 */
export function foldUnpriced<T extends SpendSeries>(rows: readonly T[]): { priced: T[]; unpriced: T[]; unpricedTokens: number } {
  const priced: T[] = [];
  const unpriced: T[] = [];
  for (const r of rows) (r.usd > 0 ? priced : unpriced).push(r);
  return { priced, unpriced, unpricedTokens: unpriced.reduce((s, r) => s + r.unpricedTokens, 0) };
}

/** Every UTC day from `from` to `to`, inclusive, with its spend (0 for a day with none), for the day chart. */
export function dailySeries(s: SpendSeries, from: string, to: string): Array<{ day: string } & SpendCell> {
  const out: Array<{ day: string } & SpendCell> = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end && out.length < 400; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ day, ...(s.days[day] ?? { usd: 0, unpricedTokens: 0 }) });
  }
  return out;
}

/** A chat in the costliest list: a workstream with its project, its asks' spend counted in it (as the route does). */
export interface CostlyChat {
  projectId: string;
  project: string;
  workstream: string;
  usd: number;
  /** The chat's figure (its asks in it) on each compare model, when the breakdown was read with `?compare=1`. */
  alt?: Record<string, number>;
  asksUsd: number;
  asks: number;
}

/** The `n` costliest chats across every project, asks folded under the chat that sent them; none at $0. */
export function costliestChats(projects: readonly ProjectSpend[], n = 5): CostlyChat[] {
  return projects
    .flatMap(p => p.workstreams.map(w => ({
      projectId: p.projectId, project: p.name, workstream: w.workstream, usd: w.usd, alt: w.alt,
      asksUsd: w.asks.reduce((s, a) => s + a.usd, 0), asks: w.asks.length,
    })))
    .filter(c => c.usd > 0)
    .sort((a, b) => b.usd - a.usd || a.project.localeCompare(b.project) || a.workstream.localeCompare(b.workstream))
    .slice(0, n);
}

/** What a chat is called: "main" is the project's own chat. */
export function chatWords(c: { project: string; workstream: string }): string {
  return c.workstream === 'main' ? c.project : `${c.project} · ${c.workstream}`;
}

/** What an ask is called: its thread's title, else "An ask". */
export function askWords(a: Pick<AskSpend, 'title'>): string {
  return a.title?.trim() || 'An ask';
}

const askKey = (projectId: string, workstream: string) => `${projectId}|${workstream}`;

/**
 * A chat's asks as a tree: each one under the ask that sent it when that ask is in the list too (an ask sent from an
 * ask), the rest at the top, in the route's order (costliest first). The route already counts every one of them in
 * the chat's figure, and each ask's figure is its own.
 */
export function askTree(asks: readonly AskSpend[]): Array<TreeRow<AskSpend>> {
  return nestInOrder(asks, a => askKey(a.projectId, a.workstream), askLinks(asks.map(a => ({ projectId: a.projectId, workstream: a.workstream, askParent: a.parent }))));
}

/** Below this many priced dollars in the window the share says too little to nudge anyone. */
export const FIREWORKS_NUDGE_MIN_USD = 1;

/**
 * The Bedrock gateway's share of the person's priced spend in a by=backend breakdown, or null under
 * FIREWORKS_NUDGE_MIN_USD priced (a few cents say nothing). Dollars, not tokens: the Fireworks nudge is about dollar
 * cost, and tokens with no price yet aren't in any total.
 */
export function bedrockShare(b: Pick<BackendBreakdown, 'rows'>): number | null {
  const usd = (rows: BackendSpend[]) => rows.reduce((s, r) => s + Math.max(0, r.usd), 0);
  const priced = usd(b.rows);
  return priced < FIREWORKS_NUDGE_MIN_USD ? null : usd(b.rows.filter(r => r.backend === 'bedrock')) / priced;
}

/** Whether most of that priced spend ran on the Bedrock gateway: the Fireworks nudge at the top of Settings › Usage. */
export function bedrockMajority(b: Pick<BackendBreakdown, 'rows'>): boolean {
  const share = bedrockShare(b);
  return share !== null && share > 0.5;
}

/**
 * The inline suggestions on the breakdown card: at most one short line per part, and only where the figure points
 * to a change the person can make. None below SUGGEST_MIN_USD priced in the window (a few dollars say too little), and
 * none about Fireworks: the Fireworks nudge at the top of the page says that once (FireworksNudge.tsx).
 */
export interface SpendSuggestion { text: string; link?: { href: string; label: string } }

/** Priced dollars in the window below which no part suggests anything. */
export const SUGGEST_MIN_USD = 5;
/** The share one Opus model must hold before "By model" suggests a Sonnet model. */
export const SUGGEST_MODEL_SHARE = 0.5;
/** The share one conversation must hold before "Costliest conversations" suggests starting fresh. */
export const SUGGEST_CHAT_SHARE = 0.3;
/** The share not tied to a project before "By project" points at Settings › Projects. */
export const SUGGEST_UNATTRIBUTED_SHARE = 0.2;

const sharePct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * By model: one Opus model carrying most of the spend → a Sonnet model, which costs less per token, for routine turns.
 * A model is summed across the backends it ran on (Opus 5.5 on Bedrock and on Anthropic is one model), by the name
 * people see, so a Bedrock-profile id and the bare id count together. Cloud sessions are in the total only (below).
 * Read with `?compare=1`, it quotes the person's own figure instead: what that model's tokens would have cost on the
 * first Claude model in their picker that saves at least SUGGEST_SAVED_MIN_USD. Never a
 * Fireworks one: the Fireworks nudge says that once.
 */
export function modelSuggestion(b: Pick<ModelBreakdown, 'rows' | 'total' | 'compare'>): SpendSuggestion | null {
  if (b.total.usd < SUGGEST_MIN_USD) return null;
  type Model = { name: string; opus: boolean; usd: number; rows: ModelSpend[] };
  const byModel = new Map<string, Model>();
  for (const r of b.rows) {
    // Not cloud sessions (claude-cloud): a run's model is the label of its most frequent response (the cloud usage
    // hook), not a measure of what each model cost, so its dollars stay in the total but are credited to no model.
    // That can only understate a share: a suggestion missed, never one made on dollars Opus may not have spent.
    if (r.provider !== 'claude') continue;
    const name = ledgerModelWords(r);
    const m = byModel.get(name) ?? { name, opus: /opus/i.test(r.model), usd: 0, rows: [] };
    m.usd += r.usd;
    m.rows.push(r);
    byModel.set(name, m);
  }
  const top = [...byModel.values()].reduce<Model | null>((m, r) => (r.usd > (m?.usd ?? 0) ? r : m), null);
  if (!top || !top.opus) return null;
  const share = top.usd / b.total.usd;
  if (share < SUGGEST_MODEL_SHARE) return null;
  const lead = `${top.name} is ${sharePct(share)} of this.`;
  for (const t of b.compare ?? []) {
    if (t.backend === 'fireworks') continue;
    const saved = top.rows.reduce((s, r) => s + Math.max(0, r.usd - (r.alt?.[t.model] ?? r.usd)), 0);
    if (saved >= SUGGEST_SAVED_MIN_USD) {
      return { text: `${lead} On ${t.label} the same tokens would have cost about ${moneyRound(saved)} less, an estimate. For routine turns, pick it in the chat's model picker.` };
    }
  }
  return { text: `${lead} For routine turns, pick a Sonnet model in the chat's model picker: it costs less per token.` };
}

/** Dollars a compare figure must save before a suggestion quotes it: under a dollar says nothing. */
export const SUGGEST_SAVED_MIN_USD = 1;

/** "$202": an estimated figure as the suggestions say it, in whole dollars, with cents only under $10. */
export function moneyRound(v: number): string {
  return v < 10 ? `$${v.toFixed(2)}` : `$${Math.round(v).toLocaleString('en-US')}`;
}

/** Costliest conversations: one chat carrying a large share → a long chat sends its whole history every turn. */
export function chatSuggestion(b: Pick<ProjectBreakdown, 'rows' | 'total'>): SpendSuggestion | null {
  if (b.total.usd < SUGGEST_MIN_USD) return null;
  const [top] = costliestChats(b.rows, 1);
  if (!top) return null;
  const share = top.usd / b.total.usd;
  if (share < SUGGEST_CHAT_SHARE) return null;
  return { text: `${chatWords(top)} is ${sharePct(share)} of this. A long chat sends its whole history with every turn: start a new chat when the task changes.` };
}

/**
 * By project: a large share not tied to a project → Settings › Projects. Cloud sessions never have a project
 * (tech spec, "Cloud sessions"), so their dollars (`cloudUsd`, the by-model rows of provider claude-cloud) are taken
 * out first: nothing in Projects would change them. `projectsHref` is Settings › Projects' URL as the page links it
 * (keeping Lab's ?from=labs, sections.ts sectionHref), or null when the person has no Projects section: the
 * suggestion then stands without a link to a section that wouldn't open.
 */
export function projectSuggestion(b: Pick<ProjectBreakdown, 'unattributed' | 'total'>, cloudUsd: number, projectsHref: string | null): SpendSuggestion | null {
  if (b.total.usd < SUGGEST_MIN_USD || !b.unattributed) return null;
  const share = Math.max(0, b.unattributed.usd - cloudUsd) / b.total.usd;
  if (share < SUGGEST_UNATTRIBUTED_SHARE) return null;
  return {
    text: `${sharePct(share)} isn't tied to a project: sessions run outside a project's folder. Start that work from a project, or add its repository as one.`,
    ...(projectsHref ? { link: { href: projectsHref, label: 'Projects' } } : {}),
  };
}

/** The dollars of cloud sessions in a by=model breakdown: never tied to a project. */
export function cloudUsd(b: Pick<ModelBreakdown, 'rows'>): number {
  return b.rows.filter(r => r.provider === 'claude-cloud').reduce((s, r) => s + r.usd, 0);
}

/** A figure on one compare model, and what it saves against the person's own: `saving` is a share, 0.33 for −33%. */
export interface AltFigure extends CompareTarget { usd: number; saved: number; saving: number }

/**
 * A node's figures on the compare models that cost less than it did, in the picker's order: the headline's chips.
 * One that saves under a cent isn't a saving (the route rounds to cents), and a node at $0 has none.
 */
export function savingFigures(s: Pick<SpendSeries, 'usd' | 'alt'>, targets: readonly CompareTarget[] | undefined): AltFigure[] {
  if (!targets || !s.alt || s.usd <= 0) return [];
  const out: AltFigure[] = [];
  for (const t of targets) {
    const usd = s.alt[t.model];
    if (usd === undefined || usd >= s.usd - 0.005) continue;
    out.push({ ...t, usd, saved: s.usd - usd, saving: (s.usd - usd) / s.usd });
  }
  return out;
}

/**
 * The model By model and Costliest conversations compare with: the person's pick while it's one of the headline's
 * figures, else the first Claude model that saves (a step down from Opus is the likeliest switch), else the first
 * that saves, else none.
 */
export function compareChoice(figures: readonly AltFigure[], picked: string | null): AltFigure | null {
  return figures.find(f => f.model === picked) ?? figures.find(f => f.backend !== 'fireworks') ?? figures[0] ?? null;
}

/**
 * A row's figure on the compare model, for By model's column: "~$377.94", "same" when the row is that model already,
 * "kept" when it already costs no more (rows already cheaper keep their own price), or null with no figure.
 */
export function altCell(r: Pick<ModelSpend, 'provider' | 'model' | 'usd' | 'alt'>, t: CompareTarget, money: (v: number) => string): string | null {
  const usd = r.alt?.[t.model];
  // Codex rows aren't repriced (the route keeps their own price), so nothing was compared: no "kept" (Bugbot, #2671).
  if (usd === undefined || r.usd <= 0 || r.provider === 'codex') return null;
  if (usd < r.usd - 0.005) return `~${money(usd)}`;
  return r.model === t.model || ledgerModelWords(r) === modelWords(t.model) ? 'same' : 'kept';
}

/**
 * The Fireworks nudge's own figure: what the Bedrock gateway's tokens would have cost on the first Fireworks model in
 * the person's picker that saves at least SUGGEST_SAVED_MIN_USD (their Fireworks default first), from a by=backend
 * breakdown read with `?compare=1`. Null with none: the nudge then quotes no figure.
 */
export function fireworksFigure(b: Pick<BackendBreakdown, 'rows' | 'compare'>): { label: string; usd: number; own: number } | null {
  const bedrock = b.rows.find(r => r.backend === 'bedrock');
  if (!bedrock) return null;
  const fig = savingFigures(bedrock, b.compare?.filter(t => t.backend === 'fireworks')).find(f => f.saved >= SUGGEST_SAVED_MIN_USD);
  return fig ? { label: fig.label, usd: fig.usd, own: bedrock.usd } : null;
}
