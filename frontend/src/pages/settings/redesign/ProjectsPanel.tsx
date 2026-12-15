// Settings › Projects, redesigned: Project settings
// moved out of its dialog into Settings, as the mock has it. A list of your
// projects on the left, and the one picked on the right: its name and icon,
// its repositories, its files, sharing and Slack, and Archive. A project's ⋯
// menu › Project settings… opens it here (/settings?project=<id>#projects)
// while settings-redesign-enabled is on. The repositories are edited with the
// dialog's own hook and step (ProjectSettings.tsx useProjectRepos,
// ProjectRepoAdd); the other rows open the dialogs the chat already has
// (ProjectMenu.tsx ProjectDialogs), and New project… (NewProjectHost.tsx).
// Settings has no chat around it, so this panel gives those dialogs what the
// chat would (ProjectsDataProvider: the projects and a reload), loads the
// chat's stylesheet they're drawn with, and reads the projects again when one
// closes.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, ListBox, ListBoxItem } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { userProjectsApi, type UserProjectView } from '../../../services/api';
import { boxFeed } from '../../../services/boxFeed';
import { FLAGS, useFlag } from '../../../flags';
import { REPOLESS_SHARE_HINT, shareHint } from '../../../chat/projectShareCopy';
import { glyphIconsOf, ProjectGlyph } from '../../chat/ProjectGlyph';
import { ProjectDialogs, type ProjectDialog } from '../../chat/ProjectMenu';
import { ProjectRepoAdd, useProjectRepos } from '../../chat/ProjectSettings';
import { NewProjectProvider } from '../../chat/NewProjectHost';
import { ProjectsDataProvider, type ProjectsData } from '../../chat/simpleData';
import { SettingsCard, SettingsGroup, SettingsRow } from './ui';
import { mayChange, whyNotChange } from '../../../chat/teamProjects';
// The project icon's square and letters (.pg), which the chat's sidebar loads; Settings is outside the chat.
import '../../chat/sessionCard.css';
// The project dialogs' own styles (Share, Use a space, the repositories step…): all class-scoped (.chat-*).
import '../../chat/chat.css';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A project's line in the list: its live sessions and its repositories. */
export function projectLine(p: UserProjectView): string {
  const sessions = p.checkouts.filter(c => !c.archived).reduce((n, c) => n + c.sessions, 0);
  return `${plural(sessions, 'session')} · ${p.repos.length ? plural(p.repos.length, 'repo') : 'no repo'}`;
}

