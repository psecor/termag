/**
 * A Slack thread's chat in its space's orchestrator project (step 1),
 * modelled on an ask's (services/askChat.ts ensureAskChat): a workstream of its own, `slack-<hash>`, with a
 * claude-chat agent workflow and no worktree. Its turns run in the project's main directory (the driver sends
 * main's cwd), so the paths that manage worktrees and panes have nothing to do for it: pane reconstruction
 * skips it (services/agentRuntime.ts, spaceSlack/slackChatName.ts), and the kind can't branch off (services/projectKind.ts).
 *
 * One chat per binding of a thread to a space: `routeSeq` is the binding's (SlackThreadRoute.seq), so a thread
 * handed to the space again starts a new session rather than carrying context across (gotcha `workstream-main`:
 * the workstream is always named, never the implicit main).
 *
 * And one per profile (turnMode.ts): a guest turn runs in a chat of its own, so it never resumes the session that
 * holds the runner's owner turns and their tool output (review 4569168179). The owner's chat keeps the name it
 * always had; the guest's hashes the profile in too.
 *
 * The chat is fixed to the space at insert (spaceId, spaceFixedAt), so every session loads that space's
 * `.termag/` and a later box grant never moves it (services/chatSpace.ts).
 */
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { chatKeyFor } from '../chatRunner';
import type { TurnProfile } from './turnMode';

export const SLACK_CHAT_PROVIDER = 'claude-chat';
/** The workstream's branch: there is no worktree, and the turns run in main's checkout. */
const SLACK_CHAT_BRANCH = 'main';

/** `slack-` and 13 base36 digits of the binding's hash: [a-z0-9-], within the workstream name's 64. */
export function slackChatWorkstreamName(channelId: string, threadTs: string, routeSeq: number, profile: TurnProfile = 'owner'): string {
  const digest = createHash('sha256').update(`${channelId}\0${threadTs}\0${routeSeq}${profile === 'guest' ? '\0guest' : ''}`).digest();
  return `slack-${digest.readBigUInt64BE(0).toString(36).padStart(13, '0')}`;
}

export { isSlackChatWorkstreamName } from './slackChatName';

export interface SlackChat { chatKey: string; projectId: string; workstream: string; workstreamId: string }

export interface SlackChatDb {
  workstream: {
    findUnique(args: unknown): Promise<{ id: string; name: string; spaceId: string | null } | null>;
    create(args: unknown): Promise<{ id: string; name: string; spaceId: string | null }>;
  };
}

/** The binding's chat for a profile, made on its first turn. Safe against two first turns at once. */
export async function ensureSlackChat(
  spaceSlack: { spaceId: string; projectId: string | null },
  channelId: string,
  threadTs: string,
  routeSeq: number,
  db: SlackChatDb = prisma as unknown as SlackChatDb,
  profile: TurnProfile = 'owner',
): Promise<SlackChat> {
  const projectId = spaceSlack.projectId;
  if (!projectId) throw new Error("the space's orchestrator has no project yet");
  const name = slackChatWorkstreamName(channelId, threadTs, routeSeq, profile);
  const select = { id: true, name: true, spaceId: true };
  let ws = await db.workstream.findUnique({ where: { projectId_name: { projectId, name } }, select });
  if (!ws) {
    try {
      ws = await db.workstream.create({
        data: {
          projectId, name, branch: SLACK_CHAT_BRANCH,
          spaceId: spaceSlack.spaceId, spaceFixedAt: new Date(),
          workflows: { create: { type: 'agent', provider: SLACK_CHAT_PROVIDER, projectId } },
        },
        select,
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      ws = await db.workstream.findUnique({ where: { projectId_name: { projectId, name } }, select });
      if (!ws) throw e;
    }
  }
  // A chat of this name fixed to another space is not this binding's: never load another space's memory.
  if (ws.spaceId !== spaceSlack.spaceId) throw new Error(`the chat ${name} belongs to another space`);
  return { chatKey: chatKeyFor(projectId, ws.id), projectId, workstream: ws.name, workstreamId: ws.id };
}
