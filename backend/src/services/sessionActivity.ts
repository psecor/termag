// When a session last had real activity: Workstream.lastActivityAt. Real activity is a turn starting,
// running or ending (the agent's status is, or was, `working`) and a message sent to it. A park, a stop or a box going
// down from idle or waiting is not, so a session parked while it waits on you keeps the time it was last busy.
// Workstream.lastActiveAt stays what it is, when the session was made: the Created order, GET /api/sessions, the
// briefing's stale check and the CLI all read it that way.
// Writes are at most one a minute per session, counted by the session (its project and workstream) whatever named it:
// a map here spares the database the repeats, and the update's own condition holds across orchestrators (an
// overlapping deploy) and restarts. A status write names the session by its tmux name, resolved once and kept a few
// minutes, so a turn's many writes don't each look it up. Raw SQL, so the row's updatedAt and Prisma's change pushes
// stay as they are: the time rides along with the next list a browser reads.
// Nothing on the box changes: the activity is read from what the orchestrator already hears.
import { prisma } from '../db';
import { isAmbiguousSession, resolveSessionProject } from './sessionResolver';

/** The longest a session's lastActivityAt lags its activity, and the shortest gap between two writes. */
export const ACTIVITY_THROTTLE_MS = 60_000;
/** How long a tmux session name's project and workstream is kept before it's looked up again. */
export const RESOLVED_TTL_MS = 5 * 60_000;
/** Past this many keys, the maps drop the ones that are done. */
const MAX_KEYS = 10_000;

type Target = { projectId: string; workstream: string };
const workstreamsNoted = new Map<string, number>();
const resolved = new Map<string, { target: Target; at: number }>();
const resolving = new Set<string>();

/** Whether `key` is due again at `now`, noting it if so: once per ACTIVITY_THROTTLE_MS. */
export function due(seen: Map<string, number>, key: string, now: number): boolean {
  const last = seen.get(key);
  if (last !== undefined && now - last < ACTIVITY_THROTTLE_MS) return false;
  if (seen.size >= MAX_KEYS) {
    for (const [k, at] of seen) if (now - at >= ACTIVITY_THROTTLE_MS) seen.delete(k);
  }
  seen.set(key, now);
  return true;
}

/**
 * Notes activity on a session by its project and workstream: its lastActivityAt becomes `now`, unless it was set less
 * than a minute ago. Resolves to whether the row was written. Never throws.
 */
export async function noteWorkstreamActivity(projectId: string, workstream: string, now: Date = new Date()): Promise<boolean> {
  const key = `${projectId}\0${workstream}`;
  if (!due(workstreamsNoted, key, now.getTime())) return false;
  // A minute or more ago, as `due` counts it, so the two agree on the minute's last instant.
  const floor = new Date(now.getTime() - ACTIVITY_THROTTLE_MS);
  try {
    const written = await prisma.$executeRaw`
      UPDATE "workstreams" SET "lastActivityAt" = ${now}
      WHERE "projectId" = ${projectId} AND "name" = ${workstream}
        AND ("lastActivityAt" IS NULL OR "lastActivityAt" <= ${floor})`;
    return written > 0;
  } catch {
    // A write that failed takes no minute: the next activity tries again.
    if (workstreamsNoted.get(key) === now.getTime()) workstreamsNoted.delete(key);
    return false;
  }
}

/**
 * Notes activity on a session by its tmux session name, as a status write names it (services/status.ts calls this
 * when a status is or was `working`). The name's project and workstream come from services/sessionResolver.ts, kept
 * here RESOLVED_TTL_MS. A name that matches no project, or more than one, is skipped and not kept: the next write asks
 * again (the resolver keeps its own minute), so a name that matches only once its rename lands (Bugbot, #2037) counts
 * from then. The minute is the session's own (noteWorkstreamActivity), the same one a send counts against. Fire and
 * forget.
 */
export function noteSessionActivity(sessionName: string, instanceId: string | null, now: Date = new Date()): void {
  const key = `${instanceId ?? ''}\0${sessionName}`;
  const t = now.getTime();
  const known = resolved.get(key);
  if (known && t - known.at < RESOLVED_TTL_MS) {
    void noteWorkstreamActivity(known.target.projectId, known.target.workstream, now);
    return;
  }
  // One lookup at a time per name: the writes while it runs are within the minute it writes.
  if (resolving.has(key)) return;
  resolving.add(key);
  resolveSessionProject(sessionName, instanceId)
    .then(r => {
      if (!r || isAmbiguousSession(r) || !r.projectId || !r.workstream) return false;
      const target: Target = { projectId: r.projectId, workstream: r.workstream };
      if (resolved.size >= MAX_KEYS) {
        for (const [k, v] of resolved) if (t - v.at >= RESOLVED_TTL_MS) resolved.delete(k);
      }
      resolved.set(key, { target, at: t });
      return noteWorkstreamActivity(target.projectId, target.workstream, now);
    })
    .catch(() => false)
    .finally(() => { resolving.delete(key); });
}

/** For tests: forget what was noted and looked up. */
export function resetSessionActivityForTests(): void {
  workstreamsNoted.clear();
  resolved.clear();
  resolving.clear();
}
