/**
 * A box whose disk is full, said to its owner with the commands that unstick
 * it.
 *
 * A box running an agent from on or after the disk-full fixes (2026-11-20)
 * mostly gets itself out: its disk grow runs growpart's temp dir on a tmpfs
 * and retries after the disk-cache trim (agent/disk-grow.js), and its
 * termag-box-update trims before it pulls (`low_disk_first`). An older box
 * can do neither, and no agent RPC it has frees space (the outdated-box
 * matrix): at 100% its update fails the fetch
 * (`pull=fetch-failed`) and its grow fails growpart's mkdir, every retry the
 * same. Its owner has to free a little space by hand first. The orchestrator
 * knows enough to say so: the agent's host sample (`Instance.diskUsedPct`,
 * agent/host-sample.js, every five minutes since 2026-10-09), the update's
 * report (`lastUpdateOutcome`/`lastUpdateDetail`, boxUpdateReport.ts) and the
 * running agent's commit date (`agentCommitAt` in its hello).
 *
 * Pure, so it is tested without Prisma.
 */
import { BOX_DISK_LIMITS } from './boxDiskSize';

/** At or above this, `df` under the home leaves too little for a git fetch or growpart's mkdir. */
export const DISK_FULL_PCT = 98;

/**
 * The commit date of the last agent-side disk-full fix on main (e8f32ad6,
 * #2175, `low_disk_first` in termag-box-update; c2ab524f, #2173, the
 * disk-grow tmpfs and retry, landed half an hour before it). main is linear
 * (squash merges), so an agent whose checkout commit is at least this old
 * has both. A date, not an ancestry check: the orchestrator has no copy of
 * the box's history.
 */
export const LOW_DISK_FIXES_AT = Date.parse('2026-11-20T20:51:32Z');

/** The journal vacuum frees a few hundred MB on most boxes, and needs no free space itself. */
export const FREE_SPACE_COMMAND = 'sudo journalctl --vacuum-size=100M';
/** The Bazel disk cache is the biggest thing a box image brings; Bazel refills what it needs. */
export const FREE_MORE_COMMAND = 'rm -rf ~/.cache/bazel-disk';

/**
 * Whether the box's running agent has the disk-full fixes: true, false, or
 * null when it didn't say when its commit was made (an agent before
 * 2026-10-10, or one outside a git checkout), which reads as not.
 */
export function agentSelfHeals(agentCommitAt: Date | null | undefined): boolean | null {
  if (!agentCommitAt) return null;
  return agentCommitAt.getTime() >= LOW_DISK_FIXES_AT;
}

export interface DiskFullInput {
  name: string;
  /**
   * The box's kind and EC2 id: only an EC2 box termag runs has a volume termag can grow (boxDisk.ts
   * growRefusal) or an update it can ask for. Absent reads as one (the update path asks only those).
   */
  kind?: string | null;
  ec2InstanceId?: string | null;
  diskUsedPct?: number | null;
  /** The box's volume size, for the same-size grow that finishes a file system step. */
  diskGiB?: number | null;
  lastUpdateOutcome?: string | null;
  lastUpdateDetail?: string | null;
  /** From the connected agent's hello; null or absent when it isn't connected or didn't say. */
  agentCommitAt?: Date | null;
  /** boxDisk.ts diskGrowState: an `unfinished` grow got the volume to its size but not the file system. */
  diskGrow?: { state: 'running' | 'unfinished'; toGb: number; error: string | null } | null;
}

export interface DiskFullHint {
  /** The home's df use, as the agent last sampled it. */
  usedPct: number | null;
  /** Its last update failed at the fetch, which a full disk causes. */
  updateFailed: boolean;
  /** A grow got the volume larger but not the file system. */
  growUnfinished: boolean;
  /** Whether the running agent has the disk-full fixes; null when unknown. */
  selfHeals: boolean | null;
  /** One line for a list. */
  summary: string;
  /** The commands, in order, each with where it runs. */
  steps: string[];
}

/** The last update failed at its fetch (`pull=fetch-failed`), which is what a 100% full checkout does. */
export function updateFailedAtFetch(outcome: string | null | undefined, detail: string | null | undefined): boolean {
  return outcome === 'failed' && /(^|\s)pull=fetch-failed(\s|$)/.test(detail ?? '');
}

/**
 * The hint for a box, or null when its disk isn't full. A failed fetch or an
 * unfinished grow alone is no hint (a network failure, a grow cut off by a
 * restart): the disk reading has to say full too.
 */
