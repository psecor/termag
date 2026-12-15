import { Prisma, User } from '@prisma/client';

// Augment Passport's Express.User to be our Prisma User
declare global {
  namespace Express {
    interface User {
      id: string;
      googleId: string;
      googleEmail: string;
      unixUsername: string;
      displayName: string;
      defaultAgentProvider: string;
      claudeGatewayEnabled: boolean;
      dotfilesRepoUrl: string | null;
      theme: Prisma.JsonValue;
      slackUserId: string | null;
      slackPhotoUrl: string | null;
      slackPhotoAt: Date | null;
      discordUserId: string | null;
      createdAt: Date;
      role: string;
      adminSource: string | null;
      lastSeenAt: Date | null;
      suspendedAt: Date | null;
      suspendedReason: string | null;
      suspendedBy: string | null;
      purgeStartedAt: Date | null;
      lastOktaSignInAt: Date | null;
      /** First-run wizard finished or skipped; null = never. */
      onboardedAt: Date | null;
      // termag (`simple`) or Lab (`full`), under onboarding-refresh-enabled; null: not chosen.
      uiMode: string | null;
      /** When Lab's toast recommending termag's chat was answered; null: not yet. */
      chatNudgeDismissedAt: Date | null;
      /** New sessions' default box, reuse-first or fresh-first, under box-placement-enabled; null: the org default. */
      boxPlacement: string | null;
      /** What Enter does in the chat composer while the agent works, steer or queue; null: steer. */
      chatSendMode: string | null;
      /** Primary Qwen sampling temperature. Null uses the demo voice default. */
      demoVoiceTemperature: number | null;
      demoVoiceTemperatureRevision: number;
      /** Idle compaction (Settings, Chat), under chat-idle-compaction-enabled; null: chat-idle-compaction-default. */
      idleCompaction: boolean | null;
      /** Start in Lab (Settings, Lab), under start-in-lab-enabled: the bare address opens Lab; null: the chat. */
      startInLab: boolean | null;
      /** The IANA zone this person's clients last reported; working time banks by its days. Null: the orchestrator's. */
      timeZone: string | null;
      /** The last "Claude Cloud N" handed to this owner. */
      claudeSessionSeq: number;
      /** Daily briefing schedule, read through services/briefing/schedule.ts ({} = off). */
      briefingSchedule: Prisma.JsonValue;
      /** Where orphaned spawns go, {projectId, workstream}; read through services/spawnOrphans.ts. */
      spawnOrphanHome: Prisma.JsonValue;
      /** Phone push replaces this owner's Slack/Discord "needs input" posts. */
      pushMutesChat: boolean;
      /** Notify when a chat this user can see finishes its turn. */
      chatTurnNotify: boolean;
      /** Settings > Telemetry: chat session titles go to termag's telemetry (services/sessionTitleEvent.ts). */
      telemetryTitles: boolean;
      /** Settings > Box notices: DMs before and after termag stops a box on its own (services/boxIdleNotices.ts). */
      boxIdleNotify: boolean;
      /** Settings > Notifications, comments on your pages: the inbox, the browser, a Slack DM. */
      commentNotifyInbox: boolean;
      commentNotifyBrowser: boolean;
      commentNotifySlack: boolean;
      /** Try early: the opt-in flags they switched on, and off, for themselves. */
      earlyAccess: string[];
      earlyAccessOff: string[];
      /** Their My files space, under project-files-enabled (services/projectFiles.ts); null until it's made or chosen. */
      myFilesSpaceId: string | null;
      /** Settings > My files: My files is granted to the boxes they own (services/projectFiles.ts). */
      myFilesOnBoxes: boolean;
    }

    interface Request {
      // Set by requireAuthOrAgentToken from the bearer token's instance.
      // Undefined for cookie sessions and for loopback status writes.
      agentInstanceId?: string | null;
    }
  }
}

// Augment express-session with our user
declare module 'express-session' {
  interface SessionData {
    userId: string;
  }
}

