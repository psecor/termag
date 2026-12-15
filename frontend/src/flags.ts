import { useSyncExternalStore } from 'react';

// Feature flags, configured by the deployment.
//
// The backend serves the values set in TERMAG_FLAGS (backend/src/services/
// featureFlags.ts) at GET /api/flags, and FeatureFlagsProvider loads them
// before rendering anything that reads a flag. Every read names a fallback, so
// with nothing configured the app runs on the fallbacks below. Each key must
// also be listed, with the same fallback, in backend/src/flags.ts
// (backend/src/flags.test.ts checks it).
// Entries are in alphabetical order by flag key (the value, so the order is the
// backend's): insert a new flag where it sorts, not at the end.
export const FLAGS = {
  // Agent handoff: "Hand off…" in the project and
  // workstream menus and on the context card. Defaults off; the backend
  // refuses a handoff while the same flag is off for the owner and box.
  agentHandoff: 'agent-handoff-enabled',
  // Agent processes: the one flag for all of it.
  // Defaults off; the backend gates the same flag for the owner and box.
  // Nothing in the browser reads it yet.
  agentProcesses: 'agent-processes-enabled',
  // What's new uses this for Vercel ask models. Launch authorization uses the target box.
  askModelChoice: 'ask-model-choice-enabled',
  // Automation alerts ("Alerts and the outbound
  // webhook"): the keyword, target and health-alert fields in an
  // automation's Run settings. Defaults off; the backend refuses a keyword,
  // a non-DM target or a webhook on the same flag for the owner and box.
  automationAlerts: 'automation-alerts-enabled',
  // Incoming webhooks: read here only by What's new,
  // whose entry shows while it is on. The page's Add and
  // Rotate follow what the automation's API says (`incomingWebhooks`), the
  // flag for its owner and box, which the browser's user-only read cannot give.
  // The backend refuses the receiver, add, rotate and create-with-webhook on it.
  automationIncomingWebhooks: 'automation-incoming-webhooks-enabled',
  // Automations: New automation (Shift on New project,
  // the split button, the ⌘K action), the /automations pages and the
  // automation rows' subtitles. Defaults off; the backend refuses create,
  // PATCH and Run now on the same flag for the owner and box.
  automations: 'automations-enabled',
  // The automations rework: here, the
  // sidebar's Automations, findable whatever the filters, each automation's
  // latest run under its card and the older ones folded. Defaults off; the
  // server reads the same flag for Run now and a message to a live run.
  automationsRework: 'automations-rework-enabled',
  // Read here only by What's new, whose entry about the
  // shared Bazel cache on boxes shows while it is on;
  // delivering the cache block to a box is the server's.
  boxBazelCache: 'box-bazel-cache-enabled',
  // Runs on: Auto in New session: Auto as the default
  // box with its reason, Send on a parked box, and the Settings default.
  // Defaults off. The backend answers GET /api/boxes/placement with 404 and
  // refuses a parked box's create on the same flag.
  boxPlacement: 'box-placement-enabled',
  // New project shares: the Share item's invite form and accepting an invite.
  // Defaults off. The backend refuses invite and accept on the same flag
  // (services/boxSharingFlag.ts); existing shares, revoke, leave and decline
  // are never behind it.
  boxSharing: 'box-sharing-enabled',
  // An action on a parked box of your own wakes it instead of waiting for it (the RFC "Don't make people wait on a
  // box"). In the browser: the phone's New project lists your parked boxes and creates on them. Defaults off;
  // the server holds its own wakes (a Review start, routes/review.ts) on the same flag.
  boxWakeOnAction: 'box-wake-on-action-enabled',
  // The lifetime the share dialog preselects.
  previewShareTtlHours: 'browser-pane-preview-share-ttl-hours',
  // The agents a session starts (asks, spawned sessions) out of the sidebar and into its
  // context card. Off, the sidebar nests them under their session.
  chatAgentsPanel: 'chat-agents-panel-enabled',
  // Codex on OpenAI's GPT models in the chat's model picker.
  // The server decides (GET /api/providers/models lists codex-chat, a send that picks Codex
  // is refused off); this only shows the picker's GPT section and its What's new entry.
  chatCodex: 'chat-codex-enabled',
  // New chat's native vertical textarea resize grip. Defaults off.
  chatComposerResize: 'chat-composer-resize-enabled',
  // Tips above the chat composer: the card, its Snooze and Dismiss. The server
  // decides (/api/composer-tips answers 403 off); this only shows the card.
  chatComposerTips: 'chat-composer-tips-enabled',
  // Claude's context breakdown in the ring after every reply: the hint before the first, and What's new.
  chatContextBreakdown: 'chat-context-breakdown-enabled',
  // Any other file attached to a chat message, kept on the chat's box and named
  // in the message (Other files). The server
  // decides (POST …/chat/files, GET …/chat fileInput); this only hides the upload.
  chatFileAttachments: 'chat-file-attachments-enabled',
  // Generative UI in the SDK chat: a
  // reply's ```spec fence, a json-render spec over a fixed LaunchPad catalog,
  // is drawn as UI. Defaults off; off, the fence is a code block. The server
  // reads it too, for the sender of a message: on, the turn gets the catalog's
  // system prompt (backend services/chatGenUi.ts).
  chatGenerativeUi: 'chat-generative-ui-enabled',
  // Hand off… in the context ring's popover and the session's ⋯ menu: the agent writes a handoff, then the
  // chat starts fresh from it. The server decides too (POST …/chat/handoff); this shows the buttons and the dialog.
  chatHandoffUi: 'chat-handoff-ui-enabled',
  // Multiplayer chat: invite people into a chat, their names on
  // their messages, who's here and typing, and People with Can approve and Remove. The server
  // gates every route on the chat owner's read; the browser only hides.
  chatMultiplayer: 'chat-multiplayer-enabled',
  // The agents an agent runs, nested under it (
  // "Nested agents"): a subagent's or an ask's own subagents and asks under its
  // row in a chat's drawer and context card, and an agent's Claude subagents
  // under it in Files, read when its row is expanded; and Archive in Files
  // ("Archived in Files"). Defaults off; off, both are flat and Files offers no
  // archive. The backend's only part is the archive route, which it doesn't gate.
  chatNestedAgents: 'chat-nested-agents-enabled',
  // Managed Self-hosted chat access. The server decides (the picker's models and every
  // turn); the browser reads it only for its What's new entry, which shows once a person has the flag on.
  chatSelfhost: 'chat-selfhost-enabled',
  // A session dragged from the sidebar into a composer goes into the message as a
  // reference to it, with the `termag ask` that messages it.
  // Defaults off; off, a drag carries
  // no reference. No server side: an ask checks itself.
  chatSessionReferences: 'chat-session-references-enabled',
  chatSidebarRecentOrder: 'chat-sidebar-recent-order-enabled',
  // Subagents in the SDK chat: an Agent call is a
  // row that opens the subagent's transcript in the side panel's agent tab,
  // under the chrome refresh. Defaults off; off, the call is a tool card. The
  // backend reads it too, for GET …/chat/subagents/:agentId.
  chatSubagents: 'chat-subagents-enabled',
  // "Your turn" notifications in the simple UI:
  // the sidebar's Notify toggle and the open tab's notifications. Defaults
  // off; the backend sends no push while the same flag is off for a person.
  chatTurnNotifications: 'chat-turn-notifications-enabled',
  // New session as a worktree of a project already on the chosen box
  // (pages/chat/CheckoutPicker.tsx): the drawer's checkout choice. Defaults
  // off, and off there is no such choice; the backend drops a create body's
  // `fetch` while the same flag is off for the caller.
  chatWorktreeSessions: 'chat-worktree-sessions-enabled',
  // Read here only by What's new: the entry about reading a chat from the CLI shows while it is on.
  // The orchestrator reads it for the CLI's chat read routes (backend routes/cliChatRead.ts, services/cliChatReadFlag.ts).
  cliChatRead: 'cli-chat-read-enabled',
  // Read here only by What's new, whose entry about space memory in native Codex panes
  //  shows while it is on; the orchestrator reads it for each Codex
  // pane start (backend services/codexPaneMemory.ts).
  codexPaneSpaceMemory: 'codex-pane-space-memory-enabled',
  // Comment notifications: the bell in the sidebar head and its inbox, a page's
  // items marked read while it's open, and the Inbox row in Settings › Notifications. The server decides: off, every
  // /api/notifications route is a 404 and no rows are written.
  commentNotifications: 'comment-notifications-enabled',
  // Read here only by What's new: its entry about the Cursor estimate beside the spend summary
  // shows while it is on. The orchestrator decides whether GET /api/usage/spend carries `cursorEstimate`
  // (backend routes/usageSpend.ts), and the summary shows the line whenever the field is there.
  cursorSpendEstimate: 'cursor-spend-estimate-enabled',
  // Theme of the day (docs/daily-theme.md): the option in Settings →
  // Appearance, and whether today's dated reskin loads for a person who turned
  // it on (theme/daily/DailyThemeLayer.tsx). Defaults off; a saved choice is kept.
  dailyTheme: 'daily-theme-enabled',
  demoVoice: 'demo-voice-enabled',
  // Kill switch for environment selection in the UI:
  // the Environment pickers in New project and New session, the Environments
  // links and menu item, and the Environments pages (hooks/useEnvironments.ts
  // useEnvironmentSelection). Defaults on, so the UI is unchanged when the flag
  // (or the flag source itself) is absent. Browser only: the API keeps taking
  // `environment`, and the CLI's --environment is not behind it.
  environmentSelection: 'environment-selection-enabled',
  // Read here only by What's new, whose entry about the
  // prebuilt Go CLI on laptops shows while it is on; the opt-in itself is the
  // server's (GET /api/cli/v1/cli-go/laptop) and install.sh's.
  laptopCliGo: 'laptop-cli-go-enabled',
  // Light mode: the Dark / Light picker in Settings → Appearance. Defaults off
  // until the light colour values land; a palette already saved still applies.
  lightMode: 'light-mode-enabled',
  // The phone's conversation reads a pane Claude's transcript: Load earlier draws its older turns as the desktop pane chat does,
  // the start of a reply longer than the screen included. Defaults off; off,
  // Load earlier shows the pane's output log as before.
  mobilePaneTranscript: 'mobile-pane-transcript-enabled',
  // Multi-repo projects: Add another repository
  // in the New project dialog, and a multi-select in the simplified UI's repository
  // picker. Defaults off; the backend refuses `repos` on a create while the
  // same flag is off for the user.
  multiRepo: 'multi-repo-projects-enabled',
  // The notice banner: its content, a JSON
  // value, parsed by notice/notice.ts; {} or null is no banner. Browser only.
  noticeBanner: 'notice-banner',
  // The MCP servers step in both first-run wizards ("The
  // MCP servers step" and "The refresh"), shown only while the catalog offers a
  // server too. Defaults off.
  onboardingMcpStep: 'onboarding-mcp-step-enabled',
  // The redrawn first run. Defaults off.
  // The sign-in page has no user to evaluate it for, so it follows what this
  // browser last saw (onboarding/refreshHint.ts).
  onboardingRefresh: 'onboarding-refresh-enabled',
  // Page comments: an HTML file in a space runs its
  // own scripts in the two sandboxed frames of pageComments/frameProtocol.ts,
  // with the comment layer. Off, it shows as before, sandbox="" and no
  // script. The backend's comment routes read the same flag.
  pageComments: 'page-comments-enabled',
  // Sending page comment threads to an agent session, on top of pageComments.
  pageCommentsSend: 'page-comments-send-enabled',
  // Several review panes per workstream: the Review
  // dialog's add / restart wording and the PR overlay's. Defaults off; the
  // backend reads the same flag to pick a pane, off replacing the first.
  parallelReviews: 'parallel-reviews-enabled',
  // Review groups in the PR overlay: the
  // card at the top of Needs you and Needs my review, and Add to group on a PR.
  // Defaults off; GET /api/prs serves stored groups regardless.
  // PR receipts: what a PR cost, on its page's header, for its author.
  // Defaults off; the receipt routes answer 404 pr_receipts_disabled while the flag is off for the caller.
  prReceipts: 'pr-receipts-enabled',
  // Preview links: the publish dialog and the
  // links list. Defaults off; every publish route answers 404 while the same
  // flag is off for the project's owner and box.
  previewLinks: 'preview-links-enabled',
  // Preview links' `people` and `link` audiences in the publish dialog.
  // Defaults off; the backend refuses them with 403 audience_disabled.
  previewLinksLinkAudience: 'preview-links-link-audience-enabled',
  // Project files and My files (part B): the side panel's
  // Files as Project files | My files with Move between them and Other spaces, Settings → My files, the
  // project menu's Use an existing space for files… and Slack channels…, and no space pill on New session.
  // Needs user-projects-enabled too. Defaults off; the server's routes answer project_files_disabled while it's off.
  projectFiles: 'project-files-enabled',
  projectIconEmoji: 'project-icon-emoji-enabled',
  // Session follow: read only by its What's new entry; the Following chip asks
  // GET /api/follows, which answers 404 while the flag is off.
  sessionFollow: 'session-follow-enabled',
  // Per-chat spend: the ledger's figure on
  // session rows and chat headers, read first in T11. Defaults off; GET
  // /api/usage/spend/sessions answers 404 session_spend_disabled while the
  // same flag is off for the user.
  sessionSpend: 'session-spend-enabled',
  // The redesigned Settings page: the rail of
  // sections, search, keys and a URL per section. Read once, in Settings.tsx.
  // Defaults off, and off today's page is unchanged. Browser only.
  settingsRedesign: 'settings-redesign-enabled',
  settingsSpaces: 'settings-spaces-enabled',
  // Automations in the simple UI (pages/chat/automations/):
  // an Automations button beside New session, the list at /chat/automations
  // and an automation's page with its run history, Run now, Pause/Enable,
  // Resume and Archive. Shown only with automations-enabled too. Defaults off.
  // Client only: the API keeps gating on automations-enabled.
  simpleUiAutomations: 'simple-ui-automations-enabled',
  // The simple UI's chrome refresh: its
  // sidebar, header and side panel on LaunchPad's components, in termag's
  // colours. Read once, in ChatApp, which scopes it to .chat-root and hands it
  // down as useChatChrome().refresh. Defaults off, and off the simple UI is
  // unchanged. Client only: it is how the chrome looks, not what anyone may do.
  chatChromeRefresh: 'simple-ui-chrome-refresh-enabled',
  // Decision review in the simple UI: a PR's
  // Decisions tab and the project-wide list. Defaults off; the server gates
  // the decisions routes too, and the chrome refresh must also be on.
  simpleUiDecisions: 'simple-ui-decisions-enabled',
  // In-flight changes on the context card:
  // the files the session's agent has changed and not pushed or committed yet,
  // read from its box. Defaults off; the backend refuses the read (404) while
  // the same flag is off for the user.
  inflightChanges: 'simple-ui-inflight-changes-enabled',
  // Review with Claude opens a chat: a review
  // session as claude-chat, opened at once on the review-start page, instead
  // of the lab's review pane. Defaults off: Claude reviews in a pane.
  reviewChat: 'simple-ui-review-chat-enabled',
  // Review on a PR whose repository none of your projects has
  // (chat/reviewClone.ts): it clones the repository
  // into a new project on one of your boxes, then starts the review there.
  // Defaults off: the button is disabled and says why. Browser only.
  reviewClone: 'simple-ui-review-clone-enabled',
  // PR reviews in the simple UI: the sidebar's
  // Reviews section, /chat/reviews, a PR's page, agent reviews and review
  // sessions, the review card, posting and the follow-up round. Defaults off.
  simpleUiReviews: 'simple-ui-reviews-enabled',
  // Share to Slack: the project and workstream
  // menus' "Share to Slack…" item. Defaults off; the backend's /api/collab
  // routes refuse while the same flag is off for the user.
  slackCollab: 'slack-collab-enabled',
  // Slack profile photos: PersonAvatar draws a person's
  // photo from GET /api/users/:id/photo over their initials. Defaults off; the
  // route answers 404 slack_photos_disabled while the same flag is off, and off
  // here no avatar asks for a photo.
  slackPhotos: 'slack-photos-enabled',
  // Space channels: linking Slack channels to a
  // space from termag (the space dialog, M6). Defaults off; the backend's
  // /spaces/:space/slack routes answer 404 space_channels_off while the same
  // flag is off for the caller. Off, the space menu has no Slack channels item
  // (pages/chat/SpaceSlackDialog.tsx).
  spaceChannels: 'space-channels-enabled',
  // Space dashboards: in the space file view, a
  // *.ui.json or *.ui.jsonl file is drawn as a dashboard, view-only, from the
  // chat's generative UI catalog. Markdown files are not affected. Browser-only,
  // no route. Defaults off; off, they show as code, as before.
  spaceDashboards: 'space-dashboards-enabled',
  // Start in Lab: a person's setting in
  // Settings, Lab. The server decides: /auth/me carries startInLab only while
  // the flag is on, and the setting and the landing redirect read that. The
  // browser reads the flag itself only for its What's new entry.
  startInLab: 'start-in-lab-enabled',
  // Terminal tabs: the + / ✕ tab list beside the ctrl
  // pane's tab in the workspace. Defaults off; the backend refuses the add on
  // the same flag (routes/terminalSlots.ts), and the tab list is hidden.
  terminalTabs: 'terminal-tabs-enabled',
  // Thanksgiving: the "Thanksgiving turkeys" option in Settings → Appearance,
  // and whether the starfield honours it. Defaults off; a saved choice is kept.
  thanksgivingTurkeys: 'thanksgiving-turkeys-enabled',
  // Try early: the tab in What's new where people switch
  // in-flight features on or off for themselves. Defaults off; the backend
  // answers /api/try-early with 404 try_early_disabled on the same flag.
  tryEarly: 'try-early-enabled',
  // Spend pace: Settings › Usage, and the sidebar widget
  // in its own PR. Defaults off; GET /api/usage/pace answers 404 while the same
  // flag is off for the user.
  usagePace: 'usage-pace-enabled',
  // User spend: the ledger's own spend, read
  // first by the Chat widget headline (T8). Defaults off; GET /api/usage/spend
  // answers 404 usage_spend_disabled while the same flag is off for the user.
  usageSpend: 'usage-spend-enabled',
  // The project record: New session
  // starts from a project, not a repository,
  // and the chat sidebar groups by project and opens on Projects, with no Group
  // by Space. Defaults off; off,
  // New session is the repository picker and the sidebar is milestone 3's. The
  // backend answers /api/user-projects with 404 user_projects_disabled on the same flag.
  userProjects: 'user-projects-enabled',
  // What's new uses this for Vercel asks and automations. Their pickers use the server's catalog.
  vercelGateway: 'vercel-gateway-enabled',
  // What's new: the button in termag's sidebar foot and
  // lab's sidebar head, and the dialog it opens. Defaults off. Client only:
  // the entries are bundled with the frontend, and nothing on the server reads it.
  whatsNew: 'whats-new-enabled',
} as const;
// The values GET /api/flags served (FeatureFlagsProvider loads them before
// the app renders), and whoever reads them: a Try early switch loads them again
// (whatsNew/useTryEarly.tsx), and every useFlag re-renders with the new ones.
let flagValues: Record<string, unknown> = {};
let version = 0;
const listeners = new Set<() => void>();

