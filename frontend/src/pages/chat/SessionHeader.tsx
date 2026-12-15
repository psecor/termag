// A session's header under the chrome refresh,
// on a desktop width: the space and the session's title (chat/sessionTitle.ts) as
// a breadcrumb, the project as a chip when the title isn't its name, the repo, the
// branch as a chip when it isn't the default, and a Working pill during a turn; then
// the box, a LaunchPad ⋯ menu (Open in Lab, Open in termag desktop, Resize box, Archive) and the panel toggle.
// Under user-projects-enabled, a
// session whose checkout has a project leads with project ▸ title instead: the
// project's name reveals its group in the sidebar (ProjectCrumb), then the
// branch when it isn't the default and the session's PR; the box stays on the
// right. No space, checkout or repo chip: the project says it, and the context
// card still lists the repositories. One without a project yet reads as before.
// The chat's own cost per turn is not here: the composer's usage ring has it.
// Under session-spend-enabled the ledger's month to date for the session sits
// before the box, its dates beside it (SessionSpend.tsx). The phone's one-row
// header is SdkChatView's own; it shows ProjectCrumb too.
import React from 'react';
import { Button, IconButton, Link as LpLink, Menu, MenuItem, MenuTrigger, Popover, ProgressBar, Text } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import type { Instance, Project } from '../../types';
import { LP_THEME } from '../../launchpad/theme';
import { ChatBoxTag } from './ChatBoxTag';
import { SessionSpend } from './SessionSpend';
import { SidePanelButton, useChatChrome } from './chatChrome';
import { ChatSpaceChip } from './SpaceSwatch';
import { Link } from 'react-router-dom';
import { prShort } from '../../chat/reviews';
import { useReviewOf } from './reviewsData';
import { desktopSessionHref, expectDesktopOpen } from '../../chat/desktopLinks';
import { branchChip, workstreamTitle } from '../../chat/sessionTitle';
import { revealProject } from '../../chat/revealProject';
import { setSidebarView, useSidebarView } from '../../chat/sidebarView';
import { FLAGS, useFlag } from '../../flags';
import { showProjectFiles } from './FilesTool';
import { useSimpleDataIfAny, type OwnProject } from './simpleData';
import { useSessionPrRow } from './useSessionPr';
import { FollowChips } from './FollowChips';
import { useAutomationsEnabled } from '../../chat/useAutomations';
import { automationHref as automationPageHref } from '../../chat/automationsView';
import { automationHref } from '../../utils/automationRuns';
import { PaneInboxBell } from './InboxBell';

/**
 * The checkout's project, under user-projects-enabled, once the page has read
 * the person's projects (simpleData.tsx); null without one, so the header
 * reads as before.
 */
export function useOwnProject(projectId: string): OwnProject | null {
  const on = useFlag(FLAGS.userProjects, false);
  const data = useSimpleDataIfAny();
  return on ? data?.userProjectOf?.(projectId) ?? null : null;
}

/**
 * The project's name ahead of a session's title, and the ▸ after it: a link
 * that reveals the project's group in the sidebar (chat/revealProject.ts),
 * opening the sidebar first where it is a drawer (a phone, a narrow window),
 * and switching it from Tabs to Projects under the refresh, where project
 * groups are. Truncates before the title does (chrome.css, chat.css).
 */
export function ProjectCrumb({ project }: { project: OwnProject }) {
  const { mode, openHistory, refresh } = useChatChrome();
  const view = useSidebarView();
  return (
    <>
      <LpLink className="chat-title-crumb" data-tip={`Show ${project.name} in the sidebar`}
        onPress={() => {
          if (mode === 'drawer') openHistory();
          if (refresh && view.show !== 'projects') setSidebarView({ show: 'projects' });
          revealProject(project.id);
        }}>
        {project.name}
      </LpLink>
      <span className="chat-crumb-chevron" aria-hidden="true">▸</span>
    </>
  );
}

export interface SessionHeaderProps {
  project: Project;
  workstream: string;
  repo: string | null;
  box: Pick<Instance, 'name'> | null;
  working: boolean;
  agentName?: string;
  /** Open in Lab: busy while it opens. */
  opening: boolean;
  onOpenFull: () => void;
  /** Archive, where this person may: the confirm dialog is SdkChatView's. */
  archive: null | { label: string; disabled: boolean; hint: string; onArchive: () => void };
  /** Resize box, on the owner's own EC2 box, its hint the current size: the dialog is BoxResizeLaunchPad, opened by SdkChatView. */
  resize?: null | { hint: string; onOpen: () => void };
  /** Hand off… (chat-handoff-ui-enabled): the dialog is SdkChatView's (HandoffDialog), as the ring's popover opens it. */
  handoff?: null | { disabled: boolean; hint: string; onOpen: () => void };
  /** Multiplayer chat's facepile and Invite (ChatPeople.tsx), ahead of the box; null without chat-multiplayer-enabled. */
  people?: React.ReactNode;
  /** In place of the box pill: multiplayer chat's "on Jo's termag-12" (ChatTranscriptPeople.tsx ChatOnBox). */
  boxTag?: React.ReactNode;
}

