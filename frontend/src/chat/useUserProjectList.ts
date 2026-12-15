// The person's projects for New session's project pill:
// GET /api/user-projects, read while `active` (user-projects-enabled) and again on reload()
// (a Send told the project was archived meanwhile). A failed read leaves New session on the
// repository picker, which still works: the server attaches the checkout to a project itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import { userProjectsApi, type UserProjectView } from '../services/api';
import type { ProjectsState } from '../pages/chat/ProjectPicker';
import { PROJECTS_PUSH_EVENT } from '../utils/workspacePush';

/**
 * A fresh read laid over the list on screen: each project's data is the fresh one's, in the order already shown,
 * a project gone is dropped and a new one goes last, so New session's default (the first) doesn't change under
 * the person while they type.
 */
export function refreshedInPlace(shown: readonly UserProjectView[], fresh: readonly UserProjectView[]): UserProjectView[] {
  const byId = new Map(fresh.map(p => [p.id, p]));
  const kept = shown.flatMap(p => { const f = byId.get(p.id); return f ? [f] : []; });
  const keptIds = new Set(kept.map(p => p.id));
  return [...kept, ...fresh.filter(p => !keptIds.has(p.id))];
}

/**
 * A project New project's dialog just made or restored (pages/chat/NewProjectHost.tsx), announced so a New session
 * already open lists it at once: the sidebar and ⌘K then navigate to its `?project=`, which picks it.
 */
export const USER_PROJECT_MADE_EVENT = 'termag:user-project-made';

export function useUserProjectList(active: boolean): ProjectsState & { reload: () => void; upsert: (project: UserProjectView) => void } {
  const [state, setState] = useState<ProjectsState>({ kind: 'loading' });
  const [reads, setReads] = useState(0);
  const request = useRef(0);
  useEffect(() => {
    if (!active) return;
    const id = ++request.current;
    userProjectsApi.list()
      .then(projects => { if (request.current === id) setState({ kind: 'ready', projects }); })
      .catch(() => { if (request.current === id) setState({ kind: 'failed' }); });
  }, [active, reads]);
  // A retry after a failure shows Loading again; a refresh of a list already read keeps it on screen meanwhile.
  const reload = useCallback(() => {
    setState(s => (s.kind === 'failed' ? { kind: 'loading' } : s));
    setReads(n => n + 1);
  }, []);
  // A project just made (or unarchived) here goes first at once, as the most recently active, without waiting on a read.
  const upsert = useCallback((project: UserProjectView) => {
    request.current++;
    setState(s => ({ kind: 'ready', projects: [project, ...(s.kind === 'ready' ? s.projects.filter(p => p.id !== project.id) : [])] }));
  }, []);
  // A list already read gets the made project at once; one still being read (or failed) is read again, since
  // the server has the project by now: an upsert there would drop that read and leave only the new one (Bugbot).
  const kind = useRef(state.kind);
  kind.current = state.kind;
  useEffect(() => {
    if (!active) return;
    const onMade = (e: Event) => {
      const p = (e as CustomEvent<UserProjectView>).detail;
      if (!p?.id) return;
      if (kind.current === 'ready') upsert(p); else reload();
    };
    window.addEventListener(USER_PROJECT_MADE_EVENT, onMade);
    return () => window.removeEventListener(USER_PROJECT_MADE_EVENT, onMade);
  }, [active, upsert, reload]);
  // A `projects` push (a repository added or removed in Project settings, a rename, another tab's new project):
  // a list already read is read again and laid over what's shown, so Send clones what the project has now (Devin);
  // a failure there keeps what's shown. One not read yet (or failed) gets a full reload, which settles
  // to ready or failed: the push mustn't cancel that read and swallow its own failure (Bugbot).
  useEffect(() => {
    if (!active) return;
    const onPush = () => {
      if (kind.current !== 'ready') { reload(); return; }
      const id = ++request.current;
      userProjectsApi.list()
        .then(projects => { if (request.current === id) setState(s => ({ kind: 'ready', projects: s.kind === 'ready' ? refreshedInPlace(s.projects, projects) : projects })); })
        .catch(() => { /* the list shown stays */ });
    };
    window.addEventListener(PROJECTS_PUSH_EVENT, onPush);
    return () => window.removeEventListener(PROJECTS_PUSH_EVENT, onPush);
  }, [active, reload]);
  return { ...state, reload, upsert };
}
