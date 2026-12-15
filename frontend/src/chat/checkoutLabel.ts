// The branch line of a session (the sidebar's card, the context card's Where, the header's chip): its
// checkout as the chat's last turn end found it (Workstream.checkout, backend services/chatGitState.ts),
// else the branch the session was created on (Workstream.branch, which is never updated).
//
// A detached HEAD on a commit of the default branch reads `main @ c55c59f`, any other `detached @ 1a2b3c4`.
// A multi-repo project's line is one label: its repositories' when they are all the same, else the first
// repository's and "+N" for how many other labels there are (option A). Its tip names each
// repository with its branch and commit.
import type { Workstream, WorkstreamCheckout } from '../types';

const SHORT = 7;
const short = (sha: string) => sha.slice(0, SHORT);

/** One repository's checkout as the line says it; null when it has neither a branch nor a commit. */
export function checkoutText(c: WorkstreamCheckout): string | null {
  if (c.branch) return c.branch;
  if (!c.head) return null;
  return onDefault(c) ? `${c.base} @ ${short(c.head)}` : `detached @ ${short(c.head)}`;
}

/** On the default branch: checked out, or a detached HEAD that is one of its commits. */
function onDefault(c: WorkstreamCheckout): boolean {
  if (!c.base) return false;
  return c.branch ? c.branch === c.base : c.head !== null && c.aheadOfBase === 0;
}

/** One repository in the tip: its name, then its branch or detached HEAD, with the commit. */
function tipLine(c: WorkstreamCheckout): string {
  const sha = c.head ? ` (${short(c.head)})` : '';
  const where = c.branch ? `${c.branch}${sha}` : onDefault(c) ? `detached at origin/${c.base}${sha}` : `detached${sha}`;
  return c.repo ? `${c.repo}: ${where}` : where;
}

export interface CheckoutLine {
  /** The label, in mono; null for no session or nothing known. */
  text: string | null;
  /** How many other labels the project's other repositories have ("+N", in the UI font); 0 for none. */
  more: number;
  /** Each repository's branch and commit, a line each; null in a single-repository project. */
  tip: string | null;
  /** Every repository is on its default branch (the header keeps quiet then); false when unknown. */
  allDefault: boolean;
}

export function checkoutLine(ws: Pick<Workstream, 'branch' | 'checkout'> | null | undefined): CheckoutLine {
  if (!ws) return { text: null, more: 0, tip: null, allDefault: false };
  const known = (ws.checkout ?? []).filter(c => checkoutText(c) !== null);
  if (known.length === 0) return { text: ws.branch || null, more: 0, tip: null, allDefault: false };
  const labels = known.map(c => checkoutText(c)!);
  const distinct = new Set(labels).size;
  const multi = known.some(c => c.repo !== null);
  return {
    text: labels[0],
    more: distinct - 1,
    tip: multi ? known.map(tipLine).join('\n') : null,
    allDefault: known.every(onDefault),
  };
}

/** The line as one string ("feat-x +1"), for a place that takes text alone. */
export function checkoutLabel(ws: Pick<Workstream, 'branch' | 'checkout'> | null | undefined): string | null {
  const line = checkoutLine(ws);
  return line.text && line.more > 0 ? `${line.text} +${line.more}` : line.text;
}
