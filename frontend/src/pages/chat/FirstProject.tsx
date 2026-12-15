// New session with no projects at all (the design mock): no
// empty menu, but what a project is and the two ways to start, each opening New project's dialog on that choice
// (NewProjectHost.tsx). What it makes is picked, with the cursor in the message. LaunchPad Buttons drawn as two
// cards: LaunchPad has no card that is a button.
import React from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import './newProject.css';
import type { UserProjectView } from '../../services/api';
import { useNewProject } from './NewProjectHost';

export function FirstProject({ onCreated, disabled = false }: { onCreated: (project: UserProjectView) => void; disabled?: boolean }) {
  const openNewProject = useNewProject();
  if (!openNewProject) return null;
  return (
    <div className={`${LP_THEME} chat-first-project`}>
      <h2 className="chat-first-project-title">Start your first project</h2>
      <p className="chat-first-project-note">A project is the work you come back to: the repositories it works on, its sessions and its files. Make one, then say what to do.</p>
      <div className="chat-first-project-starts">
        <Button variant="minimal" className="chat-first-project-start" isDisabled={disabled} onPress={() => openNewProject({ kind: 'repos', onCreated })}>
          <Icon name="book-code" size="medium" aria-hidden="true" />
          <span className="chat-first-project-start-text"><span className="chat-first-project-start-title">From a repository</span>
            <span className="chat-first-project-start-note">Pick one or more of your GitHub repositories, or paste a URL.</span></span>
        </Button>
        <Button variant="minimal" className="chat-first-project-start" isDisabled={disabled} onPress={() => openNewProject({ kind: 'empty', onCreated })}>
          <Icon name="file" size="medium" aria-hidden="true" />
          <span className="chat-first-project-start-text"><span className="chat-first-project-start-title">No repository</span>
            <span className="chat-first-project-start-note">An empty folder, for docs, research or planning. Add code later.</span></span>
        </Button>
      </div>
    </div>
  );
}
