/**
 * `decisions/<owner>/<repo>/pr-<n>.md`: the one shape routes/decisions.ts reads and writes (its
 * pathOf), so a scan for "some decisions file" does not treat an ordinary upload under decisions/
 * as one an ask's publish would read.
 */
export const DECISIONS_PR_PATH = /^decisions\/[^/]+\/[^/]+\/pr-[1-9][0-9]*\.md$/;

/** The path for a repository (`<owner>/<repo>`, lowercased by the caller) and PR number. */
export function decisionsPathOf(repo: string, number: number): string { return `decisions/${repo}/pr-${number}.md`; }

/**
 * The note a server-side rewrite records (routes/decisions.ts writeDecisionFile): a verdict, or the
 * thread-link rewrite it may trigger. It keeps the file's prose and changes only fields, so it never
 * counts as authorship of that prose (askService decisionsFileForeign), and the upload route refuses a
 * client note that starts with it.
 */
export const VERDICT_NOTE_PREFIX = 'termag verdict: ';
