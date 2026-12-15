'use strict';
// The capabilities the hello announces, in the order sendHello sends them
// (agent.js). The capability constants are read from the same modules
// agent.js's spread did, and what only the running agent knows arrives in
// `state` — installed units, Chromium found, the platform — so this stays
// free of side effects and the orchestrator's canary test
// (backend/src/services/agentHello.test.ts) can call it at its fullest.
// That pin went stale twice as a hand-copied list while the real one grew
// past the orchestrator's bound; deriving it makes the next growth fail a
// test instead of cutting a capability silently.

const credentials = require('./credentials');
const tmuxArgs = require('./tmux-args');
const codexPane = require('./codex-pane');
const paneHistory = require('./pane-history');
const boxUpdate = require('./box-update');
const toolUpdate = require('./tool-update');
const askRun = require('./ask-run');
const askChat = require('./ask-chat');
const projectClone = require('./project-clone');
const workspace = require('./workspace');
const environmentRun = require('./environment-run');
const environmentPrepare = require('./environment-prepare');
const hostSample = require('./host-sample');
const unsavedWork = require('./unsaved-work');
const gitChanges = require('./git-changes');
const paneSubagents = require('./pane-subagents');
const conversationMove = require('./conversation-move');
const diskGrow = require('./disk-grow');
const softwareInventory = require('./software-inventory');
const briefing = require('./briefing-digest');
const chatRunner = require('./chat-runner');
const chatFiles = require('./chat-files');
const claudeLogin = require('./claude-login');
const gitWorktreePr = require('./git-worktree-pr');
const worktreeFetch = require('./worktree-fetch');
const readImage = require('./read-image');
const spaceMemory = require('./space-memory');
const codexPaneMemory = require('./codex-pane-memory');
const spaceSyncRpc = require('./space-sync');
const claudeTrust = require('./claude-trust');
const browserPane = require('./browser-pane');
const browserGuest = require('./browser-guest');
const t3Bridge = require('./t3-bridge');
const usageScanner = require('./usage-scanner');

/**
 * @param {{
 *   credentialsOn?: boolean,
 *   boxUpdateCapable?: boolean,
 *   toolComponents?: string[],
 *   askRunnerInstalled?: boolean,
 *   askChats?: boolean,
 *   askPushCapable?: boolean,
 *   askModeCapable?: boolean,
 *   projectCloneCapable?: boolean,
 *   warm?: boolean,
 *   isLinux?: boolean,
 *   browserPaneCaps?: string[],
 *   wrapperCapabilities?: string[],
 *   t3Installed?: boolean,
 *   t3Updatable?: boolean,
 *   portForwardCaps?: string[],
 *   chatCapabilities?: string[],
 * }} state
 */
// Every key `state` may carry. agent.js's call is checked against this list
// (hello-capabilities.test.js): a misspelled key would be an absent one, and
// an absent one announces nothing — the port forward was lost that way once,
// before this check, in this very extraction.
const STATE_KEYS = Object.freeze([
  'credentialsOn', 'boxUpdateCapable', 'toolComponents', 'askRunnerInstalled', 'askChats',
  'askPushCapable', 'askModeCapable', 'projectCloneCapable', 'warm', 'isLinux', 'browserPaneCaps',
  'wrapperCapabilities', 't3Installed', 't3Updatable', 'portForwardCaps',
  'chatCapabilities',
]);