export function diskFullHint(b: DiskFullInput): DiskFullHint | null {
  const usedPct = typeof b.diskUsedPct === 'number' ? b.diskUsedPct : null;
  if (usedPct === null || usedPct < DISK_FULL_PCT) return null;
  const updateFailed = updateFailedAtFetch(b.lastUpdateOutcome, b.lastUpdateDetail);
  const growUnfinished = b.diskGrow?.state === 'unfinished';
  const selfHeals = agentSelfHeals(b.agentCommitAt);
  const unfinishedAtGb = growUnfinished ? b.diskGrow!.toGb : null;
  const room = growRoom(b, unfinishedAtGb);
  return {
    usedPct, updateFailed, growUnfinished, selfHeals,
    summary: summaryLine(b.name, usedPct, selfHeals, growUnfinished, room),
    steps: diskFullSteps(b.name, b.diskGiB ?? null, selfHeals, unfinishedAtGb, room),
  };
}

/**
 * Whether `termag box resize` can help: `grow` when it can, `capped` for an EC2 box already at the
 * largest disk an owner may ask for (and no unfinished grow, which the same size finishes), and
 * `unmanaged` for a host termag doesn't run (no volume to grow, no update to ask for).
 */
export type GrowRoom = 'grow' | 'capped' | 'unmanaged';
function growRoom(b: DiskFullInput, unfinishedAtGb: number | null): GrowRoom {
  if ((b.kind != null && b.kind !== 'ec2') || b.ec2InstanceId === null) return 'unmanaged';
  if (unfinishedAtGb === null && typeof b.diskGiB === 'number' && b.diskGiB >= BOX_DISK_LIMITS.maxGiB) return 'capped';
  return 'grow';
}

function summaryLine(name: string, usedPct: number, selfHeals: boolean | null, growUnfinished: boolean, room: GrowRoom): string {
  if (room === 'unmanaged') return `${name}'s disk is ${usedPct}% full; termag doesn't run this host, so it can't grow its disk: free space on it`;
  if (room === 'capped') {
    const cap = `${name}'s disk is ${usedPct}% full and already ${BOX_DISK_LIMITS.maxGiB} GB, the largest a box can ask for`;
    return selfHeals ? `${cap}: free space on it` : `${cap}, and its agent predates the low-disk fixes (2026-11-20): free space on it, then update it`;
  }
  const what = growUnfinished ? "its disk grew but the file system couldn't follow" : 'updates and disk grows fail until it has room';
  return selfHeals
    ? `${name}'s disk is ${usedPct}% full; growing it is enough, the box frees its own cache on the way`
    : `${name}'s disk is ${usedPct}% full and its agent predates the low-disk fixes (2026-11-20): ${what}. Free a little space on the box first`;
}

/**
 * The commands that unstick the box. A current agent needs only the grow.
 * An older one needs space freed by hand first (a few MB is enough for
 * growpart's mkdir, a few hundred for the update's fetch), then the grow
 * (the same size when the volume already grew: only the file system step
 * runs, which EBS doesn't count), then the update that brings the fixes.
 */
export function diskFullSteps(name: string, diskGiB: number | null, selfHeals: boolean | null, unfinishedAtGb: number | null = null, room: GrowRoom = 'grow'): string[] {
  const cmds = `\`${FREE_SPACE_COMMAND}\`; still full (\`df -h ~\`)? \`${FREE_MORE_COMMAND}\``;
  // No grow to offer: a host termag doesn't run has only its own space to free (and no `termag ssh`,
  // which reaches only EC2 boxes over SSM); a box at the cap frees space, and an old one then updates
  // so it trims for itself next time.
  if (room === 'unmanaged') return [`on the host (its ctrl pane, or however you reach it): ${cmds}`];
  const free = `on the box (\`termag ssh ${name}\`, or its ctrl pane): ${cmds}`;
  const update = `on your laptop: \`termag box update ${name}\` (brings the agent that frees its own space next time)`;
  if (room === 'capped') return selfHeals ? [free] : [free, update];
  const size = unfinishedAtGb ?? null;
  const grow = size !== null
    ? `on your laptop: \`termag box resize ${name} --disk ${size}\` (the same size finishes the file system step)`
    : `on your laptop: \`termag box resize ${name} --disk <GB>\` (larger than ${diskGiB ? `${diskGiB} GB` : 'now'}, or the same size when \`termag box list\` says its grow is unfinished)`;
  if (selfHeals) return [grow];
  return [free, grow, update];
}

/** The hint as the lines a refusal or a CLI answer prints. */
export function diskFullText(h: DiskFullHint): string {
  return [h.summary + ':', ...h.steps.map((s, i) => `  ${i + 1}. ${s}`)].join('\n');
}