export function ProjectsPanel() {
  const location = useLocation();
  const navigate = useNavigate();
  // Every project, archived ones included, as the chat's list is (the dialogs look a project up in it).
  const [all, setAll] = useState<UserProjectView[] | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<ProjectDialog>(null);
  const asked = useMemo(() => new URLSearchParams(location.search).get('project'), [location.search]);
  // Reads can overlap (a dialog's own reload and this panel's on its close): only the newest one's answer counts,
  // as the chat's read does (simpleData.tsx useUserProjectsRead), so a slow earlier one can't put back what changed.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const listed = await userProjectsApi.list();
      if (mine !== generation.current) return;
      setAll(listed);
      setError('');
    } catch {
      if (mine !== generation.current) return;
      // The first read: nothing to show. A later one (after a change): the list stays, said to be out of date.
      setError('Couldn\'t load your projects.');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // The person's boxes, which Share files… and Slack channels… offer (to add to the space, to run its agent): the chat
  // keeps this feed going, and Settings, outside it, runs it while Projects is open, as Welcome does.
  useEffect(() => {
    boxFeed.start();
    return () => boxFeed.stop();
  }, []);
  const list = useMemo(() => all?.filter(p => !p.archived) ?? null, [all]);
  const data = useMemo<ProjectsData>(() => ({ userProjects: { list: all, reload: load }, spaces: { spaces: [] } }), [all, load]);
  // The project asked for (?project=), else the first; one archived from here falls back to the first.
  const project = list?.find(p => p.id === asked) ?? list?.[0] ?? null;
  // Picking one puts it in the URL, in place, so a reload or a shared link opens on it.
  const pick = (id: string) => {
    // Keeping Lab's ?from=labs, as the rail's links do (sections.ts sectionHref).
    const params = new URLSearchParams(new URLSearchParams(location.search).get('from') === 'labs' ? { from: 'labs' } : {});
    params.set('project', id);
    navigate(`/settings?${params}#projects`, { replace: true });
  };

  if (error && !list) return <p className="sr-error" role="alert">{error} <Button size="small" variant="minimal" onPress={() => void load()}>Try again</Button></p>;
  if (!list) return null;
  return (
    <ProjectsDataProvider value={data}>
    <NewProjectProvider>
    {error && <p className="sr-error" role="alert">Couldn't read your projects again, so this may be out of date. <Button size="small" variant="minimal" onPress={() => void load()}>Try again</Button></p>}
    {project ? (
    <div className="sr-projects"
      // Option+↑/↓ switch Settings sections everywhere; a list would take them as its own arrows. Hand them to the
      // page's keys (SettingsShell's window listener) instead.
      onKeyDownCapture={e => {
        if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        if (!(e.target as Element).closest?.('[role="listbox"]')) return;
        e.preventDefault();
        e.stopPropagation();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, altKey: true, bubbles: true, cancelable: true }));
      }}>
      <ListBox aria-label="Your projects" selectionMode="single" disallowEmptySelection selectedKeys={[project.id]} className="sr-project-list"
        onSelectionChange={keys => { const [id] = [...(keys as Set<string>)]; if (id) pick(String(id)); }}>
        {list.map(p => (
          <ListBoxItem key={p.id} id={p.id} textValue={p.name} className="sr-project-item">
            <ProjectGlyph repos={p.repos.map(r => r.repoKey)} size={24} icons={glyphIconsOf(p)} />
            <span className="sr-project-item-text"><span className="sr-project-item-name">{p.name}</span><span className="sr-project-item-meta">{projectLine(p)}</span></span>
          </ListBoxItem>
        ))}
      </ListBox>
      {/* Keyed by project, so a half-picked repository or a failure doesn't carry over to the next. */}
      <ProjectDetail key={project.id} view={project} reload={load} onDialog={setDialog} />
    </div>
    ) : (
      <SettingsGroup>
        <SettingsCard><SettingsRow title="No projects yet" meta="A project is made with your first session in a repository, or with + New project in the sidebar." /></SettingsCard>
      </SettingsGroup>
    )}
    {/* Outside the list and the empty state, so a dialog outlives its project: archiving the last one still shows
        the archive's own outcome (a box that wouldn't stop, say) until it's closed. */}
    <ProjectDialogs dialog={dialog} onClose={() => { setDialog(null); void load(); }} onSwitch={setDialog} />
    </NewProjectProvider>
    </ProjectsDataProvider>
  );
}

