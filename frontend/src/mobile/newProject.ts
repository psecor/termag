// Pure helpers for the phone's New project form.
import type { Instance } from '../types';
import { usableBoxes } from '../utils/usableBoxes';

export { USABLE_BOX_STATUSES, usableBoxes } from '../utils/usableBoxes';

/** An EC2 box of yours that is asleep or on its way down: a session made on it wakes it (routes/projects.ts withBoxWake). */
const PARKED: ReadonlyArray<Instance['status']> = ['stopped', 'hibernated', 'stopping', 'hibernating'];

function parked(b: Instance): boolean {
  return b.kind === 'ec2' && !!b.ec2InstanceId && PARKED.includes(b.status);
}

/**
 * The boxes the form lists. With box-wake-on-action-enabled (`wakes`) your parked boxes too, after the ones that are up
 * or coming up: Create on one opens the session at once and the create wakes the box (the RFC "Don't make people wait
 * on a box").
 */
export function phoneBoxes(boxes: Instance[], wakes: boolean): Instance[] {
  const usable = usableBoxes(boxes);
  return wakes ? [...usable, ...boxes.filter(parked)] : usable;
}

/** The box to preselect: a ready one, preferring the fewest projects, else the first usable one, else (`wakes`) a parked one. */
export function pickDefaultBox(boxes: Instance[], wakes = false): Instance | null {
  const usable = usableBoxes(boxes);
  const ready = usable.filter(b => b.status === 'ready').sort((a, b) => (a._count?.projects ?? 0) - (b._count?.projects ?? 0));
  return ready[0] ?? usable[0] ?? (wakes ? boxes.find(parked) ?? null : null);
}

/**
 * Whether Create can go on this box now. Ready always. With `wakes`, also one still launching or starting (the project
 * waits for its agent) and a parked one (the create wakes it): the session opens at once and says so.
 */
export function createsOn(box: Instance | null, wakes: boolean): boolean {
  if (!box) return false;
  if (box.status === 'ready') return true;
  if (!wakes) return false;
  return box.status === 'provisioning' || box.status === 'awaiting-agent' || box.status === 'starting' || parked(box);
}

/** The line under the box picker for a box that isn't ready, or null; `made` is what Create makes. */
export function boxHint(box: Instance | null, wakes: boolean, made: 'session' | 'automation' = 'session'): string | null {
  if (!box || box.status === 'ready') return null;
  if (made === 'automation') {
    if (wakes && parked(box)) return `${box.name} is asleep. Create wakes it, and the automation is set up once it's up.`;
    if (createsOn(box, wakes)) return `${box.name} is starting. Create makes the automation now, and it's set up once the box is up.`;
  }
  if (wakes && parked(box)) return `${box.name} is asleep. Create wakes it, and the session opens while it starts.`;
  if (createsOn(box, wakes)) return `${box.name} is starting. Create opens the session now, and it waits for the box.`;
  return `This box is ${box.status.replace(/-/g, ' ')}; Create enables when it is ready.`;
}

export function boxLabel(b: Instance): string {
  const n = b._count?.projects;
  const status = b.status === 'stopped' || b.status === 'hibernated' ? `asleep (${b.status})` : b.status.replace(/-/g, ' ');
  return `${b.name} · ${status}${n != null ? ` · ${n} project${n === 1 ? '' : 's'}` : ''}`;
}