export function setFlagValues(values: Record<string, unknown> | undefined): void {
  flagValues = values ?? {};
  version++;
  listeners.forEach(l => l());
}

/** Tests and the e2e stack: serve these values (undefined clears them). The same as setFlagValues. */
export function setFlagOverrides(overrides: Record<string, unknown> | undefined): void {
  setFlagValues(overrides);
}

/** Whether any flag value is set at all (none means every read is its fallback). */
export function hasFlagOverrides(): boolean {
  return Object.keys(flagValues).length > 0;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => { listeners.delete(onChange); };
}
const readVersion = () => version;

// Read a flag with a typed fallback. `key` is a FLAGS value, so an unlisted
// key does not compile.
export type FlagKey = (typeof FLAGS)[keyof typeof FLAGS];

export function useFlag<T>(key: FlagKey, fallback: T): T {
  useSyncExternalStore(subscribe, readVersion, readVersion);
  const value = flagValues[key];
  return (value === undefined ? fallback : value) as T;
}

/**
 * Which of `keys` are on, for a list only known at run time: the flags What's
 * new entries name (whatsNew/). Each is an on/off flag that falls back off,
 * so a missing one is off, as useFlag(key, false) would read it.
 */
export function useOnFlags(keys: readonly FlagKey[]): ReadonlySet<FlagKey> {
  useSyncExternalStore(subscribe, readVersion, readVersion);
  return new Set(keys.filter(key => flagValues[key] === true));
}
