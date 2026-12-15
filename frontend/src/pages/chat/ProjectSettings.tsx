// Project settings (the approved design): everything that defines a project, in one dialog, from its ⋯
// menu. Its name and icon, its repositories (add and remove: new sessions clone the change; the ones running keep
// what they have), its Project files, who it's shared with, its Slack channels, and Archive. The name, icon, files,
// share, Slack and archive rows open the dialogs termag already has for them (ProjectMenu.tsx's ProjectDialogs),
// so each keeps its own checks and errors; the repositories are edited here (POST and DELETE
// /api/user-projects/:id/repos), adding through the same repositories step New session's menu used (RepoStep.tsx).
// All LaunchPad: Modal, Dialog, Heading, Button, Alert. Settings › Projects (settings-redesign-enabled,
// pages/settings/redesign/ProjectsPanel.tsx) edits the repositories with the same hook and step (useProjectRepos,
// ProjectRepoAdd), and opens the same dialogs for the other rows.
import React, { useState } from 'react';
import {
  Alert, AlertText, Button, ButtonGroup, Dialog, Heading, IconButton, Modal, ModalOverlay,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { userProjectsApi, type UserProjectView } from '../../services/api';
import { pickedReposBody, type PickedRepo } from '../../chat/projectPick';
import { useRepoCatalog } from '../../chat/useRepoCatalog';
import { FLAGS, useFlag } from '../../flags';
import { glyphIconsOf, ProjectGlyph } from './ProjectGlyph';
import { RepoStep } from './RepoStep';
import { useSimpleDataIfAny, type OwnProject } from './simpleData';
import { REPOLESS_SHARE_HINT, shareHint } from '../../chat/projectShareCopy';
import { mayChange, whyNotChange } from '../../chat/teamProjects';
import './projectSettings.css';

/** Mirrors backend services/projectRepos.ts MULTI_REPO_MAX: what a project holds. */
export const PROJECT_REPO_MAX = 8;

/** The dialogs a row opens (ProjectMenu.tsx ProjectDialog's kinds). */
export type SettingsRow = 'rename' | 'icon' | 'files' | 'share' | 'slack' | 'archive' | 'members';

const errorText = (err: unknown, fallback: string) => {
  const e = (err as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
  return typeof e === 'string' && e ? e : fallback;
};

/**
 * A project's repositories, added and removed (POST and DELETE /api/user-projects/:id/repos): one change at a time,
 * then `reload` reads the projects again. Adding is a step of its own (ProjectRepoAdd), with the catalog read while it shows.
 */
export function useProjectRepos(project: OwnProject, repos: UserProjectView['repos'], reload: () => Promise<unknown> | undefined) {
  const multiRepo = useFlag(FLAGS.multiRepo, false);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<PickedRepo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const catalog = useRepoCatalog(adding);
  // A project holds 8; while multi-repo projects are off, one.
  const max = multiRepo ? PROJECT_REPO_MAX : 1;
  const full = repos.length >= max;

  async function change(key: string, run: () => Promise<unknown>, fallback: string) {
    if (busy) return;
    setBusy(key);
    setFailure(null);
    try {
      await run();
      await reload();
      return true;
    } catch (err) {
      setFailure(errorText(err, fallback));
      return false;
    } finally {
      setBusy(null);
    }
  }
  const remove = (repoKey: string) => change(`remove:${repoKey}`, () => userProjectsApi.removeRepo(project.id, repoKey), `Couldn't remove ${repoKey}`);
  async function add() {
    const [repo] = pickedReposBody(picked);
    if (!repo) { setFailure('Pick a repository to add'); return; }
    if (await change('add', () => userProjectsApi.addRepo(project.id, repo), "Couldn't add the repository")) { setAdding(false); setPicked([]); }
  }
  const startAdding = () => { setFailure(null); setPicked([]); setAdding(true); };
  const stopAdding = () => { setFailure(null); setPicked([]); setAdding(false); };
  /** Why Add a repository is off, when the project is full. */
  const fullNote = full ? (max === 1 ? 'A project holds one while projects with several are off' : `${PROJECT_REPO_MAX} is the most a project holds`) : null;
  return { adding, picked, setPicked, busy, failure, catalog, max, full, fullNote, remove, add, startAdding, stopAdding };
}

export type ProjectRepos = ReturnType<typeof useProjectRepos>;

/** Adding a repository: New session's repositories step, Back returning to where it was opened from. */
export function ProjectRepoAdd({ project, repos, r }: { project: OwnProject; repos: UserProjectView['repos']; r: ProjectRepos }) {
  return (
    <RepoStep
      title={`Add a repository to ${project.name}`}
      catalog={r.catalog}
      onRetryCatalog={r.catalog.retry}
      picked={r.picked}
      onPicked={r.setPicked}
      max={1}
      exclude={repos.map(x => x.repoKey)}
      action={`Add to ${project.name}`}
      onAction={() => void r.add()}
      busy={r.busy === 'add'}
      error={r.failure}
      note="its new sessions clone it"
      onBack={r.stopAdding}
    />
  );
}

export function ProjectSettingsDialog({ project, onClose, onOpen }: {
  project: OwnProject;
  onClose: () => void;
  /** A row's own dialog, in this one's place. */
  onOpen: (row: SettingsRow) => void;
}) {
  const data = useSimpleDataIfAny();
  const projectFiles = useFlag(FLAGS.projectFiles, false);
  const slackOn = useFlag(FLAGS.spaceChannels, false);
  const view: UserProjectView | undefined = data?.userProjects.list?.find(p => p.id === project.id);
  const repos = view?.repos ?? [];
  const r = useProjectRepos(project, repos, () => data?.userProjects.reload());
  const { adding, busy, failure, full, remove } = r;
  // A team project's changes by role (chat/teamProjects.ts); a personal project is all the caller's.
  const teamOn = useFlag(FLAGS.agentProcesses, false);
  const may = (change: Parameters<typeof mayChange>[1]) => mayChange(view, change);

  const row = (icon: React.ComponentProps<typeof Icon>['name'], title: string, note: string | null, action: React.ReactNode) => (
    <div className="chat-ps-row">
      <Icon name={icon} size="medium" aria-hidden="true" className="chat-ps-row-icon" />
      <span className="chat-ps-row-text"><span className="chat-ps-row-title">{title}</span>{note ? <span className="chat-ps-row-note">{note}</span> : null}</span>
      {action}
    </div>
  );

  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={open => { if (!open) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="chat-ps-modal">
        <Dialog className="chat-ps-dialog" aria-label={`${project.name} settings`}>
          {adding ? (
            // Adding a repository: the repositories step in this dialog's place; Back is the settings again.
            <div className="chat-ps-add">
              <ProjectRepoAdd project={project} repos={repos} r={r} />
            </div>
          ) : (
          <>
            <div className="chat-ps-head">
              <div className="chat-ps-heading">
                <Heading slot="title" level={2} size="medium">{project.name} settings</Heading>
                <p className="chat-ps-sub">Everything that defines the project, in one place.</p>
              </div>
              {/* Not while a repository change is out, as Esc and a click outside wait too: its failure has to show here. */}
              <IconButton icon="cancel" variant="minimal" size="small" aria-label="Close" onPress={onClose} isDisabled={busy != null} />
            </div>
            <div className="chat-ps-body">
              {failure && (
                <Alert status="error" hideIcon className="chat-ps-alert"><AlertText><p>{failure}</p></AlertText></Alert>
              )}

              <section className="chat-ps-section" aria-label="Name and icon">
                <h3 className="chat-ps-section-title">Name and icon</h3>
                <div className="chat-ps-group">
                  <div className="chat-ps-row">
                    <span className="chat-ps-glyph" aria-hidden="true"><ProjectGlyph repos={repos.map(r => r.repoKey)} size={22} icons={glyphIconsOf(view)} /></span>
                    <span className="chat-ps-row-text"><span className="chat-ps-row-title">{project.name}</span><span className="chat-ps-row-note">{whyNotChange(view, 'rename') ?? 'Its sessions keep their names'}</span></span>
                    <Button size="small" variant="minimal" isDisabled={!may('rename')} onPress={() => onOpen('rename')}>Rename…</Button>
                    <Button size="small" variant="minimal" isDisabled={!may('icon')} onPress={() => onOpen('icon')}>Change icon…</Button>
                  </div>
                </div>
              </section>

              <section className="chat-ps-section" aria-label="Repositories">
                <h3 className="chat-ps-section-title">Repositories</h3>
                <p className="chat-ps-section-note">New sessions clone these. Sessions already running keep what they have.</p>
                <div className="chat-ps-group">
                  {repos.length ? repos.map(repo => {
                    const slash = repo.repoKey.indexOf('/');
                    return (
                      <div className="chat-ps-row" key={repo.repoKey}>
                        <Icon name="book-code" size="medium" aria-hidden="true" className="chat-ps-row-icon" />
                        <span className="chat-ps-row-text">
                          <span className="chat-ps-row-title"><span className="chat-ps-owner">{repo.repoKey.slice(0, slash + 1)}</span>{repo.name}</span>
                          {repo.defaultBranch ? <span className="chat-ps-row-note">default branch <code className="chat-ps-mono">{repo.defaultBranch}</code></span> : null}
                        </span>
                        <Button size="small" variant="minimal" aria-label={`Remove ${repo.repoKey}`} isDisabled={busy != null || !may('repos')} onPress={() => void remove(repo.repoKey)}>
                          {busy === `remove:${repo.repoKey}` ? 'Removing…' : 'Remove'}
                        </Button>
                      </div>
                    );
                  }) : (
                    <div className="chat-ps-row"><span className="chat-ps-row-text"><span className="chat-ps-row-note">No repository: sessions start in an empty folder.</span></span></div>
                  )}
                </div>
                <div className="chat-ps-actions">
                  <Button size="small" isDisabled={full || busy != null || !may('repos')} onPress={r.startAdding}>
                    <Icon name="add" size="medium" aria-hidden="true" />Add a repository
                  </Button>
                  {(r.fullNote ?? whyNotChange(view, 'repos')) && <span className="chat-ps-section-note">{r.fullNote ?? whyNotChange(view, 'repos')}</span>}
                </div>
              </section>

              {projectFiles && (
                <section className="chat-ps-section" aria-label="Project files">
                  <h3 className="chat-ps-section-title">Project files</h3>
                  <div className="chat-ps-group">
                    {row('folders', `${project.name}'s files`, view?.filesSpace ? 'Where its agents save what they make' : 'Made when its first session starts',
                      <Button size="small" variant="minimal" isDisabled={!may('useSpace')} onPress={() => onOpen('files')}>Use a space you already have…</Button>)}
                  </div>
                </section>
              )}

              {projectFiles && (
                <section className="chat-ps-section" aria-label="Sharing and Slack">
                  <h3 className="chat-ps-section-title">Sharing{slackOn && view?.filesSpace ? ' and Slack' : ''}</h3>
                  <div className="chat-ps-group">
                    {row('group', 'Who can see its files', view?.collectsRepoless ? REPOLESS_SHARE_HINT : shareHint(project.name),
                      // Sharing makes its Project files when it has none, which only an editor or owner does.
                      <Button size="small" isDisabled={!view?.filesSpace && !may('makeFiles')} onPress={() => onOpen('share')}>Share files…</Button>)}
                    {slackOn && view?.filesSpace ? row('hash', 'Slack channels', 'Linked to its Project files',
                      <Button size="small" onPress={() => onOpen('slack')}>Slack channels…</Button>) : null}
                  </div>
                </section>
              )}

              {teamOn && (
                <section className="chat-ps-section" aria-label="Members">
                  <h3 className="chat-ps-section-title">Members</h3>
                  <div className="chat-ps-group">
                    {row('group', view?.team ? 'A team project' : 'Only you', view?.team ? 'Who is in it, their roles, and your own name for it' : 'Make it a team project to add people',
                      <Button size="small" onPress={() => onOpen('members')}>Members…</Button>)}
                  </div>
                </section>
              )}

              <section className="chat-ps-section" aria-label="Archive">
                <h3 className="chat-ps-section-title">Archive</h3>
                <div className="chat-ps-group">
                  {row('archive-outline', `Archive ${project.name} and its sessions`, whyNotChange(view, 'archive') ?? 'Asks first, and says what happens to each box.',
                    <Button size="small" variant="destructive" isDisabled={!may('archive')} onPress={() => onOpen('archive')}>Archive project…</Button>)}
                </div>
              </section>
            </div>
            <div className="chat-ps-foot">
              <ButtonGroup><Button variant="primary" onPress={onClose} isDisabled={busy != null}>Done</Button></ButtonGroup>
            </div>
          </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