export interface AgentStatus {
  status: 'working' | 'waiting' | 'idle' | 'not_running';
  updatedAt: Date;
  message?: string;
  source?: string;
  waitingReason?: 'approval' | 'user_input' | 'unknown' | null;
  activityScore?: number;
  tokenBurst?: number;
  activeTurn?: boolean;
  threadId?: string;
  /** Arbitrary metadata from tmux poller (e.g. cursor's model, context %, files edited) */
  pollerMeta?: Record<string, any>;
  /** Total input tokens in the active conversation (for context size warning) */
  contextTokens?: number;
  /** Rate limit message if the session has hit a usage cap (e.g. "resets 3:45pm") */
  rateLimited?: string | null;
  /**
   * When the session last came to rest: entered idle or not_running from
   * working or waiting. Carried unchanged by every other write, so the
   * sidebar can mark a workstream that stopped since its owner last looked.
   * `updatedAt` can't serve: meta writes bump it.
   */
  stoppedAt?: Date | null;
  /**
   * When the session last had activity by its status: a write while it is,
   * or was, `working` (a turn starting, running or ending), never a park or a
   * stop from idle or waiting. The live counterpart of
   * Workstream.lastActivityAt (services/sessionActivity.ts), so a
   * browser sees it with each status frame, not only when it next reads the
   * project list. Carried unchanged by every other write. Not persisted: a
   * hydrated entry has none until its next turn, and the column covers it.
   */
  activeAt?: Date | null;
  /**
   * When `status` last changed to its current value. Carried unchanged by
   * every write that keeps the status (meta writes, a repeated setStatus), so
   * the `agent.status.changed` event's previousStatusSeconds is the status's
   * duration, not the time since the last write. Not persisted: a hydrated
   * working entry gets the span's start, anything else falls back to
   * `updatedAt`.
   */
  statusSince?: Date;
  /**
   * The agent just reached a natural "shrink the context" point (opened or
   * merged a PR), reported by the PostToolUse hook. Cleared on dismiss, when
   * the context reading resets (/clear or /compact happened), or after a TTL.
   */
  milestone?: SessionMilestone | null;
  /**
   * A review pane's live state, written by the review sweep
   * (services/reviewSweep.ts) onto the AGENT session's status and pushed
   * over /ws/status like `milestone`. Not persisted (session_statuses
   * carries no column); reconstructable from tmux, so a restart rediscovers
   * it. Docs/review-ring.md.
   */
  review?: SessionReview | null;
  /**
   * Every review pane of the workstream, slot order,
   * each with its `session` and `slot`; written by the sweep beside `review`,
   * which stays slot 1's for the clients that know one pane (phone, TUI, MCP).
   * Null or absent: none (or a backend before parallel reviews).
   */
  reviews?: SessionReview[] | null;
  /**
   * An open (or just finished) handoff of this agent pane, written by the
   * handoff route and sweep and pushed over
   * /ws/status like `review`. Not persisted: the agent_handoffs row is.
   */
  handoff?: SessionHandoff | null;
  /** Box that owns this entry. Null is the orchestrator (loopback writers). */
  instanceId?: string | null;
}

export interface SessionReview {
  /** Last state classifyReviewPane read off the review pane. */
  state: 'reviewing' | 'waiting' | 'done' | 'exited';
  /** The PR under review; null when even the launch echo could not recover it. */
  pr: number | null;
  /** The PR link, stripped for shared viewers by the push path. */
  url: string | null;
  /** The review tool's provider id (services/reviewers.ts); absent from backends before the picker = Devin. */
  reviewer?: string;
  /** When the state last changed (the probe that produced this state). */
  at: Date;
  /** When a probe last moved INTO done (null = never seen done). */
  doneAt: Date | null;
  /** When the viewer focused the review terminal while the review was done. */
  seenAt: Date | null;
  /** The review pane's tmux session and slot (1 = the `review` role's own name); absent from a backend before parallel reviews. */
  session?: string;
  slot?: number;
}

export interface SessionHandoff {
  id: string;
  state: 'requested' | 'writing' | 'written' | 'resetting' | 'done' | 'failed' | 'aborted';
  mode: 'clear' | 'compact' | 'restart';
  /** restart only: the provider being started, when it differs. */
  toProvider: string | null;
  /** Why it failed or was aborted, or why the asked-for mode fell back. */
  reason: string | null;
  at: Date;
}

export interface SessionMilestone {
  kind: 'pr_created' | 'pr_merged';
  url: string | null;
  at: Date;
  /** Context reading at (and refreshed while) the milestone is pending; see services/milestone.ts. */
  contextTokens: number | null;
}

// Keyed by statusKey(instanceId, session), not the tmux name alone.
export type StatusMap = Map<string, AgentStatus>;

// Chrome CDP tab shape
export interface ChromeTab {
  url: string;
  title: string;
  favIcon?: string;
  windowId?: number;
}

export interface ChromeWindow {
  windowId: number;
  tabs: ChromeTab[];
}
