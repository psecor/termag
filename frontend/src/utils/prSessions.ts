// ⌘K's "the session behind a PR": a
// query that names one pull request (its GitHub URL, `#123`, `name#123` or
// `owner/name#123`) also finds the sessions termag linked to that PR, first
// among the Sessions. The links are the ones GET /api/prs already sends, the
// user's own, to their live sessions (backend services/workstreamPrs.ts): each
// lane row's `workstream` and `linkedBy`, and `earlier`, the stored links whose
// PR no lane lists any more. Nothing new is stored or read. Pure, for the tests.
import type { InboxRow } from '../mobile/inbox';
import type { PrPipelineResponse, PrWorkstreamLink } from '../services/api';
import { lanesOf } from './prPipeline';

/** The one PR a query names: `repo` is `owner/name`, a bare `name`, or null for any repository. */
export interface PrRef { repo: string | null; number: number }

/** How a session is linked to a PR: `checkout` is its checkout on the PR's branch now, the rest are stored. */
export type PrLinkHow = 'created' | 'checkout' | 'branch' | 'manual' | 'unknown';

export interface PrSessionLink {
  /** `owner/name`, as the pipeline gives it. */
  repo: string;
  number: number;
  /** The PR's title, while a lane lists it. */
  title: string | null;
  workstream: PrWorkstreamLink;
  how: PrLinkHow;
  /** When the link was stored, for an earlier PR. */
  at: string | null;
}

const URL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,9})(?:[/?#]\S*)?$/i;
const REF_RE = /^(?:([\w.-]+)\/)?([\w.-]+)?#(\d{1,9})$/;

/**
 * The PR a query names, when the whole query is one: a pasted pull-request URL
 * (a tab's /files, /commits or #discussion part included), `#123`, `name#123`
 * or `owner/name#123`. Anything else, words or a bare number, is null: it is a
 * text search, as before.
 */
export function parsePrQuery(query: string): PrRef | null {
  const q = query.trim();
  const url = URL_RE.exec(q);
  if (url) return { repo: `${url[1]}/${url[2]}`, number: Number(url[3]) };
  const ref = REF_RE.exec(q);
  if (!ref) return null;
  const [, owner, name, n] = ref;
  // `owner/#12` names no repository: not a reference.
  if (owner && !name) return null;
  return { repo: owner ? `${owner}/${name}` : name ?? null, number: Number(n) };
}

/** Whether `repo` (`owner/name`) is the one `ref` names: its full name with an owner, else its name. Case-insensitive, as GitHub is. */
export function repoMatches(ref: PrRef, repo: string): boolean {
  if (!ref.repo) return true;
  const want = ref.repo.toLowerCase();
  const full = repo.toLowerCase();
  return want.includes('/') ? full === want : full.split('/')[1] === want;
}

/** Opened first: the session someone returns to is the one that opened the PR. */
const HOW_ORDER: readonly PrLinkHow[] = ['created', 'checkout', 'branch', 'manual', 'unknown'];

/**
 * The sessions linked to the PR `ref` names, from every lane and the earlier
 * links. One link per PR is stored, so the same number in two repositories
 * gives two links, and `owner/name#N` or the URL keeps only its own. Ordered
 * by how they are linked (opened first), then repository and number.
 */
export function prSessionLinks(res: PrPipelineResponse | null | undefined, ref: PrRef | null): PrSessionLink[] {
  if (!ref || !res || !res.connected) return [];
  const out = new Map<string, PrSessionLink>();
  const add = (l: PrSessionLink) => {
    const key = `${l.repo.toLowerCase()}#${l.number}|${l.workstream.projectId}|${l.workstream.workstream}`;
    if (!out.has(key)) out.set(key, l);
  };
  for (const lane of lanesOf(res)) for (const r of lane.rows) {
    if (r.kind !== 'pr' || !r.repo || r.number !== ref.number || !r.workstream || !repoMatches(ref, r.repo)) continue;
    add({ repo: r.repo, number: r.number, title: r.title || null, workstream: r.workstream, how: r.linkedBy ?? 'unknown', at: null });
  }
  for (const e of res.earlier ?? []) {
    if (e.number !== ref.number || !repoMatches(ref, e.repo)) continue;
    add({ repo: e.repo, number: e.number, title: null, workstream: e.workstream, how: e.source ?? 'unknown', at: e.at });
  }
  return [...out.values()].sort((a, b) => HOW_ORDER.indexOf(a.how) - HOW_ORDER.indexOf(b.how) || a.repo.localeCompare(b.repo));
}

const HOW_WORD: Record<PrLinkHow, string> = {
  created: 'Opened',
  checkout: 'On the branch of',
  branch: 'Was on the branch of',
  manual: 'Linked to',
  unknown: 'Linked to',
};

/** What a session's result says of its link: how, the PR by its full name, and its title while a lane lists it. */
export function prLinkNote(l: PrSessionLink): string {
  return [`${HOW_WORD[l.how]} ${l.repo}#${l.number}`, l.title].filter(Boolean).join(' · ');
}

/**
 * The session rows behind `links`, in their order, each with what to say of
 * its link. Only sessions the list has: what the sidebar would not show (an
 * archived one, another person's) is not found here either.
 */
export function prSessionRows(rows: readonly InboxRow[], links: readonly PrSessionLink[]): { row: InboxRow; note: string }[] {
  const byKey = new Map(rows.map(r => [`${r.projectId}|${r.workstream || 'main'}`, r]));
  const out = new Map<string, { row: InboxRow; note: string }>();
  for (const l of links) {
    const row = byKey.get(`${l.workstream.projectId}|${l.workstream.workstream || 'main'}`);
    if (!row) continue;
    const had = out.get(row.key);
    out.set(row.key, had ? { row, note: `${had.note}; ${prLinkNote(l)}` } : { row, note: prLinkNote(l) });
  }
  return [...out.values()];
}
