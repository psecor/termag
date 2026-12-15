// The run ledger's blame candidates (`blame`): the lines a merged fix PR deletes or
// changes, which R-SZZ blames at the fix's parent back to the squash commits that last wrote them. A candidate only:
// line blame overstates real fixes several times over, and misses fixes that only add code. Pure.

/** Files whose lines say nothing about who caused a bug: lockfiles, snapshots, changelogs, shared doc lists, termag's flag registries (every flag PR appends to them). */
export const BOILERPLATE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock|CHANGELOG(\.md)?|AGENTS\.md|production-flags\.json)$|\.snap$|^docs\/|^(backend|frontend)\/src\/flags\.ts$/;
/** Files blamed per fix, at most: one GraphQL query each fix. */
export const BLAME_FILES = 10;

/** The old file's lines a unified-diff patch deletes or changes, as [first, last] ranges. Pure additions have none. */
export function deletedRanges(patch: string | null | undefined): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let old = 0;
  for (const line of String(patch ?? '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) { old = Number(hunk[1]); continue; }
    if (!old) continue;
    if (line.startsWith('-')) {
      const last = out[out.length - 1];
      if (last && last[1] === old - 1) last[1] = old; else out.push([old, old]);
      old++;
    } else if (line.startsWith(' ')) old++;
    // '+' lines and "\ No newline at end of file" don't move the old side.
  }
  return out;
}

export interface FixFile { path: string; ranges: Array<[number, number]> }

/** A fix commit's files worth blaming: changed or removed, not boilerplate, with lines it deletes; renamed ones by their old path. */
export function blameTargets(files: Array<{ filename: string; status: string; patch?: string | null; previous_filename?: string | null }>): FixFile[] {
  return files
    .filter(f => f.status === 'modified' || f.status === 'removed' || f.status === 'renamed' || f.status === 'changed')
    .map(f => ({ path: f.previous_filename || f.filename, ranges: deletedRanges(f.patch) }))
    .filter(f => f.ranges.length > 0 && !BOILERPLATE.test(f.path))
    .slice(0, BLAME_FILES);
}

export interface BlameRange { startingLine: number; endingLine: number; commit: { oid: string } }

/** The commits that last wrote any of the ranges, by GitHub's blame of each file. */
export function blamedCommits(targets: FixFile[], blame: Map<string, BlameRange[]>): string[] {
  const out = new Set<string>();
  for (const t of targets) {
    for (const b of blame.get(t.path) ?? []) {
      if (t.ranges.some(([a, z]) => a <= b.endingLine && z >= b.startingLine)) out.add(b.commit.oid.toLowerCase());
    }
  }
  return [...out];
}