export function SessionHeader({ project, workstream, repo, box, working, agentName = 'Agent', opening, onOpenFull, archive, resize, handoff, people, boxTag }: SessionHeaderProps) {
  const desktopHref = desktopSessionHref({ projectId: project.id, workstream, shared: project.role === 'collaborator' });
  const { sidePanel, refresh } = useChatChrome();
  // The session's one title, the sidebar row's too.
  const wsRow = project.workstreams?.find(w => w.name === workstream);
  const title = workstreamTitle(project, workstream, wsRow);
  const branch = branchChip(project, workstream);
  // A review session: Reviews / the PR, on its own branch.
  const review = useReviewOf(project.id, workstream);
  const own = useOwnProject(project.id);
  // The space chip became a Project files chip under project-files-enabled: it opens Files.
  // Only where Files is the Files tool (SidePanel.tsx): under the chrome refresh, which the project crumb needs anyway.
  const projectFilesOn = useFlag(FLAGS.projectFiles, false) && refresh === true;
  const pr = useSessionPrRow(project.id, workstream, own != null && !review);
  // An automation's run names its automation, which opens the automation's page: its runs, Run now, Pause.
  // Under the sidebar redesign, whose Automations lists automations; its simple-UI page where there is one.
  const automationPages = useAutomationsEnabled();
  const automationLink = useFlag(FLAGS.userProjects, false) && project.kind === 'automation'
    ? (automationPages ? automationPageHref(project.id) : automationHref(project.id))
    : null;
  // A router link, as the Reviews crumb is: it's a place to go, and LaunchPad's Link has no router to go through here.
  const automationChip = automationLink ? (
    <Link to={automationLink} className="chat-title-project chat-title-automation" data-tip="Open its automation: its runs and schedule"
      aria-label={`Open the automation ${project.name}`}>
      <Icon name="calendar-schedule" size="medium" aria-hidden="true" />{project.name}
    </Link>
  ) : null;
  return (
    <>
      {review ? (
        <div className="chat-title">
          <Link to="/reviews" className="rv-crumb">Reviews</Link>
          <span className="chat-crumb-sep rv-sep" aria-hidden="true">/</span>
          <span className="chat-title-name" title={review.title}>
            {prShort(review.repo, review.number)}
            {/* A session marked before the pipeline names the PR has only its short label: say it once, as the PR page does. */}
            {review.title !== prShort(review.repo, review.number) && <span className="rv-crumb-title">{review.title}</span>}
          </span>
          {review.row?.headRefName && (
            <span className="chat-title-project" title="A checkout of the PR's own branch">
              <Icon name="arrow-merge" size="medium" aria-hidden="true" />{review.row.headRefName}
            </span>
          )}
          {/* A review chat follows its PR too: the one No prompts can run its updates in (Bugbot, #2041). */}
          <FollowChips projectId={project.id} workstream={workstream} pr={{ repo: review.repo, number: review.number, mergedAt: review.row?.mergedAt ?? null }} />
          {working && (
            <span className="chat-title-state" data-status="working">
              <ProgressBar variant="spinner" size="small" isIndeterminate aria-label="Claude is reviewing" />
              <span aria-hidden="true">Working</span>
            </span>
          )}
        </div>
      ) : own ? (
        <div className="chat-title" data-crumb="project">
          {/* A run's project's group doesn't list its runs (Automations does), so its crumb is its automation (Bugbot, #1966). */}
          {automationChip ?? <ProjectCrumb project={own} />}
          <span className="chat-title-name" title={title}>{title}</span>
          {branch && (
            <span className="chat-title-project chat-title-branch" title="Branch">
              <Icon name="arrow-merge" size="medium" aria-hidden="true" />{branch}
            </span>
          )}
          {projectFilesOn && sidePanel?.show && (
            <Button variant="minimal" className="chat-title-project chat-title-files" data-tip="Open Project files in the side panel"
              onPress={() => { showProjectFiles(project.id, workstream); sidePanel.show?.('files'); }}>
              <Icon name="folders" size="medium" aria-hidden="true" />Project files
            </Button>
          )}
          {pr?.repo && pr.number != null && (
            <Button variant="minimal" className="chat-title-project chat-title-pr"
              aria-label={`Pull request ${prShort(pr.repo, pr.number)}${pr.title ? `: ${pr.title}` : ''}`}
              data-tip={sidePanel?.show ? 'Open its pull request tab' : pr.title}
              onPress={() => {
                if (sidePanel?.show) sidePanel.show('pr');
                else if (pr.url) window.open(pr.url, '_blank', 'noopener,noreferrer');
              }}>
              {prShort(pr.repo, pr.number)}
            </Button>
          )}
          <FollowChips projectId={project.id} workstream={workstream} pr={pr} />
          {working && (
            <span className="chat-title-state" data-status="working">
              <ProgressBar variant="spinner" size="small" isIndeterminate aria-label={`${agentName} is working`} />
              <span aria-hidden="true">Working</span>
            </span>
          )}
        </div>
      ) : <div className="chat-title">
        {/* The chat's own space, fixed when it started (chat/chatSpaces.ts chatHomeSpace). */}
        <ChatSpaceChip place={{ instanceId: project.instanceId ?? null, spaceId: wsRow?.spaceId, spaceFixed: wsRow?.spaceFixedAt != null }} />
        <span className="chat-crumb-sep" aria-hidden="true">/</span>
        <span className="chat-title-name" title={title}>{title}</span>
        {automationChip ?? (title !== project.name && <span className="chat-title-project" title="Project"><Icon name="code" size="medium" aria-hidden="true" />{project.name}</span>)}
        {repo && <span className="chat-title-repo" title={project.repoUrl ?? undefined}>{repo}</span>}
        {branch && (
          <span className="chat-title-project chat-title-branch" title="Branch">
            <Icon name="arrow-merge" size="medium" aria-hidden="true" />{branch}
          </span>
        )}
        <FollowChips projectId={project.id} workstream={workstream} />
        {working && (
          <span className="chat-title-state" data-status="working">
            <ProgressBar variant="spinner" size="small" isIndeterminate aria-label={`${agentName} is working`} />
            <span aria-hidden="true">Working</span>
          </span>
        )}
      </div>}
      <div className="chat-header-actions">
        <SessionSpend workstream={wsRow} />
        {people}
        {boxTag ?? <ChatBoxTag project={project} box={box} />}
        {/* A chat member (multiplayer chat) has none of these: no Lab, no desktop thread, no box, no panel. */}
        {!project.chatMember && <MenuTrigger>
          <IconButton icon="more-horiz" variant="minimal" aria-label="Session actions" className="chat-session-more" />
          <Popover placement="bottom end" className={`${LP_THEME} chat-menu-popover`}>
            <Menu
              aria-label="Session actions"
              disabledKeys={[...(opening ? ['full'] : []), ...(archive?.disabled ? ['archive'] : []), ...(handoff?.disabled ? ['handoff'] : [])]}
              onAction={key => {
                if (key === 'full') onOpenFull();
                else if (key === 'size') resize?.onOpen();
                else if (key === 'handoff') handoff?.onOpen();
                else if (key === 'archive') archive?.onArchive();
                // The item is a real link; this only watches for the app not opening (DesktopMissingDialog).
                else if (key === 'desktop' && desktopHref) expectDesktopOpen(desktopHref);
              }}
            >
              <MenuItem id="full" textValue="Open in Lab">
                <Icon name="arrow-up-right" size="medium" aria-hidden="true" />
                <Text slot="label">{opening ? 'Opening…' : 'Open in Lab'}</Text>
                <Text slot="description">Continues this session in Lab</Text>
              </MenuItem>
              {desktopHref ? (
                <MenuItem id="desktop" textValue="Open in termag desktop" href={desktopHref}>
                  <Icon name="device-desktop" size="medium" aria-hidden="true" />
                  <Text slot="label">Open in termag desktop</Text>
                  <Text slot="description">A new thread in this project there, with its chats to import</Text>
                </MenuItem>
              ) : null}
              {resize ? (
                <MenuItem id="size" textValue="Resize box">
                  <Icon name="device-server" size="medium" aria-hidden="true" />
                  <Text slot="label">Resize box</Text>
                  <Text slot="description">{resize.hint}</Text>
                </MenuItem>
              ) : null}
              {handoff ? (
                <MenuItem id="handoff" textValue="Hand off…">
                  <Icon name="forward" size="medium" aria-hidden="true" />
                  <Text slot="label">Hand off…</Text>
                  <Text slot="description">{handoff.hint}</Text>
                </MenuItem>
              ) : null}
              {archive ? (
                <MenuItem id="archive" textValue="Archive">
                  <Icon name="archive-outline" size="medium" aria-hidden="true" />
                  <Text slot="label">{archive.label}</Text>
                  <Text slot="description">{archive.hint}</Text>
                </MenuItem>
              ) : null}
            </Menu>
          </Popover>
        </MenuTrigger>}
        <PaneInboxBell />
        {!project.chatMember && sidePanel && !sidePanel.open && <span className="chat-header-sep" aria-hidden="true" />}
        {!project.chatMember && <SidePanelButton />}
      </div>
    </>
  );
}