function ProjectDetail({ view, reload, onDialog }: {
  view: UserProjectView;
  reload: () => Promise<void>;
  onDialog: (d: NonNullable<ProjectDialog>) => void;
}) {
  const projectFiles = useFlag(FLAGS.projectFiles, false);
  const slackOn = useFlag(FLAGS.spaceChannels, false);
  const project = { id: view.id, name: view.name };
  const repos = view.repos;
  const r = useProjectRepos(project, repos, reload);
  const open = (kind: NonNullable<ProjectDialog>['kind']) => onDialog({ kind, project });
  // A team project's changes by role (chat/teamProjects.ts), as Project settings has them.
  const teamOn = useFlag(FLAGS.agentProcesses, false);
  const may = (change: Parameters<typeof mayChange>[1]) => mayChange(view, change);

  return (
    <div className="sr-project-detail">
      {r.failure && !r.adding && <p className="sr-error" role="alert">{r.failure}</p>}
      <SettingsGroup>
        <SettingsCard>
          <SettingsRow
            lead={<ProjectGlyph repos={repos.map(x => x.repoKey)} size={32} icons={glyphIconsOf(view)} />}
            title={<span className="sr-project-name">{view.name}</span>}
            meta={whyNotChange(view, 'rename') ?? 'Its sessions keep their names when you rename it.'}
            actions={<>
              <Button size="small" variant="minimal" isDisabled={!may('rename')} onPress={() => open('rename')}>Rename…</Button>
              <Button size="small" variant="minimal" isDisabled={!may('icon')} onPress={() => open('icon')}>Change icon…</Button>
            </>}
          />
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup title="Repositories" count={repos.length} note="New sessions clone these. Sessions already running keep what they have.">
        <SettingsCard>
          {r.adding ? (
            <div className="sr-row sr-row-col sr-project-add"><ProjectRepoAdd project={project} repos={repos} r={r} /></div>
          ) : <>
            {repos.length ? repos.map(repo => (
              <SettingsRow key={repo.repoKey}
                lead={<Icon name="book-code" size="medium" aria-hidden="true" />}
                title={<code>{repo.repoKey}</code>}
                meta={repo.defaultBranch ? <>default branch <code>{repo.defaultBranch}</code></> : undefined}
                actions={<Button size="small" variant="minimal" aria-label={`Remove ${repo.repoKey}`} isDisabled={r.busy != null || !may('repos')} onPress={() => void r.remove(repo.repoKey)}>
                  {r.busy === `remove:${repo.repoKey}` ? 'Removing…' : 'Remove'}
                </Button>} />
            )) : <SettingsRow title="No repository" meta="Sessions start in an empty folder." />}
            <SettingsRow title="Add a repository" meta={r.fullNote ?? whyNotChange(view, 'repos') ?? 'Its new sessions clone it.'}
              actions={<Button size="small" isDisabled={r.full || r.busy != null || !may('repos')} onPress={r.startAdding}><Icon name="add" size="small" aria-hidden="true" />Add…</Button>} />
          </>}
        </SettingsCard>
      </SettingsGroup>

      {projectFiles && (
        <SettingsGroup title={`Files and sharing${slackOn && view.filesSpace ? ', and Slack' : ''}`}>
          <SettingsCard>
            <SettingsRow lead={<Icon name="folders" size="medium" aria-hidden="true" />} title={`${view.name}'s files`}
              meta={view.filesSpace ? <>Where its agents save what they make · space <code>{view.filesSpace.name}</code></> : 'Made when its first session starts'}
              actions={<Button size="small" variant="minimal" isDisabled={!may('useSpace')} onPress={() => open('files')}>Use a space you already have…</Button>} />
            <SettingsRow lead={<Icon name="group" size="medium" aria-hidden="true" />} title="Who can see its files"
              meta={view.collectsRepoless ? REPOLESS_SHARE_HINT : shareHint(view.name)}
              actions={<Button size="small" isDisabled={!view.filesSpace && !may('makeFiles')} onPress={() => open('share')}>Share files…</Button>} />
            {slackOn && view.filesSpace && (
              <SettingsRow lead={<Icon name="hash" size="medium" aria-hidden="true" />} title="Slack channels" meta="Linked to its Project files"
                actions={<Button size="small" onPress={() => open('slack')}>Slack channels…</Button>} />
            )}
          </SettingsCard>
        </SettingsGroup>
      )}

      {teamOn && (
        <SettingsGroup title="Members">
          <SettingsCard>
            <SettingsRow lead={<Icon name="group" size="medium" aria-hidden="true" />} title={view.team ? 'A team project' : 'Only you'}
              meta={view.team ? 'Who is in it, their roles, and your own name for it' : 'Make it a team project to add people'}
              actions={<Button size="small" onPress={() => open('members')}>Members…</Button>} />
          </SettingsCard>
        </SettingsGroup>
      )}

      <SettingsGroup title="Archive">
        <SettingsCard>
          <SettingsRow title={`Archive ${view.name} and its sessions`} meta={whyNotChange(view, 'archive') ?? 'Asks first, and says what happens to each box.'}
            actions={<Button size="small" variant="destructive" isDisabled={!may('archive')} onPress={() => open('archive')}>Archive project…</Button>} />
        </SettingsCard>
      </SettingsGroup>
    </div>
  );
}
