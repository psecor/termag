/**
 * The name test for a Slack thread's chat workstream (services/spaceSlack/slackChat.ts), in a module of its own
 * with no imports, so the pane paths (services/agentRuntime.ts) can skip those chats without loading the chat
 * runner.
 */
export function isSlackChatWorkstreamName(name: string): boolean {
  return /^slack-[a-z0-9]{13}$/.test(name);
}

/**
 * A Slack thread's chat in a space's orchestrator: no worktree and no pane, its turns run per message in main's
 * checkout. Pane reconstruction and the tmux paths skip it, as they skip an ask's chat.
 */
export function isSpaceSlackChat(project: { kind?: string | null }, workstreamName: string): boolean {
  return project.kind === 'space-orchestrator' && isSlackChatWorkstreamName(workstreamName);
}
