// Words and small helpers the process and instance pages share (ProcessPage.tsx, ProcessInstancePage.tsx).
import type { ProcessInstanceState, ProcessRole } from '../../services/api';

export const INSTANCE_STATE: Record<ProcessInstanceState, { label: string; tone: 'ok' | 'run' | 'warn' | 'dim' }> = {
  ACTIVE: { label: 'Running', tone: 'run' },
  SUSPENDED: { label: 'Suspended', tone: 'warn' },
  COMPLETED: { label: 'Completed', tone: 'ok' },
  EXTERNALLY_TERMINATED: { label: 'Cancelled', tone: 'dim' },
  INTERNALLY_TERMINATED: { label: 'Ended by the process', tone: 'dim' },
};

/** The engine's "2026-12-09T10:00:00.000+0000", or an ISO time, in the reader's locale. */
export function when(t: string): string {
  const d = new Date(t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(d.getTime()) ? t : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** What the caller may do here, in a line. */
export function roleNote(role: ProcessRole, canAct: boolean): string {
  if (canAct) return `You're ${role === 'owner' ? 'an owner' : 'an editor'} of this project.`;
  if (role === 'viewer') return "You're a viewer of this project: you can see this process, but not start or change it.";
  if (role === 'editor' || role === 'owner') return "You're allowed to start this in the project, but your access to its files space is read-only, so Start is off.";
  return 'This sign-in can only read processes.';
}

/** The file view's route for a file in a space. */
export function fileRoute(space: string, path: string): string {
  return `/f/${encodeURIComponent(space)}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** The server's message for a refused read, or `fallback`; a 404 is "not found" whatever the reason, as the server means it. */
export function processError(err: unknown, fallback: string): string {
  const r = (err as { response?: { status?: number; data?: { error?: string; code?: string } } })?.response;
  if (r?.status === 404 && r.data?.code !== 'agent_processes_disabled') return r.data?.code === 'instance_not_found' ? 'No such instance of this process.' : 'No such process, or it isn\'t in one of your projects.';
  return r?.data?.error ?? fallback;
}
