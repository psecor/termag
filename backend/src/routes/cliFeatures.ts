/**
 * What termag turns on for the signed-in person, for the desktop app to show
 * or hide whole features (GET /api/cli/v1/whoami `features`). Each is the
 * flag termag's own server gates the feature on, evaluated for the person.
 */
import { prisma } from '../db';
import { AUTOMATIONS_FLAG } from '../services/automations/scheduler';
import type { CliUser } from '../services/cliStore';
import { desktopLiveChatEnabled, desktopThreadSessionsEnabled } from '../services/desktopAppFlag';
import { desktopMacThreadsEnabled } from '../services/desktopThreadsFlag';
import { boolVariation } from '../services/featureFlags';
import { projectFilesEnabled } from '../services/projectFiles';
import { userProjectsEnabled } from '../services/userProjects';
import { USAGE_SPEND_FLAG } from './usageSpend';

export interface CliFeatures {
  /** automations-enabled, which /api/automations gates on: the desktop's Schedule at start. */
  automations: boolean;
  /** desktop-live-chat-enabled, which the CLI's chat send and interrupt gate on (routes/cliChats.ts). */
  liveChat: boolean;
  /** desktop-thread-sessions-enabled, which the CLI's chat/threads gates on: a thread in a project's own checkout gets its own web session. */
  threadSessions: boolean;
  /** desktop-mac-threads-enabled, which the CLI's /desktop/devices routes gate on: the desktop copies its Mac-only threads. */
  macThreads: boolean;
  /**
   * chat-agents-panel-enabled, which the web's sidebar gates on: the desktop hides a session's
   * ask and spawn threads from its thread list, as the web's sidebar does. (`termag launch`, #2333, reads the same flag
   * on the server.)
   */
  agentsPanel: boolean;
  /**
   * chat-context-breakdown-enabled, which the web's context ring gates on: the desktop's ring asks its thread's
   * box for Claude's context breakdown (termag-desktop's termag.contextBreakdown) only while this is on.
   */
  contextBreakdown: boolean;
  /** user-projects-enabled, which /api/cli/v1/user-projects gates on: the desktop starts work from a termag project. */
  userProjects: boolean;
  /**
   * project-files-enabled, with user-projects-enabled (services/projectFiles.ts projectFilesEnabled), which
   * /api/cli/v1/user-projects/:id/files and /me/my-files gate on: the desktop's Files say Project files and My files.
   */
  projectFiles: boolean;
  /**
   * usage-spend-enabled, which /api/cli/v1/usage/spend gates on (routes/cliSpend.ts, as GET /api/usage/spend):
   * the desktop shows the person's own spend, month to date and today (D1–D2).
   */
  usageSpend: boolean;
  /**
   * session-spend-enabled, which the per-workstream spend gates on (T6): the desktop
   * shows a thread's own figure (D3), read at GET /api/cli/v1/usage/spend/sessions (routes/cliSpend.ts).
   */
  sessionSpend: boolean;
}

/** chat-agents-panel-enabled (backend/src/flags.ts). */
export const AGENTS_PANEL_FLAG = 'chat-agents-panel-enabled';
/** chat-context-breakdown-enabled (backend/src/flags.ts). */
export const CONTEXT_BREAKDOWN_FLAG = 'chat-context-breakdown-enabled';
/** session-spend-enabled (backend/src/flags.ts). */
export const SESSION_SPEND_FLAG = 'session-spend-enabled';

const OFF: CliFeatures = {
  automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false,
  usageSpend: false, sessionSpend: false,
};

export async function cliFeaturesFor(user: CliUser): Promise<CliFeatures> {
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  if (!row) return OFF;
  const [automations, liveChat, threadSessions, macThreads, agentsPanel, contextBreakdown, userProjects, projectFiles, usageSpend, sessionSpend] = await Promise.all([
    boolVariation(AUTOMATIONS_FLAG, row, false),
    desktopLiveChatEnabled(row),
    desktopThreadSessionsEnabled(row),
    desktopMacThreadsEnabled(row),
    boolVariation(AGENTS_PANEL_FLAG, row, false),
    boolVariation(CONTEXT_BREAKDOWN_FLAG, row, false),
    userProjectsEnabled(row),
    projectFilesEnabled(row),
    boolVariation(USAGE_SPEND_FLAG, row, false),
    boolVariation(SESSION_SPEND_FLAG, row, false),
  ]);
  return { automations, liveChat, threadSessions, macThreads, agentsPanel, contextBreakdown, userProjects, projectFiles, usageSpend, sessionSpend };
}
