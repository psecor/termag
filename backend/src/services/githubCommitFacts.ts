/**
 * The release lookups' GitHub answers, kept across restarts
 * (`github_commit_facts`): whether one commit contains another
 * (prPipelineGithub.ts commitContains), and the full SHA of a short one
 * (resolveCommit). Both are about immutable commits, so a fact never goes
 * stale. Without them a deploy, which starts a new process, made each heavy
 * user's first PR load after it ask GitHub again, up to thousands of calls.
 *
 * Rows are kept for FACT_TTL_DAYS. That is past the merged window
 * (MERGED_WINDOW_DAYS) and the deployed versions anyone still runs, so a pruned
 * fact is one nobody asks about any more, and asking again costs one call.
 */
export const FACT_TTL_DAYS = 45;

export interface CommitFact {
  /** `contains:<repo>:<running>...<commit>` or `resolve:<repo>:<short>`. */
  key: string;
  /** `1` or `0` for contains, the full SHA for resolve. */
  value: string;
}

export interface CommitFactStore {
  /** Every fact newer than `since`. */
  load(since: Date): Promise<CommitFact[]>;
  /** Adds facts; one that is already there is left as is. */
  save(facts: CommitFact[]): Promise<void>;
  /** Removes facts older than `before`. */
  prune(before: Date): Promise<void>;
}

/** A store in memory, for tests and scripts: it survives a cache reset as the table survives a restart. */
export function memoryCommitFacts(): CommitFactStore & { rows: Map<string, { value: string; createdAt: Date }> } {
  const rows = new Map<string, { value: string; createdAt: Date }>();
  return {
    rows,
    load: async since => [...rows].filter(([, r]) => r.createdAt >= since).map(([key, r]) => ({ key, value: r.value })),
    save: async facts => { for (const f of facts) if (!rows.has(f.key)) rows.set(f.key, { value: f.value, createdAt: new Date() }); },
    prune: async before => { for (const [k, r] of rows) if (r.createdAt < before) rows.delete(k); },
  };
}