function helloCapabilities(state = {}) {
  for (const k of Object.keys(state)) {
    if (!STATE_KEYS.includes(k)) console.warn(`[AGENT] helloCapabilities: unknown state key ${k}; it announces nothing`);
  }
  const {
    credentialsOn = true,
    boxUpdateCapable = false,
    toolComponents = [],
    askRunnerInstalled = false,
    askChats = false,
    askPushCapable = false,
    askModeCapable = false,
    projectCloneCapable = false,
    warm = false,
    isLinux = false,
    browserPaneCaps = [],
    wrapperCapabilities = [],
    t3Installed = false,
    t3Updatable = false,
    portForwardCaps = [],
    chatCapabilities = [],
  } = state;
  return [
    // "credentials": false in the config advertises no credential
    // capability, so the orchestrator never sends credentials-apply/remove:
    // for a second agent on a box whose first agent already owns the box's
    // Claude and GitHub setup.
    ...(credentialsOn ? credentials.CAPABILITIES : []),
    // The tmux capability is announced either way: any agent of this version
    // runs tmux-create's `command`. box-update only where the unit it starts
    // is installed.
    ...tmuxArgs.CAPABILITIES,
    ...codexPane.CAPABILITIES,
    ...paneHistory.CAPABILITIES,
    ...(boxUpdateCapable ? boxUpdate.CAPABILITIES : []),
    ...toolUpdate.capabilities(toolComponents),
    // ask-v1 only where termag-reconcile installed termag-subagent-run.
    ...(askRunnerInstalled ? askRun.CAPABILITIES : []),
    ...(askChats ? askChat.CAPABILITIES : []),
    ...(askPushCapable ? [askRun.PUSH_CAPABILITY] : []),
    // ask-mode-cap-v1: this agent and its runner run a capped ask (a shared
    // environment's project) below bypassPermissions.
    ...(askModeCapable ? [askRun.MODE_CAP_CAPABILITY] : []),
    ...(projectCloneCapable ? projectClone.CAPABILITIES : []),
    ...(projectCloneCapable ? workspace.CAPABILITIES : []),
    ...environmentRun.CAPABILITIES,
    // A pool box's prepare; refused unless this agent is a warm one.
    ...(warm ? environmentPrepare.CAPABILITIES : []),
    ...hostSample.CAPABILITIES,
    ...unsavedWork.CAPABILITIES,
    ...gitChanges.CAPABILITIES,
    ...paneSubagents.CAPABILITIES,
    ...conversationMove.CAPABILITIES,
    ...(isLinux ? diskGrow.CAPABILITIES : []),
    ...softwareInventory.CAPABILITIES,
    // usage-scan-v2: subagent logs on request, the 1-hour split, fileSets; usage-scan-codex-chats:
    // each Codex chat's own CODEX_HOME on request (usage-scanner.js).
    ...usageScanner.CAPABILITIES,
    ...briefing.CAPABILITIES,
    ...chatRunner.CAPABILITIES,
    // The harness-switch capabilities a box with the Claude Codex gateway
    // announces (agent/chat-runner.js claudeCodexCapabilities/fireworksCodexCapabilities).
    ...chatCapabilities,
    'chat-codex-steer-v1',
    'chat-codex-context-v1',
    'agent-trace-context-v1',
    ...chatFiles.CAPABILITIES,
    ...claudeLogin.CAPABILITIES,
    ...gitWorktreePr.CAPABILITIES,
    ...worktreeFetch.CAPABILITIES,
    ...readImage.CAPABILITIES,
    ...spaceMemory.CAPABILITIES,
    ...codexPaneMemory.CAPABILITIES,
    ...spaceSyncRpc.CAPABILITIES,
    ...claudeTrust.CAPABILITIES,
    // The browser pane's, as of now: a Chromium found after start turns
    // these on from the next hello (chromiumProbe in agent.js).
    ...browserPaneCaps,
    // Answered whether or not there is a Chromium: it looks for one.
    browserPane.CHROMIUM_CAPABILITY,
    // Reads Docker and the checkout only, so it needs no guest browser.
    ...browserGuest.CHECK_CAPABILITIES,
    ...wrapperCapabilities,
    ...(t3Installed ? t3Bridge.CAPABILITIES : []),
    ...(t3Installed && t3Updatable ? t3Bridge.UPDATE_CAPABILITIES : []),
    // The port forward and its preview links, last: advertised only where
    // the port guard has /proc/net/tcp to read (Linux).
    ...portForwardCaps,
  ];
}

module.exports = { helloCapabilities, STATE_KEYS };
