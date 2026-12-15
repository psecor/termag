// Where New project's dialog lives (NewProjectDialog.tsx), under
// user-projects-enabled: one for the chat UI, so the project picker's New project… (and, later, the
// sidebar's row and ⌘K) open the same dialog with the same draft. The draft outlives Cancel, Esc and a
// click outside until a project is made or picked; opening it with a name or a kind starts a new one.
// Made, the project is the caller's (the picker picks it) or, from anywhere else, New session opens on it;
// a LaunchPad toast says nothing has cloned yet.
import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ToastRegion, toastQueue } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { userProjectsApi, type UserProjectView } from '../../services/api';
import type { NewProjectKind } from '../../chat/newProject';
import { useProjectsDataIfAny } from './simpleData';
import { USER_PROJECT_MADE_EVENT } from '../../chat/useUserProjectList';
import { newSessionHereHref } from './ProjectMenu';
import { draftHasContent, emptyDraft, NewProjectDialog, type NewProjectDraft } from './NewProjectDialog';

export interface OpenNewProject {
  /** A name to start from (the picker's search found nothing for it): a new draft. */
  name?: string;
  /** What it works on to start with: a new draft. */
  kind?: NewProjectKind;
  /** Made (or restored): the caller takes it. Else New session opens on it. */
  onCreated?: (project: UserProjectView) => void;
  /** "Pick termag instead": the caller picks it. Else New session opens on it. */
  onPick?: (project: UserProjectView) => void;
}

/** Opens New project; null outside the provider or with user-projects-enabled off. */
export const NewProjectContext = createContext<((opts?: OpenNewProject) => void) | null>(null);

export function useNewProject(): ((opts?: OpenNewProject) => void) | null {
  return useContext(NewProjectContext);
}

export function NewProjectProvider({ children }: { children: React.ReactNode }) {
  const on = useFlag(FLAGS.userProjects, false);
  const multiRepo = useFlag(FLAGS.multiRepo, false);
  const data = useProjectsDataIfAny();
  const navigate = useNavigate();
  const [open, setOpen] = useState<OpenNewProject | null>(null);
  const [draft, setDraft] = useState<NewProjectDraft>(() => emptyDraft());
  const [restored, setRestored] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const openDialog = useCallback((opts: OpenNewProject = {}) => {
    if (opts.name !== undefined || opts.kind !== undefined) {
      const name = opts.name?.trim() ?? '';
      setDraft(emptyDraft({ kind: opts.kind ?? 'repos', name, nameEdited: name !== '' }));
      setRestored(false);
    } else {
      setRestored(draftHasContent(draftRef.current));
    }
    setOpen(opts);
  }, []);

  const opensHere = (project: UserProjectView) => navigate(newSessionHereHref(project.id));
  function finish(project: UserProjectView, how: 'made' | 'restored') {
    const caller = open;
    setOpen(null);
    setDraft(emptyDraft());
    setRestored(false);
    toastQueue.add({
      status: 'success',
      title: how === 'made' ? `Created ${project.name}` : `Restored ${project.name}`,
      description: how === 'restored' ? 'Its earlier sessions stay in Archived until you reopen them.'
        : project.repos.length ? `${project.repos.length > 1 ? 'Its repositories clone' : 'It clones'} when you start a session.` : 'Sessions start in an empty folder.',
    }, { timeout: 5000 });
    void data?.userProjects.reload();
    // A New session already open lists it now, so the ?project= it's sent to (from the sidebar, ⌘K) picks it.
    window.dispatchEvent(new CustomEvent(USER_PROJECT_MADE_EVENT, { detail: project }));
    (caller?.onCreated ?? opensHere)(project);
  }

  const value = useMemo(() => (on ? openDialog : null), [on, openDialog]);
  return (
    <NewProjectContext.Provider value={value}>
      {children}
      {on && open && (
        <NewProjectDialog
          draft={draft}
          onDraftChange={setDraft}
          restored={restored}
          onStartOver={() => { setDraft(emptyDraft()); setRestored(false); }}
          projects={data?.userProjects.list ?? []}
          multiRepo={multiRepo}
          onClose={() => setOpen(null)}
          onCreated={p => finish(p, 'made')}
          onPickExisting={p => { const caller = open; setOpen(null); setDraft(emptyDraft()); (caller.onPick ?? opensHere)(p); }}
          onRestore={async p => { const back = await userProjectsApi.update(p.id, { archived: false }); finish(back, 'restored'); }}
        />
      )}
      {on && <ToastRegion placement="bottom" className={LP_THEME} />}
    </NewProjectContext.Provider>
  );
}
