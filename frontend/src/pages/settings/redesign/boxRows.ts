// What Settings › Boxes says about each box (BoxesPanel.tsx): its state as a
// tag, the one action it offers, and a line of facts. Pure, tested beside it.
import type { Instance } from '../../../types';
import { lifecycleNote } from '../../../utils/boxLifecycle';

export interface BoxState {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'dim';
  /** Start for a stopped or hibernated box; Keep running for one termag has said it will park; else none. */
  action: 'start' | 'keep' | null;
}

/** Keep running is offered as Lab offers it: once termag has warned it will park a running box (lifecycleNote). */
export function boxState(b: Pick<Instance, 'status' | 'lifecycle'>, nowMs: number = Date.now()): BoxState {
  switch (b.status) {
    case 'ready': return { label: 'Running', tone: 'ok', action: lifecycleNote(b, undefined, nowMs)?.keepRunning ? 'keep' : null };
    case 'stopped': return { label: 'Stopped', tone: 'dim', action: 'start' };
    case 'hibernated': return { label: 'Asleep', tone: 'dim', action: 'start' };
    case 'starting': case 'provisioning': case 'awaiting-agent': case 'warming': case 'warm':
      return { label: 'Starting', tone: 'warn', action: null };
    case 'stopping': case 'hibernating': return { label: 'Stopping', tone: 'dim', action: null };
    case 'failed': return { label: 'Failed', tone: 'bad', action: null };
    case 'quarantined': return { label: 'Quarantined', tone: 'bad', action: null };
    default: return { label: b.status, tone: 'dim', action: null };
  }
}

/**
 * Size, disk, and the projects on it: "m7i.2xlarge · 200 GB disk · termag, webapp".
 * The box list carries managedProjects (names) and _count.projects, not the
 * single box's projects array; a count with no names says how many.
 */
export function boxLine(b: Pick<Instance, 'size' | 'instanceType' | 'diskGiB' | 'projects' | 'managedProjects' | '_count'>): string {
  const parts: string[] = [];
  const size = b.instanceType || b.size;
  if (size) parts.push(size);
  if (b.diskGiB) parts.push(`${b.diskGiB} GB disk`);
  const named = (b.managedProjects?.length ? b.managedProjects : b.projects) ?? [];
  const names = named.map(p => p.label || p.name).filter(Boolean);
  const count = Math.max(b._count?.projects ?? 0, names.length);
  if (names.length) {
    const shown = names.slice(0, 3);
    const more = count - shown.length;
    parts.push(more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', '));
  } else if (count > 0) parts.push(`${count} ${count === 1 ? 'project' : 'projects'}`);
  else if (b._count) parts.push('No projects');
  return parts.join(' · ');
}

/**
 * The lifecycle line under a box, as Lab's tooltip words it in full (why it will stop, and what keeps it up),
 * led by Lab's short "Due to stop now" once the promised time has passed.
 */
export function boxNote(b: Pick<Instance, 'status' | 'lifecycle'>, nowMs: number = Date.now()): string | null {
  const note = lifecycleNote(b, undefined, nowMs);
  if (!note) return null;
  return note.text.startsWith('Due to') ? `${note.text}. ${note.title}` : note.title;
}

/** How long a box we just asked to start shows Starting while the list still says stopped. */
export const START_GRACE_MS = 90_000;

/** The status to show: a box started from here in the last 90 s reads Starting until the list catches up. */
export function shownStatus(b: Pick<Instance, 'status'>, startedAt: number | undefined, nowMs: number = Date.now()): Instance['status'] {
  if (startedAt === undefined || nowMs - startedAt > START_GRACE_MS) return b.status;
  return b.status === 'stopped' || b.status === 'hibernated' ? 'starting' : b.status;
}
