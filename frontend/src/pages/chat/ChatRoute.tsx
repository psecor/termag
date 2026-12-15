// One conversation: the SDK chat when the workstream's Claude runs in the
// box's chat runner, else the pane chat (Claude, or another agent, in its
// terminal pane), which stays the fallback for every other project.
import React, { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import { useProjects } from '../../contexts/ProjectContext';
import { archivedChatOpen, readRunningBox, recoveryForOpen, subscribeRunningBoxes } from '../../chat/archive';
import { isSdkChat } from '../../chat/simpleChat';
import { noteLastChat, readLastChat } from '../../chat/fileChat';
import { dropPreload, preloadHistory } from '../../chat/chatHistoryPreload';
import { readReopenWake, subscribeReopenWakes } from '../../chat/reopenWake';
import { useAutomationCheckout } from '../../chat/useAutomationCheckout';
import { boxFeed } from '../../services/boxFeed';
import { ChatView } from './ChatView';
import { ReopeningChatView } from './ReopeningChatView';
import { RunningBoxRecoveryView } from './RunningBoxRecovery';
import { SdkChatView } from './SdkChatView';
import { endedOf, memberChatProject, membershipOf, useChatMemberships } from '../../chat/chatMemberships';
import { ChatRemoved } from './ChatRemoved';
import { ChatUnavailable, inviteHref } from './ChatInvites';

export function ChatRoute() {
  const { projectId = '' } = useParams();
  const [params] = useSearchParams();
  const { projects, projectsLoaded } = useProjects();
  const workstream = params.get('ws') || 'main';
  const project = useAutomationCheckout(projectId, workstream, projects.find(p => p.id === projectId));
  const stored = useSyncExternalStore(subscribeRunningBoxes, () => readRunningBox(projectId));
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const boxStatus = stored?.instanceId ? boxes.find(b => b.id === stored.instanceId)?.status : undefined;
  const recovery = recoveryForOpen(stored, boxStatus, boxFeed.hasLoaded());
  const open = archivedChatOpen(Boolean(project && isSdkChat(project, workstream)), recovery);
  // Reopened on a sleeping box (chat/reopenWake.ts): still archived until the box is up, so not in the live list yet.
  const wake = useSyncExternalStore(subscribeReopenWakes, () => readReopenWake(projectId));
  const waking = open !== 'live' && wake != null && workstream === 'main';
  // The conversation a space file's composer talks to by default (chat/fileChat.ts).
  const live = open === 'live' && project != null;
  useEffect(() => { if (live) noteLastChat({ projectId, workstream }); }, [live, projectId, workstream]);
  // Whether this is an SDK chat takes the project, which takes GET /api/projects.
  // The tab last had this very chat open (an SDK chat then: only a live one is
  // noted, fileChat.ts), so start its history now and let the view take the
  // answer when it mounts, instead of queueing the two round trips.
  useEffect(() => {
    if (!project) {
      // Still archived while its box wakes: a live history read now would only cache the route's refusal.
      if (waking) return;
      const last = readLastChat();
      if (last?.projectId === projectId && last.workstream === workstream) preloadHistory(projectId, workstream);
      return;
    }
    // Something else is going to show (a pane chat, or recovery), so nothing will take it after all.
    if (open !== 'live') dropPreload(projectId, workstream);
  }, [project, projectId, workstream, open, waking]);
  // A chat someone invited this person into (chat-multiplayer-enabled): never in their project list, so it is
  // drawn from the membership (chat/chatMemberships.ts), and only that one chat.
  const memberships = useChatMemberships();
  const joined = !project && memberships.on ? membershipOf(memberships, projectId, workstream) : null;
  // Kept while the membership reads the same, so a poll's fresh copy doesn't hand the view a new project.
  const joinedKey = joined ? JSON.stringify(joined) : null;
  const memberProject = useMemo(() => (joinedKey ? memberChatProject(JSON.parse(joinedKey)) : null), [joinedKey]);
  // The Slack invite's Join and Decline open the chat with ?invite=<memberId> (#2693): show that invite's card,
  // which goes on into the chat once it's joined.
  const inviteParam = params.get('invite');
  if (inviteParam && memberships.on) return <Navigate to={inviteHref(inviteParam)} replace />;
  if (memberProject) return <SdkChatView key={`member|${memberProject.id}|${workstream}`} project={memberProject} workstream={workstream} />;
  // Not the person's own, and the memberships haven't answered: it may be a chat they joined, so wait for them rather
  // than open it as someone else's pane chat (Bugbot, #2680).
  if (!project && !waking && memberships.on && !memberships.loaded) return <div className="chat-view" aria-busy="true" />;
  // A chat they were in and aren't now: who removed them, and what they'd written that hadn't gone in.
  const ended = !project && memberships.on ? endedOf(memberships, projectId, workstream) : null;
  if (ended) return <ChatRemoved key={`ended|${ended.memberId}`} ended={ended} />;
  if (waking && !project) return <ReopeningChatView key={projectId} chatId={projectId} wake={wake} />;
  if (open === 'live' && project) return <SdkChatView key={`${project.id}|${workstream}`} project={project} workstream={workstream} />;
  if (open === 'recovery' && recovery) return <RunningBoxRecoveryView recovery={recovery} />;
  // Not theirs, not one they joined: the same answer as a chat that doesn't exist, with no title or owner (screen 8).
  // Once the projects have loaded, even as none: someone with no projects of their own still gets this, not a
  // chat that loads forever.
  if (!project && !waking && memberships.on && projectsLoaded) return <ChatUnavailable />;
  return <ChatView />;
}
