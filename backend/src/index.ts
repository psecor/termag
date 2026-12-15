import 'dotenv/config';
// Before anything requires express, pg, undici or the AWS SDK: their
// instrumentations patch them as they load (services/tracing.ts). Second,
// after dotenv, which it reads; tracing.test.ts pins the order.
import './services/tracing';
// Must run before any module constructs a PrismaClient: derives DATABASE_URL
// from platform-injected PG_* variables when it is not set explicitly.
import './config/bootstrap';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import passport from 'passport';
import { join } from 'path';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { parse as parseCookie } from 'querystring';

import { configurePassport, authRouter, albSessionBridge, authMode, upgradeUserId } from './routes/auth';
import { DEMO_VOICE_APPROVAL_PATH, stashPostLoginReturn } from './auth/postLoginReturn';
import { sessionCookieOptions, clearLegacySessionCookie } from './auth/sessionCookie';
import { PREVIEW_SIGN_IN_MAX_MS, signedInWithin } from './auth/signInAge';
import { projectsRouter } from './routes/projects';
import { userProjectsRouter } from './routes/userProjects';
import { prismaCliUserProjects } from './routes/cliUserProjectsPrisma';
import { sessionPinsRouter } from './routes/sessionPins';
import { composerTipsRouter } from './routes/composerTips';
import { tryEarlyRouter } from './routes/tryEarly';
import { webFeedbackRouter } from './routes/webFeedback';
import { chatRouter } from './routes/chat';
import { chatAsksRouter } from './routes/chatAsks';
import { chatAgentsRouter } from './routes/chatAgents';
import { chatPaneSubagentsRouter } from './routes/chatPaneSubagents';
import { chatNoticesRouter } from './routes/chatNotices';
import { chatSessionMessagesRouter } from './routes/chatSessionMessages';
import { CHAT_MESSAGE_BODY_LIMIT } from './services/chatImages';
import { loadSecrets, secretsFor, sessionCookieSecrets, sessionSecrets, startSecretsRefresh, type LoadOptions } from './services/secrets';
import { chatsRouter } from './routes/chats';
import { desktopThreadsRouter } from './routes/desktopThreads';
import { claudeLoginRouter } from './routes/claudeLogin';
import { chatPushRoute, mayReceiveChat, setChatPushCallback, startChatRelay, startChatStatusSweep, stopChatStatusSweep } from './services/chatRunner';
import { startChatTranscriptSync } from './services/chatTranscriptSync';
import { filesLocation, projectFilesEnabledForCaller, recordFilesMoved, recordFilesSaved, startProjectFilesGrants } from './services/projectFiles';
import { prismaSessionMoves } from './services/projectSessionMove';
import { startChatResumeRestores } from './services/chatNewBox';
import { startHeldDelivery } from './services/chatHeld';
import { chatContextFor, deliverHeldMessage, sendAskNotice, sendFollowUpdate } from './routes/chat';
import { startIdleCompaction } from './services/idleCompaction';
import { startChatPrLinks } from './services/chatPrLinks';
import { startAutoFollow } from './services/prFollowAuto';
import { startRunLedgerLinks } from './services/runLedger/store';
import { startPrLiveUpdates } from './services/prLiveUpdates';
import { statusRouter } from './routes/status';
import { browserRouter } from './routes/browser';
import { agentTokensRouter } from './routes/agentTokens';
import { usageRouter } from './routes/usage';
import { usagePaceRouter } from './routes/usagePace';
import { usageSpendRouter } from './routes/usageSpend';
import { noteSeatReading, setSeatSampleStore } from './services/seatReadings';
import { prismaSeatSampleStore } from './services/seatSampleStore';
import { worktimeRouter } from './routes/worktime';
import { createPrismaCliWorktime } from './routes/cliWorktimePrisma';
import { createPrismaCliSpend } from './routes/cliSpendPrisma';
import { prismaCliBoxPlacement } from './routes/cliBoxPlacementPrisma';
import { createPrismaCliSessionSearch } from './routes/cliSessionSearchPrisma';
import { sharingRouter } from './routes/sharing';
import { chatMembersRouter } from './routes/chatMembers';
import { chatFromSummaryRouter } from './routes/chatFromSummary';
import { sessionsRouter } from './routes/sessions';
import { metatermRouter } from './routes/metaterm';
import { visitsRouter } from './routes/visits';
import { agentProcessesRouter } from './routes/agentProcesses';
import { agentProcessPagesService, agentProcessesService } from './services/agentProcesses/processesPrisma';
import { needsYouService, noteNeedsYouReader, startNeedsYouFeed } from './services/agentProcesses/userTasksPrisma';
import { recordInputService, startRecordRouting, stopRecordRouting } from './services/agentProcesses/recordsPrisma';
import { agentProcessRecordsRouter } from './routes/agentProcessRecords';
import { agentProcessDashboards } from './services/agentProcesses/dashboard';
import { startAgentProcessWorker, stopAgentProcessWorker } from './services/agentProcesses/worker';
import { agentStepsService, startAgentStepCompletion, stopAgentStepHeartbeat } from './services/agentProcesses/steps';
import { SHUTDOWN_WORKER_WAIT_MS } from './services/agentProcesses/worker/loop';
import { followsRouter, prismaFollowsStore } from './routes/follows';
import { warpRouter } from './routes/warp';
import { contextRouter } from './routes/context';
import { reviewRouter } from './routes/review';
import { terminalSlotsRouter } from './routes/terminalSlots';
import { instancesRouter } from './routes/instances';
import { boxPlacementRouter } from './routes/boxPlacement';
import { sshKeysRouter } from './routes/sshKeys';
import { warmPoolRouter } from './routes/warmPool';
import { demoVoiceEligibility, demoVoiceEnabled, privateDemoVoiceBox } from './services/demoVoiceAccess';
import { demoVoiceNarrationRouters, demoVoiceSettingsRouter, SETTINGS_VOICE_PATH } from './routes/demoVoice';
import { createDemoVoice, DEFAULT_VOICE_TEMPERATURE } from './services/demoVoice';
import { allowedWsOrigins } from './auth/wsOrigin';
import { apiErrorHandler } from './middleware/errors';
import { jsonCompression } from './middleware/jsonCompression';
import { canonicalPathOnly, refuseNonCanonicalUpgrade } from './middleware/canonicalPath';
import { isAllowedUpgradeOrigin, termagCorsOrigin } from './auth/wsOrigin';
import { workstreamsRouter } from './routes/workstreams';
import { workstreamChangesRouter } from './routes/workstreamChanges';
import { featureFlagsRouter } from './routes/featureFlags';
import { credentialsRouter } from './routes/credentials';
import { mcpClientMetadataHandler, mcpConnectorsRouter } from './routes/mcpConnectors';
import { prismaCliMcpConnectors } from './routes/cliMcpConnectors';
import { githubReposRouter } from './routes/githubRepos';
import { githubAuthzRouter } from './routes/githubAuthz';
import { bindLogTicketSource, githubActionsLogsRouter } from './routes/githubActionsLogs';
import { githubTokenSource } from './services/credentialStore';
import { boxServesLogs, TICKET_ROUTE as GITHUB_ACTIONS_LOG_ROUTE } from './services/githubActionsLogs';
import { claudeAuthzRouter } from './routes/claudeAuthz';
import { fireworksAuthzRouter } from './routes/fireworksAuthz';
import { mcpAuthzRouter } from './routes/mcpAuthz';
import { claudeRunnerRouter } from './routes/claudeRunner';
import { claudeRunnerEventsRouter } from './routes/claudeRunnerEvents';
import { boxUpdatePolicyRouter } from './routes/boxUpdatePolicy';
import { toolUpdateRouter } from './routes/toolUpdate';
import { usersRouter } from './routes/users';
import { isOwnRunnerSessionStatus } from './services/claudeRunnerSpawn';
import { claudeSessionsRouter } from './routes/claudeSessions';
import { setCloudSessionChangeCallback } from './services/claudeSessionEvents';
import { coalesceWorkspaceChanges, setWorkspaceChangeCallback } from './services/workspaceEvents';
import { setBoxResizePush } from './services/boxResize';
import { registerDiskGrowBusyCheck } from './services/boxDiskBusy';
import { installWorkspaceWriteNotifier } from './services/workspaceWrites';
import { startCloudSessionSweeps, stopCloudSessionSweeps } from './services/claudeSessions';
import { getCallerProofConfig } from './services/callerIdentity';
import { providersRouter } from './routes/providers';
import { vercelGatewayRouter } from './routes/vercelGateway';
import { selfhostGatewayRouter } from './routes/selfhostGateway';
import { prsRouter, reloadPipelineForUser } from './routes/prs';
import { prReceiptsRouter } from './routes/prReceipts';
import { decisionsRouter } from './routes/decisions';
import { prismaCommitFacts } from './services/githubCommitFactsPrisma';
import { useCommitFactStore } from './services/prPipelineGithub';
import { prismaCliModels } from './routes/cliModelsPrisma';
import { prismaCliGithubAttachments } from './routes/cliGithubAttachmentsPrisma';
import { pushRouter } from './routes/push';
import { termagVersion } from './services/termagVersion';
import { adminRouter } from './routes/admin';
import { requireAdmin } from './middleware/admin';
import { rateLimit } from './middleware/rateLimit';
import { handleAdminMcp } from './mcp/adminServer';
import { watchMaxCapabilities } from './services/helloCapabilitiesLimit';
import { initFeatureFlags, closeFeatureFlags, numberVariationForContext, onFlagUpdate, onFlagsReady } from './services/featureFlags';
import { jsonVariationForContext, serviceFlagContext } from './services/featureFlags';
import { setProductEventSpansFlag } from './services/productEventSpans';
import { startBazelCacheDelivery } from './services/bazelCacheDelivery';
import { startCliGoDelivery } from './services/cliGoDelivery';
import { backfillBoxEcrPullPolicies, startProvisioningSweep, stopProvisioningSweep } from './services/boxProvisioner';
import { backfillPrivateIps } from './services/boxPrivateIp';
import { bindDirectRequest } from './services/boxSourceBinding';
import { backfillEnvironmentVisibility } from './services/environments';
import { backfillOwnerMembers, spaceManagedBy } from './services/projectMembers';
import { moveChatModelsToWorkflows } from './services/chatModelMove';
import { instanceStatus, startPowerSweep, stopPowerSweep } from './services/boxPower';
import { TERMINAL_BOX_PARKED_CLOSE_CODE, terminalAttachRefusal } from './services/boxPowerPolicy';
import { QUARANTINED } from './services/boxQuarantinePolicy';
import { terminalSessionAccess } from './services/sessionAccess';
import { exactPaneTarget, projectDirFor } from './services/tmux';
import { checkoutNameOf } from './services/checkoutOf';
import { loadSharedScope, sendThroughShare, setShareChangeCallback, shareChangeEpoch, shareChangeFrames, shareChangeTouches, startSharedRefresh, statusRoute, type ScopeHolder } from './services/statusAudience';
import type { AgentStatus } from './types';
import { startWarmPoolReconciler, stopWarmPoolReconciler } from './services/warmPool';
import { startBoxUpdateSweep, stopBoxUpdateSweep } from './services/boxUpdate';
import { startToolAutoUpdateSweep, stopToolAutoUpdateSweep } from './services/toolUpdate/autoRuns';
import { startOrchestratorClaudeSweep, stopOrchestratorClaudeSweep } from './services/toolUpdate/orchestrator';
import { prismaCliAsk, startAskQueue, startAskReplies, startAskSweep, stopAskQueue, stopAskReplies, stopAskSweep } from './services/askService';
import { BRIEFING_RESULT_BODY_LIMIT, briefingsRouter } from './routes/briefings';
import { TEAMS_EXPORT_BODY_LIMIT } from './services/prAnalytics/teamSync';
import { createPrismaCliBriefings } from './routes/cliBriefingsPrisma';
import { prismaCliSessionSpace } from './routes/cliSessionSpace';
import { prismaCliGithubRepos } from './routes/cliGithubRepos';
import { prismaCliGoLaptop } from './routes/cliGoLaptop';
import { prismaCliDotfiles } from './services/cliDotfilesPrisma';
import { createPrismaCliChats, describeCliChatGrant, readCliChatTranscript } from './routes/cliChatsPrisma';
import { prismaCliLaunch } from './routes/cliLaunchPrisma';
import { prismaCliSend } from './routes/cliSendPrisma';
import { SEND_BODY_LIMIT } from './services/sessionMessages';
import { LAUNCH_BODY_LIMIT } from './services/sessionLaunch';
import { createPrismaCliDesktopThreads } from './routes/cliDesktopThreadsPrisma';
import { cliFeaturesFor } from './routes/cliFeatures';
import { automationsRouter } from './routes/automations';
import { environmentsRouter } from './routes/environments';
import { recheckMirrorsForMember } from './services/automations/spaceSync';
import { startAutomationScheduler, stopAutomationScheduler } from './services/automations/scheduler';
import { startAutomationCompletion } from './services/automations/complete';
import { setT3HookCaller, t3HookCallerFor } from './services/automations/t3Hook';
import { startBriefingScheduler, stopBriefingScheduler } from './services/briefing/scheduler';
import { registerBriefingSlackActions } from './services/briefing/slack';
import { registerChatMemberSlackActions } from './services/chatMemberSlack';
import { registerBoxIdleSlackActions } from './services/boxIdleNotices';
import { setLiveTunnels, startLifecycleSweep, stopLifecycleSweep } from './services/boxLifecycle';
import { startHostSampling, stopHostSampling } from './services/hostSamples';
import { startBoxMeter, stopBoxMeter } from './services/boxCost/meter';
import { startBillPull, stopBillPull } from './services/boxCost/bill';
import { startSoftwareCollector, stopSoftwareCollector } from './services/software/collector';
import { clientVersionMiddleware } from './services/software/clients';
import { surfaceMiddleware } from './services/requestSurface';
import { hooksRouter } from './routes/hooks';
import { requireAuth } from './middleware/auth';
import { spaStatic } from './middleware/spaStatic';
import { handleBrowserPaneSocket } from './routes/browserWs';
import { startPrIngester, stopPrIngester } from './services/prAnalytics/ingester';
import { startSegmentTracker, stopSegmentTracker } from './services/segments/tracker';
import { isAdminUser, syncAdminBootstrap } from './services/admin/adminAccess';
import { setStatusActivityCallback, setStatusChangeCallback, getStatus, getAllStatuses, hydrateStatuses, rehydrateStatuses, setStatusTimersSuspended } from './services/status';
import { noteSessionActivity } from './services/sessionActivity';
import { createStatusTakeover } from './services/statusTakeover';
import { milestoneForSharedViewer } from './services/milestone';
import { statusFrame } from './services/statusFrame';
import { startReviewSweep, stopReviewSweep, reviewForSharedViewer } from './services/reviewSweep';
import { startSpawnNudgeSweep, stopSpawnNudgeSweep } from './services/agentSpawnSweep';
import { setAskNoticeChatSender, startAskNoticeSweep, stopAskNoticeSweep } from './services/askNoticeSweep';
import { followEnabledFor, setFollowDelivery, startPrFollowWatch, stopPrFollowWatch } from './services/prFollowWatch';
import { deliverFollowUpdate, setFollowChatSender } from './services/prFollowDeliver';
import { spawnsRouter } from './routes/spawns';
import { handoffsRouter } from './routes/handoffs';
import { startHandoffSweep, stopHandoffSweep } from './services/agentHandoffSweep';
import { collabRouter } from './routes/collab';
import { registerCollabSlackActions } from './slack/collab';
import { startCollabNudgeSweep, stopCollabNudgeSweep } from './services/collabSweep';
import { deploymentEnvironment, initOtel, shutdownOtel } from './services/otel';
import { recordWebSocketRefusal, trackWebSocket, wsKindForPath } from './services/wsMetrics';
import { InflightRegistry } from './services/eventLoop/inflight';
import { registerEventLoopGauges, startEventLoopMonitor } from './services/eventLoop/monitor';
import { startStallStackWatchdog } from './services/eventLoop/stallStack';
import { registerDbPoolGauges } from './services/dbPoolMetrics';
import { registerPoolAcquireMetrics } from './services/dbPoolAcquire';
import { installOperationSpans } from './services/tracing/prismaSpans';
import { defaultWarmupTasks, runStartupWarmup } from './services/startupWarmup';
import { serverSpanMiddleware, setServerSpanAttributes, userSpanAttributes } from './services/tracing/requestSpan';
import { tracingRegistered } from './services/tracing/state';
import { setSweepLeaderProbe } from './services/tracing/spans';
import { registerSpawnGauges } from './services/spawnMetrics';
import { debugLog } from './services/debugLog';
import { parseStatusKey } from './services/statusKey';
import { createSlackApp, startSlackApp, stopSlackApp } from './slack/app';
import { stopAgentRunsForRestart } from './slack/agentSession';
import { createDiscordClient, startDiscordClient, stopDiscordClient } from './discord/app';
import { validateAgentToken, checkAgentToken } from './routes/agentTokens';
import { startSuspendListener } from './services/suspendListener';
import { mountScim } from './routes/scim';
import { prismaScimDeps } from './services/scimUsers';
import { trackUserSocket } from './services/userSockets';
import { recordAgentWsRefusal, agentVersionFromHeaders, TOKEN_REFUSAL_REASONS, type AgentWsRefusal } from './services/agentWsRefusals';
import { acceptsScope } from './services/agentTokenScopes';
import {
  registerAgent, isAgentConnected, isInstanceAgentConnected,
  requestTerminalStream, requestInstanceTerminalStream, TERMINAL_AGENT_GONE, TERMINAL_AGENT_GONE_CLOSE_CODE,
  sendTerminalInput, sendTerminalPasteImage, sendTerminalResize, sendTerminalMouse, closeTerminalStream,
  setAgentRegistryDraining, sendToInstanceAgent, sendForProject, reapplyCapabilityBound } from './services/agentRegistry';
import { leaseConfigFromEnv, newHolder, OrchestratorLease } from './services/orchestratorLease';
import { prismaLeaseStore } from './services/orchestratorLeasePrisma';
import { createDrain, drainRefuses, shutdownClose, DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON, type DrainSocketRole } from './services/orchestratorDrain';
import { isLocalPeer } from './auth/peerAddress';
import { leaderOnly, type LeaderOnly } from './services/leaderOnly';
import { startReconcile } from './services/spaceSlack/reconcile';
import { fakeWorkspaceEnabled } from './services/spaceSlack/fakeWorkspace';
import { spaceSlackLinkDeps } from './services/spaceSlack/runtime';
import { runnerUnitControlFromEnv } from './services/claudeRunnerUnit';
import type { Client as DiscordClient } from 'discord.js';
import { prisma as prismaIndex, getPool } from './db';
import { startTmuxPoller, stopTmuxPoller } from './services/tmuxPoller';
import { holdFramesUntilReady } from './services/socketHandoff';
import { cliApiRouter, cliBearer, cliDevicesRouter, type CliAuth } from './routes/cliApi';
import { cliChatReadApprovalRouter } from './routes/cliChatReadApproval';
import { CliChatGrants } from './services/cliChatGrants';
import { cliAuthorizeRouter } from './routes/cliAuthorize';
import { AuthCodeStore } from './services/cliAuth';
import { cliJwtFromEnv } from './services/cliJwtKms';
import { prismaCliStore } from './services/cliStorePrisma';
import { prismaCliAdminBox } from './services/cliAdminBoxPrisma';
import { prismaCliLifecycle } from './routes/cliLifecyclePrisma';
import { prismaCliAutomations } from './routes/cliAutomationsPrisma';
import { prismaCliSpeech } from './routes/cliSpeechPrisma';
import { prismaCliPreviewShares } from './routes/cliPreviewSharesPrisma';
import { prismaCliPreviewLinks } from './routes/cliPreviewLinksPrisma';
import { previewLinksRouter } from './routes/previewLinks';
import { previewLinkConfirmRouter } from './routes/previewLinkConfirm';
import { defaultConfirmationDeps } from './services/previewLinkConfirmations';
import { defaultPreviewLinkDeps, installPreviewLinkDelivery } from './services/previewLinks';
import { previewLandingRouter } from './routes/previewLanding';
import { previewHostFromEnv, previewLandingFromEnv } from './services/previewHostRuntime';
import { previewRelayServerOptions } from './services/previewRelay';
import { onPreviewSessionsRevoked, previewSessionsRevoked } from './services/previewSessionEvents';
import { startPreviewLinkSweep, stopPreviewLinkSweep } from './services/previewLinkSweep';
import { startArchivedTeamCheckoutSweep, stopArchivedTeamCheckoutSweep } from './routes/userProjectWrites';
import { prismaCliTui } from './routes/cliTuiPrisma';
import { prismaCliPrs } from './routes/cliPrsPrisma';
import { authenticateCliUpgrade, cliWsRoute, refusalResponse, watchCliSocket } from './routes/cliWs';
import {
  cliT3RelayRouter, endUpgrade, handleAgentTunnelUpgrade, handleT3RelayUpgrade, isAgentTunnelPath, rawRefusal, RELAY_REDIAL_CLOSE_CODE, relayServerOptions, t3RelayTarget,
} from './routes/cliT3';
import { createPrismaCliT3 } from './routes/cliT3Prisma';
import { createCliForward, forwardMaxConcurrent, forwardServerOptions, forwardTarget, gitForwardTarget, FORWARD_DRAIN_CLOSE_CODE } from './routes/cliForward';
import { createPrismaForwardBoxes } from './routes/cliForwardPrisma';
import { AgentTunnels, BUSY_TUNNEL_KINDS, tunnelHeartbeat } from './services/agentTunnels';
import { verifyAlbIdentity } from './auth/albOidc';
import { startHumanActivityTracker, stopHumanActivityTracker } from './services/humanActivity';
import { loadUserTimeZones } from './services/userTimeZone';
import { startProjectClone } from './services/projectClone';
import { startProjectEnvironment } from './services/projectEnvironment';
import { startEnvPool } from './services/envPool';
import { startWorkspaceSetup } from './services/workspaceSetup';
import { startChatGate } from './services/chatGate';
import { cliCredentialsRouter } from './routes/cliCredentials';
import { prismaCliCredentials } from './services/cliCredentialsPrisma';
import { startWarpSampler, stopWarpSampler } from './services/warpSampler';
import { startContextSampler, stopContextSampler } from './services/contextSampler';
import { startTokenUsageSampler, stopTokenUsageSampler } from './services/tokenUsageSampler';
import { agentTokenForms, agentWsToken, QUERY_TOKEN_REFUSAL } from './auth/agentWsToken';
import { peerAddress } from './auth/peerAddress';
import { spaceCallerFromCli, spacesRouter } from './routes/spaces';
import { spaceSlackRouter } from './routes/spaceSlack';
import { pageCommentsRouter } from './routes/pageComments';
import { notificationsRouter } from './routes/notifications';
import {
  commentNotificationsEnabledFor, inboxView, notificationSettings, notificationStore, notifyCommentWrite, pageThreadIds,
  publishNotification, readableSpaceFor, saveNotificationSettings, startNotificationFeed, startNotificationSweep, stopNotificationSweep,
} from './services/commentNotifications/notificationsRuntime';
import {
  mayMessageSession, notifyPageCommentChange, pageCommentsEnabledFor, pageCommentsSendEnabledFor, pageCommentStore, pageWriterBox,
  startPageCommentFeed, startSentSettle,
} from './services/pageComments/pageCommentsRuntime';
import { spaceSlackManageDeps, spaceSlackMode } from './services/spaceSlack/manageRuntime';
import { sharedFileApiRouter, spaceFilesRouter } from './routes/spaceFiles';
import { parseAllowedUsers, resolveUnixUsername } from './auth/allowedUsers';
import { previewLinkRouter, previewSharesRouter, defaultPreviewShareRouteDeps, installAutoPreviewShares } from './routes/previewShares';
import { installPreviewShareLinkHooks, startPreviewShareSweep, stopPreviewShareSweep } from './services/previewShareLinks';
import { FILE_LINK_PREFIX, spaceFileLinkPath, spaceFolderPagePath } from './services/spaces/spaceLinks';
import {
  localSpaceStorage, notifySpaceFileChange, prepareLocalSpaceStorage, spaceObjects, spacesSweeper,
  spaceStore, startSpaceFileFeed,
} from './services/spaces/spacesRuntime';
import { spaceStorageRouter } from './routes/spaceStorage';
import { noteMemoryServed } from './services/spaceSlack/memoryServed';
// Registers the space-slack-turn busy check.
import './services/spaceSlack/wakePrisma';
import { SPACE_TURN_CHANNEL, startSpaceTurnRelay } from './services/spaceSlack/relay';
import { listen } from './services/pgListener';
import { onConversationReset } from './slack/session/claims';
import { prismaClearDeps } from './services/spaceSlack/provenancePrisma';
import { clearSpaceSession } from './services/spaceSlack/clear';

// Clear starts a fresh session: on a space thread its box chat is reset, and then its provenance (mixed, the
// memory snapshot) starts over, unless something marked it meanwhile (services/spaceSlack/clear.ts).
onConversationReset((key, landed) => clearSpaceSession(key, prismaClearDeps, landed));

let stopSpaceTurnRelay: (() => void) | null = null;

import { ltsRouter } from './slack/lts';
import { publishHomeView } from './slack/homeView';
import { prismaBugReports } from './services/bugReportsPrisma';
import { prismaFeedback } from './services/feedbackPrisma';
import { getActiveHomeViewers } from './slack/events';

const app = express();
const server = createServer(app);
// The requests on the event loop, for its stall record (services/eventLoop/):
// the server's first request listener, ahead of Express, so it sees every
// request, a preview host's too, without a place in the middleware stack.
const inflightRequests = new InflightRegistry();
server.prependListener('request', inflightRequests.track);
const PgSession = connectPgSimple(session);

const BASE_PATH = process.env.BASE_PATH ?? '';
const PORT = parseInt(process.env.PORT ?? '3040', 10);
// Unset listens on all interfaces. AUTH_MODE=local requires a loopback value.
const BIND_HOST = process.env.BIND_HOST?.trim() || undefined;
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';

// --- Middleware ---
app.set('trust proxy', 1);
// The agents' tunnels: the desktop's t3 relay, the port forward and the preview relay ride them.
const agentTunnels = new AgentTunnels({ send: sendToInstanceAgent });
// A forward opened since the box's last host sample still holds it (the `tunnels` busy check).
// Only port forwards: an open preview tunnel never holds a box up (a background tab
// could, for days); a preview viewer's input counts instead (services/previewLinkActivity.ts).
setLiveTunnels(ids => agentTunnels.boxesWithTunnels(ids, BUSY_TUNNEL_KINDS));
// Preview hosts, <name>.<PREVIEW_LINKS_DOMAIN> (services/previewHost.ts):
// the FIRST middleware, ahead
// of the request surface, CORS, the body parsers, sessions and the ALB bridge.
// nginx's marker (or a Host in the preview domain) takes the request into the
// preview world, which never calls next(): a preview's /termag/api/... is the
// app's path, never termag's (SR3). The upgrade handler below checks first too.
const previewWss = new WebSocketServer(previewRelayServerOptions());
const previewHost = previewHostFromEnv({
  tunnels: agentTunnels, siteBase: `${FRONTEND_URL}${BASE_PATH}`, isServing: () => drain.isServing(), wss: previewWss,
  heartbeat: (ws) => startHeartbeat(ws),
});
// A revoke, a removed viewer or an ended link in this process closes its sockets now.
onPreviewSessionsRevoked((linkId, idHashes) => previewHost.revoked(linkId, idHashes));
app.use(previewHost.dispatch);
// Canonical request paths only (middleware/canonicalPath.ts), ahead of every
// termag route; a preview host's requests were dispatched above and never reach
// one. The gateway checks carry another service's path after their prefix.
app.use(canonicalPathOnly({ exempt: [`${BASE_PATH}/internal/`] }));
// The request's server span, bound to the request before anything can lose
// its context; request attributes are set through it (services/tracing/requestSpan.ts).
app.use(BASE_PATH || '/', serverSpanMiddleware);
// The client a request comes from, the surface feature flags are read for
// (services/requestSurface.ts). It only reads headers, so it goes ahead of
// everything, the bearer-only relay and forward routers below included, and
// again after the session middleware.
app.use(BASE_PATH || '/', surfaceMiddleware);
// Which client build each user runs, and the
// desktop app's client.opened. Ahead of every /api/cli/v1 router, the
// desktop's box relay and forward probe below included, since they finish
// their requests: it only reads headers here and looks up the user (req.user
// or res.locals.cliAuth) when the response finishes, so it needs nothing
// mounted before it.
app.use(`${BASE_PATH}/api/cli/v1/inference/vercel`, vercelGatewayRouter());
app.use(`${BASE_PATH}/api/cli/v1/inference/selfhost`, selfhostGatewayRouter());
app.use(`${BASE_PATH}/api`, clientVersionMiddleware);

// The desktop app's box relay (routes/cliT3.ts):
// ahead of cors and the body parsers, because it hands the t3 client's
// requests, preflights included, to the box untouched. Bearer-only like the
// rest of /api/cli/v1, which is mounted below.
const cliJwt = cliJwtFromEnv(process.env, `${FRONTEND_URL}${BASE_PATH}`);
cliJwt.catch(err => console.error('[CLI] access-token keys did not load; /api/cli/v1 answers 500:', err));
// The CLI sockets judge their bearer exactly as /api/cli/v1 does (routes/cliWs.ts).
const cliWsDeps = { store: prismaCliStore, jwt: cliJwt };
const prismaCliT3 = createPrismaCliT3({ tunnels: agentTunnels });
// A t3 automation's run calls its T3 task's webhook through the same tunnels (services/automations/t3Hook.ts).
setT3HookCaller(t3HookCallerFor({ access: (user, boxId) => prismaCliT3.access(user, boxId), openTunnel: (user, boxId) => prismaCliT3.openTunnel(user, boxId) }));
app.use(`${BASE_PATH}/api/cli/v1/boxes/:id/t3/relay`, cliT3RelayRouter({ bearer: cliBearer(cliWsDeps), t3: prismaCliT3 }));
// The native port forward (routes/cliForward.ts): the
// probe here, the forward socket in the upgrade dispatch below.
const forwardWss = new WebSocketServer(forwardServerOptions());
// One access decision for the forward.
const forwardBoxes = createPrismaForwardBoxes();
const cliForward = createCliForward({
  bearer: cliWsDeps, boxes: forwardBoxes, tunnels: agentTunnels, wss: forwardWss,
  isServing: () => drain.isServing(), maxConcurrent: forwardMaxConcurrent(process.env),
  // Not startHeartbeat: a leg the relay has paused for backpressure can't read its pong.
  heartbeat: (ws) => tunnelHeartbeat(ws, WS_HEARTBEAT_MS),
});
app.use(`${BASE_PATH}/api/cli/v1/boxes/:id/forward`, cliForward.router());

// gzip/brotli for the JSON answers under /api (middleware/jsonCompression.ts);
// a chat's history reply is 2.1 MB at p50. Mounted after the desktop relay and
// the port forward above, whose responses are the box's own and stream
// untouched, and after the preview dispatch, which never reaches here.
// A JSON route mounted below that streams (`text/event-stream` is not JSON, but
// an incremental `application/json` or NDJSON answer is) must opt out itself:
// this middleware buffers a response instead of flushing it per write.
app.use(`${BASE_PATH}/api`, jsonCompression());

app.use(cors({ origin: termagCorsOrigin(), credentials: true }));
// Spaces on local disk (SPACES_STORAGE=local): the URLs LocalSpaceObjects signs,
// in place of S3's. Before express.json(), which would consume a JSON upload;
// no session, because the token is the authority (routes/spaceStorage.ts).
const localSpaces = localSpaceStorage();
if (localSpaces) {
  app.use(`${BASE_PATH}/api/space-storage`, spaceStorageRouter(localSpaces, { ready: () => prepareLocalSpaceStorage() }));
  prepareLocalSpaceStorage()
    .then(refused => (refused ? 0 : localSpaces.cleanTmp()))
    .then(n => { if (n) console.log(`[SPACES] removed ${n} abandoned uploads from local storage`); })
    .catch(err => console.warn(`[SPACES] local storage tmp cleanup failed: ${(err as Error).message}`));
}
// Before express.json(): the GitHub broker's check reads GraphQL bodies raw.
// Registered only with a caller allowlist, so without one the path 404s.
const callerProof = getCallerProofConfig();
if (callerProof) {
  app.use(`${BASE_PATH}/internal/github-authz`, githubAuthzRouter(callerProof));
  app.use(`${BASE_PATH}/internal/claude-authz`, claudeAuthzRouter(callerProof));
  app.use(`${BASE_PATH}/internal/fireworks-authz`, fireworksAuthzRouter(callerProof));
  app.use(`${BASE_PATH}/internal/mcp-authz`, mcpAuthzRouter(callerProof));
}
// Actions log downloads the GitHub broker sends here (services/githubActionsLogs.ts):
// the box's gh follows the broker's 302 with no session, so the signed ticket in
// the path is the credential. Under /api/cli/v1, the one prefix the public ALB
// lets a box reach with no bearer. Mounted ahead of the routers on /api/cli/v1
// itself (their bearer checks and catch-all 404) on purpose: keep it above them.
app.use(`${BASE_PATH}${GITHUB_ACTIONS_LOG_ROUTE}`, githubActionsLogsRouter({
  secret: () => secretsFor('SESSION_SECRET'),
  ownerToken: githubTokenSource,
  boxIsOwners: async (instanceId, userId) =>
    boxServesLogs(await prismaIndex.instance.findUnique({ where: { id: instanceId }, select: { userId: true, kind: true, status: true } }), userId),
  bindSource: bindLogTicketSource,
}));
// Okta's SCIM provisioning: only with SCIM_BEARER_TOKEN set, and outside the session, so the bearer is its only gate.
mountScim(app, BASE_PATH, process.env.SCIM_BEARER_TOKEN, prismaScimDeps);
// An automation's incoming webhook (routes/hooks.ts): public, raw body (a signature covers its bytes), before express.json().
app.use(`${BASE_PATH}/api/hooks`, hooksRouter());
// A briefing's result (the composed JSON plus the run's usage) may pass the
// global 100kb default; parsed here first, express.json() below skips it.
app.use(`${BASE_PATH}/api/briefings/:id/result`, express.json({ limit: BRIEFING_RESULT_BODY_LIMIT }));
// A teams export (admin PRs tab, Import export…) is ~170 KB for 75 teams.
app.use(`${BASE_PATH}/api/admin/prs/teams/import`, express.json({ limit: TEAMS_EXPORT_BODY_LIMIT }));
// A BPMN file to lay out (routes/agentProcesses.ts /layout): up to BPMN_MAX_BYTES (1 MiB) of XML, as a JSON string.
app.use(`${BASE_PATH}/api/agent-processes/layout`, express.json({ limit: '3mb' }));
// A chat message may carry images as base64 (services/chatImages.ts).
app.use(`${BASE_PATH}/api/projects/:id/chat/messages`, express.json({ limit: CHAT_MESSAGE_BODY_LIMIT }));
// The desktop's send of the same message (routes/cliChats.ts), behind the ALB's CLI JWT check.
app.use(`${BASE_PATH}/api/cli/v1/projects/:id/chat/messages`, express.json({ limit: CHAT_MESSAGE_BODY_LIMIT }));
// A `termag send` message: up to 90,000 characters of text (routes/cliSend.ts).
app.use(`${BASE_PATH}/api/cli/v1/send`, express.json({ limit: SEND_BODY_LIMIT }));
// A `termag launch` prompt: up to 100,000 characters (routes/cliLaunch.ts), past 100 KB as UTF-8 and JSON.
app.use(`${BASE_PATH}/api/cli/v1/launch`, express.json({ limit: LAUNCH_BODY_LIMIT }));
// Returning a session to the chat can carry the same image message.
app.use(`${BASE_PATH}/api/projects/:id/chat/reclaim`, express.json({ limit: CHAT_MESSAGE_BODY_LIMIT }));
// A Mac-only desktop thread's copy: what's kept is at most 1 MiB (services/desktopThreads.ts), but the body
// may carry screenshots as base64 that the server turns into [image] only once parsed: a chat message's limit.
app.use(`${BASE_PATH}/api/cli/v1/desktop/devices/:key/threads/:threadId`, express.json({ limit: CHAT_MESSAGE_BODY_LIMIT }));
// A reply to a Mac-only thread: up to 100,000 characters (services/desktopThreads.ts REPLY_MAX_CHARS), which UTF-8
// and JSON escaping can take past the default 100 KB before queueReply's own check says so.
app.use(`${BASE_PATH}/api/desktop-threads/:id/replies`, express.json({ limit: '1mb' }));
const voiceSettingsPath = `${BASE_PATH}${SETTINGS_VOICE_PATH}`;
const globalJson = express.json();
app.use((req, res, next) => {
  // Give voice uploads their route-specific limits after session and CSRF checks.
  const path = req.path.toLowerCase().replace(/\/$/, '');
  const voicePath = voiceSettingsPath.toLowerCase();
  const voiceSuffix = path.startsWith(`${voicePath}/`) ? path.slice(voicePath.length) : '';
  const guidedUpload = req.method === 'POST' && /^\/(?:profiles\/[^/]+\/)?guided\/jobs$/.test(voiceSuffix);
  if ((req.method === 'PUT' && path === voicePath) || guidedUpload) next();
  else globalJson(req, res, next);
});
// Claude Code cloud sessions: the self-hosted orchestrator's spawn hook on this
// host asks for a one-shot runner on the session owner's box
//. Loopback + bearer; absent the token, the path 404s.
const claudeRunnerSpawnToken = process.env.CLAUDE_RUNNER_SPAWN_TOKEN?.trim();
if (claudeRunnerSpawnToken) {
  app.use(`${BASE_PATH}/internal/claude-runner`, claudeRunnerRouter(claudeRunnerSpawnToken, () => drain.isServing()));
}

// --- LTS API (mounted before session/passport — uses its own bearer auth) ---
let slackClient: import('@slack/web-api').WebClient | null = null;
let slackApp: ReturnType<typeof createSlackApp> | null = null;

if (process.env.SLACK_BOT_TOKEN && process.env.SLACK_APP_TOKEN) {
  slackApp = createSlackApp();
  slackClient = slackApp.client;
  registerBriefingSlackActions(slackApp);
  registerChatMemberSlackActions(slackApp);
  registerBoxIdleSlackActions(slackApp);
  registerCollabSlackActions(slackApp);

  if (process.env.CAPTURE_API_SECRET) {
    const refreshAllHomeViews = async () => {
      const viewers = getActiveHomeViewers();
      await Promise.all([...viewers].map(uid => publishHomeView(slackApp!.client, uid).catch(() => {})));
    };

    app.use('/lts', ltsRouter(
      slackApp.client,
      (userId: string) => publishHomeView(slackApp!.client, userId),
      refreshAllHomeViews,
    ));
  }
}

// termag doctor's SSH-key and GitHub routes: part of the same bearer-only CLI
// API, so mounted ahead of the cookie stack too (routes/cliCredentials.ts).
app.use(`${BASE_PATH}/api/cli/v1`, cliCredentialsRouter({ store: prismaCliStore, jwt: cliJwt, credentials: prismaCliCredentials }));

// `termag space …`: the spaces API under the same bearer check, a device
// login acting as its user and a box token as its box (routes/spaces.ts).
app.use(`${BASE_PATH}/api/cli/v1/spaces`, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); },
  cliBearer({ store: prismaCliStore, jwt: cliJwt }),
  // A space's Slack channels, `termag space slack`.
  spaceSlackRouter({
    services: spaceSlackManageDeps, slackMode: spaceSlackMode, via: 'cli',
    caller: (_req, res) => {
      const auth = res.locals.cliAuth as CliAuth | undefined;
      return auth ? spaceCallerFromCli(auth) : null;
    },
  }),
  // `termag comment …`: page comments, a box's agent with its owner's role (routes/pageComments.ts).
  pageCommentsRouter({
    store: spaceStore, comments: pageCommentStore, objects: spaceObjects, enabled: pageCommentsEnabledFor, onChange: notifyPageCommentChange,
    onCommentWrite: notifyCommentWrite,
    caller: (_req, res) => {
      const auth = res.locals.cliAuth as CliAuth | undefined;
      return auth ? spaceCallerFromCli(auth) : null;
    },
  }),
  spacesRouter({
    store: spaceStore, objects: spaceObjects, onMemberChanged: recheckMirrorsForMember, managedByProject: spaceManagedBy,
    onFileChange: notifySpaceFileChange,
    pageComments: pageCommentStore,
    // A box's memory fetch, the snapshot a space orchestrator session is judged on (services/spaceSlack/provenance.ts).
    onMemoryServed: noteMemoryServed,
    onUploadSigned: upload => { void recordFilesSaved(upload); },
    onFileMoved: move => { void recordFilesMoved(move); },
    moveToEnabled: projectFilesEnabledForCaller,
    // Only a project's Project files may supply PR decision logs (routes/decisions.ts); a standalone
    // space's decisions/ folder is its members' own (services/projectFiles.ts filesLocation).
    projectFilesSpace: async id => (await filesLocation(id)) === 'project-files',
    caller: (_req, res) => {
      const auth = res.locals.cliAuth as CliAuth | undefined;
      return auth ? spaceCallerFromCli(auth) : null;
    },
    fileLink: (space, path) => `${FRONTEND_URL}${spaceFileLinkPath(BASE_PATH, space, path)}`,
  }));

// --- termag CLI API (bearer-only, before session/passport/ALB bridge) ---
// Mounted ahead of the cookie stack on purpose: see routes/cliApi.ts.
const cliAuthCodes = new AuthCodeStore();
const chatReadGrants = new CliChatGrants();
const demoVoice = createDemoVoice(process.env, undefined, undefined, {
  async read(id) {
    const user = await prismaIndex.user.findUnique({ where: { id }, select: { demoVoiceTemperature: true, demoVoiceTemperatureRevision: true } });
    return user && { temperature: user.demoVoiceTemperature, revision: user.demoVoiceTemperatureRevision };
  },
  async write(id, demoVoiceTemperature) {
    // Compare and increment in one statement so a same-value write keeps current preview tickets.
    await prismaIndex.user.updateMany({
      where: { id, OR: [
        { demoVoiceTemperature: { not: demoVoiceTemperature } },
        ...(demoVoiceTemperature === DEFAULT_VOICE_TEMPERATURE ? [] : [{ demoVoiceTemperature: null }]),
      ] },
      data: { demoVoiceTemperature, demoVoiceTemperatureRevision: { increment: 1 } },
    });
  },
});
const demoVoiceOrigins = [...allowedWsOrigins(process.env)];
const demoVoiceNarration = demoVoiceNarrationRouters({
  voice: demoVoice, bearer: cliBearer({ store: prismaCliStore, jwt: cliJwt }), session: requireAuth,
  basePath: BASE_PATH, frontendUrl: FRONTEND_URL, origins: demoVoiceOrigins, enabled: demoVoiceEnabled, privateBox: privateDemoVoiceBox,
  rememberReturnTo: authMode() === 'okta' ? undefined : req => new Promise((resolve, reject) => {
    if (!stashPostLoginReturn(req.session, BASE_PATH, req.originalUrl)) { resolve(false); return; }
    req.session.save(err => err ? reject(err) : resolve(true));
  }),
});
app.use(`${BASE_PATH}/api/cli/v1/demo-voice`, demoVoiceNarration.api);
app.use(`${BASE_PATH}/api/cli/v1`, cliApiRouter({
  store: prismaCliStore, codes: cliAuthCodes, jwt: cliJwt, tui: prismaCliTui, prs: prismaCliPrs, lifecycle: prismaCliLifecycle, ask: prismaCliAsk, t3: prismaCliT3, automations: prismaCliAutomations, agentProcesses: agentProcessesService, agentProcessRecords: recordInputService, needsYou: needsYouService, agentSteps: agentStepsService,
  worktime: createPrismaCliWorktime(),
  spend: createPrismaCliSpend(),
  boxPlacement: prismaCliBoxPlacement,
  sessionSearch: createPrismaCliSessionSearch(),
  bugReports: { store: prismaBugReports, adminBox: prismaCliAdminBox }, mcpConnectors: prismaCliMcpConnectors,
  models: prismaCliModels,
  feedback: { store: prismaFeedback },
  briefings: createPrismaCliBriefings(),
  environments: true,
  chats: createPrismaCliChats(),
  chatRead: { grants: chatReadGrants, approvalBase: `${new URL(FRONTEND_URL).origin}${BASE_PATH}`, history: readCliChatTranscript },
  userProjects: prismaCliUserProjects,
  send: prismaCliSend,
  launch: prismaCliLaunch,
  desktopThreads: createPrismaCliDesktopThreads(),
  features: cliFeaturesFor,
  // The same speech model frontendDist (below) serves at /termag/speech/, for the desktop's dictation.
  speech: prismaCliSpeech(join(__dirname, '../../frontend/dist')),
  previewShares: prismaCliPreviewShares,
  previewLinks: prismaCliPreviewLinks,
  sessionSpace: prismaCliSessionSpace,
  githubRepos: prismaCliGithubRepos,
  cliGoLaptop: prismaCliGoLaptop,
  dotfiles: prismaCliDotfiles,
  githubAttachments: prismaCliGithubAttachments,
}));

const PRODUCTION_COOKIES = process.env.NODE_ENV === 'production';
const sessionMiddleware = session({
  // connect-pg-simple's `session` table is declared in prisma/schema.prisma
  // (model Session) purely so `prisma db push` creates and keeps it during the
  // migration step — on some platforms that step runs as the `migration` DB user,
  // while the server's `application` user may not be allowed to CREATE TABLE.
  // createTableIfMissing stays as a fallback for deployments that never run
  // `db push`; the app itself never reads the table through Prisma.
  //
  // With RDS IAM auth there is no DATABASE_URL to hand over; share the IAM-token
  // pool Prisma runs on instead (db.ts) so sessions get the same credentials.
  store: new PgSession(
    getPool()
      ? { pool: getPool()!, createTableIfMissing: true }
      : { conString: process.env.DATABASE_URL, createTableIfMissing: true },
  ),
  // __Host-termag.sid in production, termag.sid over dev's http (auth/sessionCookie.ts).
  ...sessionCookieOptions(PRODUCTION_COOKIES),
  // A live list: the current secret signs, the previous one still verifies (services/secrets.ts).
  secret: sessionCookieSecrets(),
  resave: false,
  saveUninitialized: false,
  rolling: true,
});

// Scope session + passport to BASE_PATH. Without this, a request outside
// /termag (favicon.ico, dev-tools probes, anything Apache forwards) skips
// the session middleware (cookie path mismatch — see express-session
// index.js: "pathname mismatch") but still hits passport.session(), which
// throws "Login sessions require session support" because req.session is
// undefined.
if (PRODUCTION_COOKIES) app.use(BASE_PATH || '/', clearLegacySessionCookie);
app.use(BASE_PATH || '/', sessionMiddleware);
app.use(BASE_PATH || '/', passport.initialize());
app.use(BASE_PATH || '/', passport.session());
// Turn the ALB's verified Okta identity (x-amzn-oidc-data) into a session.
app.use(BASE_PATH || '/', albSessionBridge);
// The signed-in user's id on the request's server span (services/tracing/requestSpan.ts).
app.use(BASE_PATH || '/', (req, _res, next) => {
  if (req.user) setServerSpanAttributes(req, userSpanAttributes(req.user));
  next();
});
// Again, for /auth and /api: connect-pg-simple's pool can resume a request in
// another one's async context, so the surface is set afresh from its headers.
app.use(BASE_PATH || '/', surfaceMiddleware);
// The web bundle's beacon (on load, then hourly): the middleware above records its build.
app.post(`${BASE_PATH}/api/client/hello`, requireAuth, (_req, res) => { res.status(204).end(); });

configurePassport();

// --- Routes ---
app.use(`${BASE_PATH}/auth/chat-read`, cliChatReadApprovalRouter({
  grants: chatReadGrants,
  basePath: BASE_PATH,
  frontendUrl: FRONTEND_URL,
  edgeIdentityEmail: authMode() === 'okta' ? async req => (await verifyAlbIdentity(req))?.email ?? null : undefined,
  describe: describeCliChatGrant,
}));
app.use(`${BASE_PATH}${DEMO_VOICE_APPROVAL_PATH}`, demoVoiceNarration.approval);
app.use(voiceSettingsPath, demoVoiceSettingsRouter(demoVoice, requireAuth, demoVoiceOrigins, demoVoiceEligibility, demoVoiceNarration.invalidate));
app.use(`${BASE_PATH}/auth/cli`, cliAuthorizeRouter({
  codes: cliAuthCodes,
  basePath: BASE_PATH,
  frontendUrl: FRONTEND_URL,
  edgeIdentityEmail: authMode() === 'okta'
    ? async (req) => (await verifyAlbIdentity(req))?.email ?? null
    : undefined,
  rememberReturnTo: authMode() === 'okta'
    ? undefined
    : (req, url) => new Promise((resolve, reject) => {
      if (!stashPostLoginReturn(req.session, BASE_PATH, url)) { resolve(false); return; }
      req.session.save((err) => (err ? reject(err) : resolve(true)));
    }),
}));
app.use(`${BASE_PATH}/auth`, authRouter());
app.use(`${BASE_PATH}/api/projects`, projectsRouter());
app.use(`${BASE_PATH}/api/projects`, chatRouter());
app.use(`${BASE_PATH}/api/projects`, chatAsksRouter());
// A session's asks and spawned sessions, one list (routes/chatAgents.ts).
app.use(`${BASE_PATH}/api/projects`, chatAgentsRouter());
// A pane chat's subagents, read from its box (routes/chatPaneSubagents.ts).
app.use(`${BASE_PATH}/api/projects`, chatPaneSubagentsRouter());
app.use(`${BASE_PATH}/api/projects`, chatNoticesRouter());
app.use(`${BASE_PATH}/api/projects`, chatSessionMessagesRouter());
app.use(`${BASE_PATH}/api/chats`, chatsRouter());
// Mac-only desktop threads, behind desktop-mac-threads-enabled.
app.use(`${BASE_PATH}/api/desktop-threads`, desktopThreadsRouter());
// The project record, behind user-projects-enabled.
app.use(`${BASE_PATH}/api/user-projects`, userProjectsRouter());
// The chat sidebar's Pinned sessions, on every client, behind user-projects-enabled.
app.use(`${BASE_PATH}/api/session-pins`, sessionPinsRouter());
// The chat's tips above the composer, what each person saw, snoozed and dismissed, behind chat-composer-tips-enabled.
app.use(`${BASE_PATH}/api/composer-tips`, composerTipsRouter());
// Try early: a person's own opt-ins to in-flight flags, behind try-early-enabled.
app.use(`${BASE_PATH}/api/try-early`, tryEarlyRouter());
// Send feedback from the chat composer, into the feedback store, for anyone signed in.
app.use(`${BASE_PATH}/api/feedback`, webFeedbackRouter());
app.use(`${BASE_PATH}/api/projects`, claudeLoginRouter());
app.use(`${BASE_PATH}/api/status`, statusRouter());
// A box reports the end of a Claude Code cloud session the spawn route started
// there.
app.use(`${BASE_PATH}/api/claude-runner`, claudeRunnerEventsRouter());
// A box asks whether it may update itself before a run of its update service
// (deploy/termag-box-update --when-enabled): the box-auto-update-enabled flag
// for its owner. Anything but a yes from here, this route included when it is
// missing, leaves the box as it is.
app.use(`${BASE_PATH}/api/box-update`, boxUpdatePolicyRouter());
// A box's tool update (Claude Code: deploy/termag-claude-update) asks its
// policy and reports its run.
app.use(`${BASE_PATH}/api/tool-update`, toolUpdateRouter());
// The person picker in the share and space dialogs (routes/users.ts).
app.use(`${BASE_PATH}/api/users`, usersRouter());
// The owner's view of those sessions: runs, events, runner log, end.
app.use(`${BASE_PATH}/api/claude-sessions`, claudeSessionsRouter());
app.use(`${BASE_PATH}/api/browser`, browserRouter());
app.use(`${BASE_PATH}/api/agent-tokens`, agentTokensRouter());
app.use(`${BASE_PATH}/api/cli-devices`, cliDevicesRouter({ store: prismaCliStore }));
// Before /api/usage, so its own router never sees /pace.
setSeatSampleStore(prismaSeatSampleStore(prismaIndex));
app.use(`${BASE_PATH}/api/usage/pace`, usagePaceRouter());
// Also before /api/usage (Routes).
app.use(`${BASE_PATH}/api/usage/spend`, usageSpendRouter());
app.use(`${BASE_PATH}/api/usage`, usageRouter());
app.use(`${BASE_PATH}/api/worktime`, worktimeRouter());
app.use(`${BASE_PATH}/api/briefings`, briefingsRouter());
app.use(`${BASE_PATH}/api/automations`, automationsRouter());
app.use(`${BASE_PATH}/api/environments`, environmentsRouter());
app.use(`${BASE_PATH}/api`, sharingRouter());
// Multiplayer chat's people: members, invites and memberships.
app.use(`${BASE_PATH}/api`, chatMembersRouter());
app.use(`${BASE_PATH}/api`, chatFromSummaryRouter());
app.use(`${BASE_PATH}/api`, sessionsRouter());
app.use(`${BASE_PATH}/api`, reviewRouter());
app.use(`${BASE_PATH}/api`, terminalSlotsRouter());
app.use(`${BASE_PATH}/api`, metatermRouter());
app.use(`${BASE_PATH}/api/visits`, visitsRouter());
// Session follow: the Following chip's API, behind session-follow-enabled.
app.use(`${BASE_PATH}/api/follows`, requireAuth, followsRouter({
  enabled: req => (req.user ? followEnabledFor(req.user) : Promise.resolve(false)),
  store: prismaFollowsStore,
}));
// Agent processes: processes, versions, instances and incidents, behind agent-processes-enabled.
app.use(`${BASE_PATH}/api/agent-processes`, requireAuth, agentProcessRecordsRouter(recordInputService));
app.use(`${BASE_PATH}/api/agent-processes`, requireAuth, agentProcessesRouter(agentProcessesService, needsYouService, agentProcessDashboards, agentProcessPagesService));
app.use(`${BASE_PATH}/api/warp`, warpRouter());
app.use(`${BASE_PATH}/api/context`, contextRouter());
app.use(`${BASE_PATH}/api/instances`, instancesRouter());
// Runs on: Auto's placement for New session, beside the box routes.
app.use(`${BASE_PATH}/api/boxes`, boxPlacementRouter());
app.use(`${BASE_PATH}/api/spaces`, requireAuth, spaceSlackRouter({
  services: spaceSlackManageDeps, slackMode: spaceSlackMode, via: 'web',
  caller: req => (req.user ? { kind: 'user', userId: req.user.id } : null),
}), pageCommentsRouter({
  store: spaceStore, comments: pageCommentStore, objects: spaceObjects, enabled: pageCommentsEnabledFor, onChange: notifyPageCommentChange,
  onCommentWrite: notifyCommentWrite,
  caller: req => (req.user ? { kind: 'user', userId: req.user.id } : null),
  // Sending threads to an agent session is the browser's alone.
  send: { enabled: pageCommentsSendEnabledFor, canMessage: mayMessageSession, writerBox: pageWriterBox },
}), spacesRouter({
  store: spaceStore, objects: spaceObjects, onMemberChanged: recheckMirrorsForMember, managedByProject: spaceManagedBy,
  onFileChange: notifySpaceFileChange,
  pageComments: pageCommentStore,
  onUploadSigned: upload => { void recordFilesSaved(upload); },
  onFileMoved: move => { void recordFilesMoved(move); },
  moveToEnabled: projectFilesEnabledForCaller,
  // Only a project's Project files may supply PR decision logs (routes/decisions.ts); a standalone
  // space's decisions/ folder is its members' own (services/projectFiles.ts filesLocation).
  projectFilesSpace: async id => (await filesLocation(id)) === 'project-files',
  // Moving a project's sessions into its Project files: the browser's mount only, never a box's CLI.
  sessionMoves: prismaSessionMoves,
  caller: req => (req.user ? { kind: 'user', userId: req.user.id } : null),
  fileLink: (space, path) => `${FRONTEND_URL}${spaceFileLinkPath(BASE_PATH, space, path)}`,
}));
// Space file links, /termag/files/<space>/<path> (routes/spaceFiles.ts): a
// navigation, so behind the session cookie and the ALB's Okta default action,
// never under /api. Must stay ahead of the SPA fallback below.
// A file shared with termag is read by anyone ALLOWED_USERS still lets in,
// re-checked on every read (services/spaces/sharedFiles.ts).
const sharedFileViewerAllowed = (email: string) => resolveUnixUsername(parseAllowedUsers(process.env.ALLOWED_USERS), email) !== undefined;
// The inbox behind the bell, behind comment-notifications-enabled.
app.use(`${BASE_PATH}/api/notifications`, requireAuth, notificationsRouter({
  store: notificationStore, userId: req => req.user?.id ?? null, enabled: commentNotificationsEnabledFor, view: inboxView,
  settings: notificationSettings, saveSettings: saveNotificationSettings, readableSpace: readableSpaceFor,
  pageThreads: pageThreadIds, publish: publishNotification,
}));
app.use(`${BASE_PATH}/api/shared-files`, requireAuth, sharedFileApiRouter({
  store: spaceStore, objects: spaceObjects, userId: req => req.user?.id ?? null, viewerAllowed: sharedFileViewerAllowed,
}));
app.use(`${BASE_PATH}${FILE_LINK_PREFIX}`, spaceFilesRouter({
  store: spaceStore, objects: spaceObjects,
  userId: req => req.user?.id ?? null,
  viewerAllowed: sharedFileViewerAllowed,
  folderPage: async (_userId, space, dir) => spaceFolderPagePath(BASE_PATH, space, dir),
  // page-comments-enabled: a member's link to an HTML page opens it in the file view, with its comments.
  pageView: async (userId, space, path) => (await pageCommentsEnabledFor({ kind: 'user', userId })
    ? `${BASE_PATH}/f/${encodeURIComponent(space)}/${path.split('/').map(encodeURIComponent).join('/')}`
    : null),
  signIn: authMode() === 'okta'
    ? undefined
    : req => new Promise((resolve, reject) => {
      if (!stashPostLoginReturn(req.session, BASE_PATH, req.originalUrl)) { resolve(null); return; }
      req.session.save(err => (err ? reject(err) : resolve(`${BASE_PATH}/auth/login`)));
    }),
}));
// Preview share links, /termag/p/<key> (routes/previewShares.ts):
// a navigation like a file link, so behind the
// session cookie and the ALB's Okta default action, ahead of the SPA fallback.
app.use(`${BASE_PATH}/p`, previewLinkRouter(BASE_PATH, {
  store: defaultPreviewShareRouteDeps.store,
  isProject: async id => !!await prismaIndex.project.findUnique({ where: { id }, select: { id: true } }),
  linkSecrets: () => sessionSecrets(),
  isCollaborator: defaultPreviewShareRouteDeps.isCollaborator,
  userId: req => req.user?.id ?? null,
  signIn: authMode() === 'okta'
    ? undefined
    : req => new Promise((resolve, reject) => {
      if (!stashPostLoginReturn(req.session, BASE_PATH, req.originalUrl)) { resolve(null); return; }
      req.session.save(err => (err ? reject(err) : resolve(`${BASE_PATH}/auth/login`)));
    }),
}));
app.use(`${BASE_PATH}/api`, previewSharesRouter());
// Preview links' publish routes (routes/previewLinks.ts): behind the session, so a box token gets 401 (SR5).
app.use(`${BASE_PATH}/api`, previewLinksRouter());
// Confirming a preview link asked for from a box, in the person's own session
// (routes/previewLinkConfirm.ts). Ahead of any /previews/:name route.
app.use(`${BASE_PATH}/previews/confirm`, previewLinkConfirmRouter(BASE_PATH, {
  confirm: defaultConfirmationDeps,
  userOf: req => req.user ?? null,
  signIn: authMode() === 'okta'
    ? undefined
    : req => new Promise((resolve, reject) => {
      if (!stashPostLoginReturn(req.session, BASE_PATH, req.originalUrl)) { resolve(null); return; }
      req.session.save(err => (err ? reject(err) : resolve(`${BASE_PATH}/auth/login`)));
    }),
}));
// Preview links' landing page, /termag/previews/<name>[/<token>] (routes/previewLanding.ts), after the
// confirm page above, so /previews/confirm is never taken for a name:
// a navigation behind the session and the ALB's Okta action, ahead of the SPA fallback.
// It hands a one-time code to the preview host, which the dispatch above serves.
app.use(`${BASE_PATH}/previews`, previewLandingRouter(previewLandingFromEnv({
  user: req => (req.user ? { id: req.user.id, googleEmail: req.user.googleEmail } : null),
  // In google and oidc mode the landing check never goes back to the identity
  // provider, so a preview needs a termag sign-in from the last 12 hours (SR18).
  signInFresh: authMode() === 'google' || authMode() === 'oidc'
    ? req => signedInWithin(req.session, PREVIEW_SIGN_IN_MAX_MS)
    : undefined,
  signIn: authMode() === 'okta'
    ? undefined
    : req => new Promise((resolve, reject) => {
      if (!stashPostLoginReturn(req.session, BASE_PATH, req.originalUrl)) { resolve(null); return; }
      req.session.save(err => (err ? reject(err) : resolve(`${BASE_PATH}/auth/login`)));
    }),
})));
// Links are a delivery on the preview audience core: ending an audience (a
// revoke, an archived project, a removed workstream) ends its links.
// With the preview relay's hook, so an audience ended by archive, removal or the
// sweep closes its live WebSockets in this process at once (services/previewHost.ts).
installPreviewLinkDelivery({ store: defaultPreviewLinkDeps.store, onSessionsRevoked: (linkId, idHashes) => previewSessionsRevoked(linkId, idHashes) });
// Every end of a PR link share edits its PR comment, on whichever orchestrator ended it (services/previewShareLinks.ts).
installPreviewShareLinkHooks();
// A PR a session reports opening is shared when its project says so (4c).
installAutoPreviewShares();
app.use(`${BASE_PATH}/api/ssh-keys`, sshKeysRouter());
app.use(`${BASE_PATH}/api/warm-pool`, warmPoolRouter());
app.use(`${BASE_PATH}/api`, workstreamsRouter());
// A session's in-flight changes for the simple UI's context card (routes/workstreamChanges.ts).
app.use(`${BASE_PATH}/api`, workstreamChangesRouter());
app.use(`${BASE_PATH}/api`, spawnsRouter());
app.use(`${BASE_PATH}/api`, handoffsRouter());
app.use(`${BASE_PATH}/api`, collabRouter());
app.use(`${BASE_PATH}/api/flags`, featureFlagsRouter());
app.use(`${BASE_PATH}/api/credentials`, credentialsRouter());
app.use(`${BASE_PATH}/api/mcp-connectors`, mcpConnectorsRouter());
// Fetched by MCP authorization servers, so no session.
app.get(`${BASE_PATH}/oauth/client-metadata.json`, mcpClientMetadataHandler);
app.use(`${BASE_PATH}/api/github`, githubReposRouter());
app.use(`${BASE_PATH}/api/providers`, providersRouter());
// The release lookups' GitHub answers outlive a deploy (services/githubCommitFacts.ts).
useCommitFactStore(prismaCommitFacts);
// PR receipts beside the pipeline's /api/prs routes; their middleware is per route, so the rest pass through.
app.use(`${BASE_PATH}/api/prs`, prReceiptsRouter());
app.use(`${BASE_PATH}/api`, decisionsRouter({
  store: spaceStore, objects: spaceObjects, onFileChange: notifySpaceFileChange,
  fileLink: (space, path) => `${FRONTEND_URL}${spaceFileLinkPath(BASE_PATH, space, path)}`,
}));
app.use(`${BASE_PATH}/api`, prsRouter());
app.use(`${BASE_PATH}/api/push`, pushRouter());
// Admin surface: REST under /api/admin and the
// Streamable HTTP MCP server at /mcp/admin. Both behind requireAdmin. The MCP
// path audits per tool call inside the server, so requireAdmin's per-request
// REST audit is skipped there via `skipAudit`.
app.use(`${BASE_PATH}/api/admin`, adminRouter());
app.all(`${BASE_PATH}/mcp/admin`, (req, _res, next) => { req.skipAudit = true; next(); }, requireAdmin, rateLimit({ capacity: 60, perMinute: 120 }), (req, res) => { void handleAdminMcp(req, res); });

app.get(`${BASE_PATH}/health`, (_req, res) => {
  res.json({ status: 'ok' });
});

// Root-level liveness/readiness probe for container platforms whose default
// health check path is fixed and sits outside BASE_PATH. Unauthenticated and
// session-free by construction (the session middleware is mounted under
// BASE_PATH). Same body as /health so either can be pointed at.
app.get('/public/status', (_req, res) => {
  res.json({ status: 'ok' });
});

// --- Overlapping deploys (services/orchestratorLease.ts) ---
// With ORCHESTRATOR_LEASE=true two processes can overlap during a deploy: the
// newest holds the lease and does the singleton work, the one it displaced
// drains (services/orchestratorDrain.ts). Without it this process always
// serves, as before.
const leaseConfig = leaseConfigFromEnv(process.env);
let ecrBackfillStarted = false;

// Slack Socket Mode and the Discord gateway connect only on the lease holder
// (services/leaderOnly.ts). Slack's Web API client stays up everywhere.
const chatBots: LeaderOnly[] = [];
if (slackApp) {
  const app = slackApp;
  chatBots.push(leaderOnly({ name: 'SLACK', start: () => startSlackApp(app), stop: () => stopSlackApp(app) }));
}
if (process.env.DISCORD_TOKEN) {
  // A fresh client per start: a destroyed discord.js client is not reused.
  let discordClient: DiscordClient | null = null;
  chatBots.push(leaderOnly({
    name: 'DISCORD',
    start: () => { discordClient = createDiscordClient(); return startDiscordClient(discordClient); },
    stop: async () => { if (discordClient) await stopDiscordClient(discordClient); discordClient = null; },
  }));
}

// The host's Claude runner orchestrator stops when this process drains
// (services/claudeRunnerUnit.ts); only on the orchestrator image, lease on.
const runnerUnit = runnerUnitControlFromEnv(leaseConfig !== null);

// After a takeover the displaced process kept taking status writes until the
// load balancer moved; they are in session_statuses but not in this map. Read
// it again once the old process has closed its agents and browsers, and run
// no status timers before that (services/statusTakeover.ts).
const statusTakeover = leaseConfig ? createStatusTakeover({
  delayMs: leaseConfig.drainGraceMs + leaseConfig.drainBrowserDelayMs + 5_000,
  rehydrate: () => rehydrateStatuses(),
  setTimersSuspended: suspended => setStatusTimersSuspended(suspended),
}) : null;

// The space-link reconcile (services/spaceSlack/reconcile.ts): leader only, at startup and daily.
let stopSpaceLinkReconcile: (() => void) | null = null;

function startLeaderWork(): void {
  setAgentRegistryDraining(false);
  if (statusTakeover) statusTakeover.serve();
  else setStatusTimersSuspended(false);
  for (const bot of chatBots) bot.set(true);
  void runnerUnit?.serve();
  startTmuxPoller().catch(err => console.error('[TMUX-POLLER] Failed to start:', err));
  startReviewSweep();
  startSpawnNudgeSweep();
  startHandoffSweep();
  startCollabNudgeSweep();
  startChatStatusSweep();
  startTokenUsageSampler();
  startProvisioningSweep();
  if (!ecrBackfillStarted) {
    ecrBackfillStarted = true;
    backfillBoxEcrPullPolicies().catch(err => console.error('[BOX] ECR pull policy backfill failed:', err));
    backfillPrivateIps().catch(err => console.error('[BOX-IP] private IP backfill failed:', err));
    backfillEnvironmentVisibility()
      .then(n => { if (n.shared || n.personal) console.log(`[ENVIRONMENTS] decided ${n.shared} shared and ${n.personal} personal environment(s)`); })
      .catch(err => console.error('[ENVIRONMENTS] visibility backfill failed:', err));
    // Team projects (T9-1): every project's creator gets an owner member row. Reads fall back until it's done.
    backfillOwnerMembers().catch(err => console.error('[USER-PROJECTS] owner member backfill failed:', err));
    moveChatModelsToWorkflows()
      .then(n => { if (n) console.log(`[CHAT] moved ${n} project chat model(s) onto their workstreams`); })
      .catch(err => console.error('[CHAT] chat model move failed:', err));
  }
  startPowerSweep();
  startWarmPoolReconciler();
  startCloudSessionSweeps();
  startBoxUpdateSweep();
  startToolAutoUpdateSweep();
  startOrchestratorClaudeSweep();
  startAskSweep();
  startAskNoticeSweep();
  startPrFollowWatch();
  startBriefingScheduler();
  startAutomationScheduler();
  startLifecycleSweep();
  startPreviewShareSweep();
  startPreviewLinkSweep();
  startNotificationSweep();
  // Team projects (T9-3): members' live checkouts of a team project an owner archived.
  startArchivedTeamCheckoutSweep();
  startHostSampling();
  startBoxMeter();
  startBillPull();
  startPrIngester();
  startSegmentTracker();
  spacesSweeper.start();
  stopSpaceLinkReconcile?.();
  stopSpaceLinkReconcile = startReconcile(() => spaceSlackLinkDeps(), { skip: fakeWorkspaceEnabled });
  startSoftwareCollector();
  // Agent processes' external-task worker: only with an engine, and only in tenants whose owner has the flag on.
  startAgentProcessWorker();
  startRecordRouting();
}

function stopLeaderWork(): void {
  setAgentRegistryDraining(true);
  stopSpaceLinkReconcile?.();
  stopSpaceLinkReconcile = null;
  if (statusTakeover) statusTakeover.drain();
  else setStatusTimersSuspended(true);
  for (const bot of chatBots) bot.set(false);
  void runnerUnit?.drain();
  stopTmuxPoller();
  stopReviewSweep();
  stopSpawnNudgeSweep();
  stopHandoffSweep();
  stopCollabNudgeSweep();
  stopChatStatusSweep();
  stopTokenUsageSampler().catch(() => {});
  stopProvisioningSweep();
  stopPowerSweep();
  stopWarmPoolReconciler();
  stopCloudSessionSweeps();
  stopBoxUpdateSweep();
  stopToolAutoUpdateSweep();
  stopOrchestratorClaudeSweep();
  stopAskSweep();
  stopAskNoticeSweep();
  stopPrFollowWatch();
  stopBriefingScheduler();
  stopAutomationScheduler();
  stopLifecycleSweep();
  stopPreviewShareSweep();
  stopPreviewLinkSweep();
  stopNotificationSweep();
  stopArchivedTeamCheckoutSweep();
  stopHostSampling();
  stopBoxMeter();
  stopBillPull();
  stopPrIngester().catch(() => {});
  stopSegmentTracker().catch(() => {});
  spacesSweeper.stop();
  stopSoftwareCollector().catch(() => {});
  stopAgentProcessWorker().catch(err => console.error('[AGENT-PROCESSES] worker stop failed:', err));
  stopRecordRouting();
}

// A socket's role in the drain: host agents (loopback /ws/agent) stay until
// shutdown, since only this process can serve them (services/orchestratorDrain.ts).
const drainRole = (client: WebSocket): DrainSocketRole =>
  hostAgentSockets.has(client) ? 'host-agent' : agentSockets.has(client) ? 'box-agent' : 'browser';

const closeSockets = (agents: boolean): number => {
  let n = 0;
  for (const client of wss.clients) {
    if (drainRole(client) !== (agents ? 'box-agent' : 'browser')) continue;
    client.close(DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
    n++;
  }
  // The desktop relay's sockets go with the browsers', with the code t3 redials
  // on (its preview stream reads 4503 as its own; routes/cliT3.ts).
  if (!agents) {
    for (const client of t3RelayWss.clients) {
      client.close(RELAY_REDIAL_CLOSE_CODE, DRAIN_CLOSE_REASON);
      n++;
    }
    // Forwards too: the CLI redials new connections (a live one is lost).
    for (const client of forwardWss.clients) {
      client.close(FORWARD_DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
      n++;
    }
    // Preview sockets (HMR): 1012, which a dev server's client reconnects on;
    // and the viewers' kept-alive HTTP pools, so their tunnels don't hold the
    // owner's preview budget against the serving process.
    n += previewHost.relay.stats().sockets;
    previewHost.closeAll(RELAY_REDIAL_CLOSE_CODE, DRAIN_CLOSE_REASON);
  }
  return n;
};

const drain = createDrain({
  graceMs: leaseConfig?.drainGraceMs ?? 0,
  browserDelayMs: leaseConfig?.drainBrowserDelayMs ?? 0,
  startLeaderWork,
  stopLeaderWork,
  closeAgents: () => closeSockets(true),
  keptAgents: () => { let n = 0; for (const client of wss.clients) if (hostAgentSockets.has(client)) n++; return n; },
  closeBrowsers: () => closeSockets(false),
});
// Each sweep tick's span says whether this process held the lease (services/tracing/spans.ts).
setSweepLeaderProbe(() => drain.isServing());

// Box-agent sockets, so the drain can close them before the browsers'; and
// host agents' (an agent socket from this host's loopback), which it keeps.
const agentSockets = new WeakSet<WebSocket>();
const hostAgentSockets = new WeakSet<WebSocket>();

let lease: OrchestratorLease | null = null;

// The load balancer's health check: 503 while this process is draining (or
// still starting), so new requests and WebSockets go to the serving one.
// /public/status stays a plain liveness probe.
app.get(`${BASE_PATH}/health/serving`, (_req, res) => {
  const serving = drain.isServing();
  res.status(serving ? 200 : 503).json({ status: serving ? 'serving' : 'draining' });
});

// Serve built frontend (production)
const frontendDist = join(__dirname, '../../frontend/dist');
// Sound Garden static SPA, served same-origin so the status-WS session cookie works.
// Must be registered before the BASE_PATH static mount + SPA fallback below.
app.use(`${BASE_PATH}/sound-garden`, express.static(join(__dirname, '../../sound-garden')));
// A missing /assets/ file or .map 404s instead of getting index.html (spaStatic).
app.use(`${BASE_PATH}/`, spaStatic(frontendDist));

// Final error middleware: anything forwarded via next(err) — asyncHandler-wrapped
// routes, body-parser rejecting malformed JSON — becomes a JSON { error }
// response instead of Express's HTML page or, for async rejections, a request
// that never completes. Must stay after every route/static mount above.
app.use(apiErrorHandler);

// --- WebSocket server for terminal streams and status push ---
const wss = new WebSocketServer({ noServer: true });

// The desktop bridge's sockets (routes/cliT3.ts): the relay to a box's t3
// server and the box agents' tunnel dial-backs. Each has its own server, so
// neither goes through the connection handler's path routing below.
const t3RelayWss = new WebSocketServer(relayServerOptions());
const agentTunnelWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });

// Share session middleware with WebSocket upgrade
server.on('upgrade', (req, socket, head) => {
  // A preview host's upgrade is the preview relay's, whatever its path: never a
  // terminal, status, agent or agent-tunnel socket (SR3).
  if (previewHost.dispatchUpgrade(req, socket, head)) return;
  // Canonical paths only, as for every HTTP request (middleware/canonicalPath.ts):
  // new URL() below resolves dot segments and reads "\" as "/".
  if (refuseNonCanonicalUpgrade(req, socket)) { recordWebSocketRefusal('non_canonical'); return; }
  const upgradeUrl = new URL(req.url ?? '', 'http://localhost');
  // Bearer-authenticated, so the browser Origin guard below doesn't apply: the
  // relay's own Origin travels as X-T3-Origin for the box's t3 server to judge,
  // and an agent sends none.
  const relayTarget = t3RelayTarget(upgradeUrl, BASE_PATH);
  if (relayTarget) {
    handleT3RelayUpgrade(req, socket, head, relayTarget, {
      bearer: cliWsDeps, t3: prismaCliT3, wss: t3RelayWss, isServing: () => drain.isServing(),
      heartbeat: startHeartbeat,
      drainCloseCode: RELAY_REDIAL_CLOSE_CODE, parkedCloseCode: TERMINAL_BOX_PARKED_CLOSE_CODE,
    }).catch((err) => {
      // Whatever it held is dropped when this socket closes (Hangup).
      console.error('[T3-RELAY] upgrade failed:', (err as Error).message);
      endUpgrade(socket, rawRefusal(502, 'tunnel_failed', 'relay error'));
    });
    return;
  }
  // Bearer-authenticated like the relay: the CLI sends no Origin.
  const forward = forwardTarget(upgradeUrl, BASE_PATH);
  if (forward) {
    cliForward.upgrade(req, socket, head, forward).catch((err) => {
      // Whatever it held is dropped when this socket closes (Hangup).
      console.error('[FORWARD] upgrade failed:', (err as Error).message);
      endUpgrade(socket, rawRefusal(502, 'tunnel_failed', 'forward error'));
    });
    return;
  }
  // The sync's git transport: a forward to a git process the agent spawns (routes/cliForward.ts).
  const git = gitForwardTarget(upgradeUrl, BASE_PATH);
  if (git) {
    cliForward.upgradeGit(req, socket, head, git).catch((err) => {
      console.error('[FORWARD] git upgrade failed:', (err as Error).message);
      endUpgrade(socket, rawRefusal(502, 'tunnel_failed', 'forward error'));
    });
    return;
  }
  if (isAgentTunnelPath(upgradeUrl.pathname, BASE_PATH)) {
    handleAgentTunnelUpgrade(req, socket, head, {
      // Not startHeartbeat: a tunnel paused for backpressure can't read its pong.
      tunnels: agentTunnels, wss: agentTunnelWss, heartbeat: (ws) => tunnelHeartbeat(ws, WS_HEARTBEAT_MS),
      // A box token works only from its own box, where the peer can say
      // (services/boxSourceBinding.ts): one from another box reads as no token.
      validateAgentToken: async (raw) => {
        const t = await validateAgentToken(raw);
        return t && (await bindDirectRequest('AGENT-TUNNEL', req, t.instance, t.user)).ok ? t : null;
      },
    }).catch((err) => {
      console.error('[T3-TUNNEL] dial-back failed:', (err as Error).message);
      endUpgrade(socket, rawRefusal(500, 'tunnel_failed', 'tunnel error'));
    });
    return;
  }
  // Reject a cross-origin handshake before touching the session, so a page on
  // another same-site origin can't open a terminal on the victim's ambient
  // cookie (see auth/wsOrigin.ts). The agent sends no Origin and passes here;
  // its bearer token is still checked downstream.
  if (!isAllowedUpgradeOrigin(req.headers.origin)) {
    console.warn(`[ws] rejected upgrade from disallowed origin: ${req.headers.origin}`);
    recordWebSocketRefusal('origin', wsKindForPath(upgradeUrl.pathname, BASE_PATH, cliWsRoute(upgradeUrl.pathname, BASE_PATH)).kind);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  // The CLI's sockets (/api/cli/v1/ws/*) carry the `termag login` credential
  // in the Authorization header and never a cookie, like the HTTP routes they
  // sit beside; see routes/cliWs.ts. A refusal is a plain HTTP answer.
  if (cliWsRoute(new URL(req.url ?? '', 'http://localhost').pathname, BASE_PATH)) {
    authenticateCliUpgrade(cliWsDeps, req, new URL(req.url ?? '', 'http://localhost'))
      .then((result) => {
        if ('error' in result) {
          // end(), not write()+destroy(): the client must read the status to
          // tell a dead credential (stop) from a network blip (retry).
          recordWebSocketRefusal('cli_auth', wsKindForPath(upgradeUrl.pathname, BASE_PATH, cliWsRoute(upgradeUrl.pathname, BASE_PATH)).kind);
          socket.end(refusalResponse(result));
          return;
        }
        upgradeUserIds.set(req, result.auth.user.id);
        wss.handleUpgrade(req, socket, head, (ws) => {
          // Frames are not requests: keep judging the credential while open.
          watchCliSocket(ws, cliWsDeps, result);
          wss.emit('connection', ws, req);
        });
      })
      .catch((err) => {
        console.error('[ws] CLI upgrade auth failed:', (err as Error).message);
        socket.end(refusalResponse({ status: 401, error: 'auth error' }));
      });
    return;
  }
  sessionMiddleware(req as express.Request, {} as express.Response, () => {
    upgradeUserId(req as express.Request).catch(() => null).then((userId) => {
      upgradeUserIds.set(req, userId);
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
  });
});

const upgradeUserIds = new WeakMap<import('http').IncomingMessage, string | null>();

function sessionUserId(req: import('http').IncomingMessage): string | null {
  return upgradeUserIds.get(req) ?? null;
}

// Status push: track all connected status clients
// ownedBoxes: the client's boxes, id -> unix user, for the runner sessions of
// Claude Code cloud sessions, which are named after the box's unix user
// (services/claudeRunnerSpawn.ts, isOwnRunnerSessionStatus). Filled at
// connect and completed lazily for a box created since (ownedBoxUser).
// The shared scope (services/statusAudience.ts) is what reaches the client
// through sharing: chat frames by project, statuses by (box, session).
type StatusClientInfo = ScopeHolder & { unixUsername: string; ownedBoxes: Map<string, string | null>; boxCheckedAt: Map<string, number> };

/** A status as a collaborator gets it: no PR URL on the milestone or the review (see the fan-out below). */
function sharedStatusPayload(session: string, status: AgentStatus): string {
  return statusFrame(session, {
    ...status,
    milestone: milestoneForSharedViewer(status.milestone),
    review: reviewForSharedViewer(status.review),
    reviews: status.reviews?.map(r => reviewForSharedViewer(r)!) ?? status.reviews,
  });
}
const statusClients = new Map<WebSocket, StatusClientInfo>();
// A box without a known unix user yet (still provisioning, or a failed
// lookup) and a box that is not the client's both read as null; neither is
// final, so a null is re-checked after this long. A known user is kept.
const BOX_NULL_RECHECK_MS = 60_000;

/**
 * The unix user of one of this client's boxes, from the connect-time map or
 * a lookup for a box created since; a null answer (not theirs, or no user
 * reported yet) is kept only BOX_NULL_RECHECK_MS.
 */
async function ownedBoxUser(info: StatusClientInfo, instanceId: string, now = Date.now()): Promise<string | null> {
  const known = info.ownedBoxes.get(instanceId);
  if (known) return known;
  if (info.ownedBoxes.has(instanceId) && now - (info.boxCheckedAt.get(instanceId) ?? 0) < BOX_NULL_RECHECK_MS) return null;
  const box = await prismaIndex.instance.findFirst({ where: { id: instanceId, userId: info.userId }, select: { hostUnixUser: true } }).catch(() => null);
  info.ownedBoxes.set(instanceId, box?.hostUnixUser ?? null);
  info.boxCheckedAt.set(instanceId, now);
  return box?.hostUnixUser ?? null;
}

// Heartbeat every 25s so idle WebSockets stay alive through intermediaries
// (AWS ALB drops idle conns at 60s; Vite's dev proxy is similarly impatient).
// Browsers auto-respond to ws.ping() at the protocol level, so no frontend
// change needed. Mirrors the agent's own ping loop in agent/agent.js.
const WS_HEARTBEAT_MS = 25_000;

// Base64 of the 20 MiB image the per-user agent is willing to write to its
// clipboard mailbox. Anything larger is dropped before it reaches the agent.
const MAX_PASTE_IMAGE_B64_CHARS = 28 * 1024 * 1024;

function startHeartbeat(ws: WebSocket): void {
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const hb = setInterval(() => {
    if (!alive) {
      try { ws.terminate(); } catch {}
      return;
    }
    alive = false;
    try { ws.ping(); } catch {}
  }, WS_HEARTBEAT_MS);
  ws.once('close', () => clearInterval(hb));
}

wss.on('connection', (ws, req) => {
  const socketPath = new URL(req.url ?? '', 'http://localhost').pathname;
  const socketKind = wsKindForPath(socketPath, BASE_PATH, cliWsRoute(socketPath, BASE_PATH), isLocalPeer(req));
  const hostAgent = socketKind.kind === 'agent' && socketKind.client === 'host';
  if (hostAgent) hostAgentSockets.add(ws);
  // A draining process takes no new sockets; the client redials and the load
  // balancer, which no longer sends it here, picks the serving process. Not a
  // host agent: it dials loopback, which reaches only this process, so a
  // refusal would only bring it straight back. Counted as a refusal, not as an
  // open and a 4503 close, so those count the sockets the drain itself closes.
  if (!drain.isServing() && drainRefuses(hostAgent ? 'host-agent' : 'box-agent')) {
    recordWebSocketRefusal('draining', socketKind.kind, socketKind.client);
    ws.close(DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
    return;
  }
  // Before any other close below (a refused credential), so it is counted with its code.
  trackWebSocket(ws, socketKind.kind, socketKind.client);
  startHeartbeat(ws);

  const url = new URL(req.url ?? '', `http://localhost`);
  const path = url.pathname;
  // From the session cookie, or on the CLI's paths from the bearer the upgrade judged.
  const loggedInUserId = sessionUserId(req);
  if (loggedInUserId) trackUserSocket(loggedInUserId, ws);
  const cliRoute = cliWsRoute(path, BASE_PATH);

  // Terminal WebSocket: /termag/ws/terminal?session=username-project-agent
  // (the browser) or /termag/api/cli/v1/ws/terminal (the TUI's remote attach)
  if (path === `${BASE_PATH}/ws/terminal` || cliRoute === 'terminal') {
    if (!loggedInUserId) {
      ws.close(1008, 'login required');
      return;
    }

    const tmuxSession = url.searchParams.get('session');
    if (!tmuxSession) {
      ws.close(1008, 'session param required');
      return;
    }
    // The project id says what is attached; the session string is only
    // compared with the names rebuilt for that project (terminalSessionAccess).
    // There is no fallback that parses owner and project out of the session
    // string: every client has sent projectId since June 2026, and the parse
    // let a share on one project reach another's session, tmux reading `-t`
    // as a prefix and a pattern.
    const projectIdParam = url.searchParams.get('projectId');
    if (!projectIdParam) {
      ws.close(1008, 'project id required');
      return;
    }
    const workstreamParam = url.searchParams.get('workstream') || 'main';

    (async () => {
      const access = await terminalSessionAccess(loggedInUserId, projectIdParam, tmuxSession, workstreamParam);
      if ('refusal' in access) {
        console.log(`[TERMINAL] ${access.refusal}: ${tmuxSession} for project ${projectIdParam} (${workstreamParam})`);
        ws.close(1008, access.refusal);
        return;
      }
      const { project } = access;
      if (!access.isOwner) console.log(`[TERMINAL] Shared access: routing ${tmuxSession} for collaborator`);

      // Route via the project's box (if pinned) or the owner's legacy agent.
      const instanceId = project.instanceId;
      const agentConnected = instanceId
        ? isInstanceAgentConnected(instanceId)
        : isAgentConnected(project.userId);

      const refusal = terminalAttachRefusal(instanceId, await instanceStatus(instanceId), agentConnected, project);
      if (refusal?.kind === 'parked') {
        const { notice } = refusal;
        console.log(`[TERMINAL] Box ${instanceId} is ${notice.status}; refusing ${tmuxSession}`);
        ws.send(JSON.stringify(notice));
        ws.send(JSON.stringify({ type: 'output', data: `\r\n${notice.message}\r\n` }));
        ws.close(TERMINAL_BOX_PARKED_CLOSE_CODE, `box ${notice.status}`);
        return;
      }
      // A plain 1008 close: today's browser backs off and reattaches, which
      // lands once the project is ready.
      if (refusal?.kind === 'setup') {
        console.log(`[TERMINAL] Project ${project.id} setup is ${refusal.refusal.setupStatus}; refusing ${tmuxSession}`);
        ws.send(JSON.stringify({ type: 'output', data: `\r\n${refusal.refusal.message}\r\n` }));
        ws.close(1008, `project setup ${refusal.refusal.setupStatus}`);
        return;
      }
      if (refusal) {
        const where = instanceId ? `box ${instanceId}` : project.ownerUsername;
        console.log(`[TERMINAL] Agent not connected for ${where}`);
        ws.send(JSON.stringify({
          type: 'output',
          data: `\r\nAgent not connected${instanceId ? ' for this box' : ''}.\r\n`,
        }));
        ws.close(1008, 'agent not connected');
        return;
      }

      const initCols = parseInt(url.searchParams.get('cols') || '', 10) || 80;
      const initRows = parseInt(url.searchParams.get('rows') || '', 10) || 24;

      // A terminal slot past the ctrl pane is created on
      // demand: its tab may outlive its pane (box stop, killed shell), and
      // nothing else recreates it — the agent workflow's launchers only know
      // the agent and ctrl (slot 1) sessions. Same RPCs routes/terminalSlots.ts
      // adds a tab with (every deployed agent has them); has-session first, so
      // a live pane is never disturbed. A create that loses a race (a TUI and a
      // browser attaching a brand-new slot at once) fails here once and the
      // client's backoff reattaches to the pane the other caller created.
      if (access.role === 'ctrl' && (access.slot ?? 1) >= 2) {
        const host = { userId: project.userId, instanceId };
        const has = await sendForProject(host, 'tmux-has-session', { sessionName: exactPaneTarget(access.session) }, 5000).catch(() => null);
        if (!has?.exists) {
          const dirRow = await prismaIndex.project.findUnique({
            where: { id: project.id },
            select: { name: true, user: { select: { unixUsername: true } }, instance: { select: { hostHome: true } } },
          });
          if (!dirRow) throw new Error('project not found');
          await sendForProject(host, 'tmux-create', { sessionName: access.session, cwd: projectDirFor(dirRow, await checkoutNameOf(project.id, workstreamParam)) }, 15000);
          console.log(`[TERMINAL] Created missing terminal slot ${access.session} on attach`);
        }
      }

      console.log(`[TERMINAL] Routing ${tmuxSession} via ${instanceId ? `instance ${instanceId}` : project.ownerUsername} (${initCols}x${initRows})`);
      try {
        const onData = (msg: any) => {
          if (ws.readyState === WebSocket.OPEN) {
            if (msg.type === 'terminal-data') {
              ws.send(JSON.stringify({ type: 'output', data: msg.data }));
            } else if (msg.type === 'terminal-exit') {
              ws.send(JSON.stringify({ type: 'exit' }));
            } else if (msg.type === TERMINAL_AGENT_GONE) {
              // The box agent's socket dropped and its PTY with it. Close this
              // one so the pane dials again and reattaches once the agent is
              // back, rather than typing into a stream nothing reads.
              ws.close(TERMINAL_AGENT_GONE_CLOSE_CODE, 'box agent disconnected');
            }
          }
        };
        const streamId = instanceId
          ? await requestInstanceTerminalStream(instanceId, tmuxSession, initCols, initRows, onData)
          : await requestTerminalStream(project.userId, tmuxSession, initCols, initRows, onData);

        // A browser that left during the attach has already fired 'close', so
        // no listener below would ever tell the agent to drop its PTY.
        if (ws.readyState !== WebSocket.OPEN) {
          closeTerminalStream(streamId);
          return;
        }

        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'input' && msg.data !== undefined) {
              sendTerminalInput(streamId, msg.data);
            } else if (msg.type === 'paste-image' && typeof msg.data === 'string') {
              if (msg.data.length <= MAX_PASTE_IMAGE_B64_CHARS) {
                sendTerminalPasteImage(streamId, msg.data);
              }
            } else if (msg.type === 'resize' && msg.cols && msg.rows) {
              sendTerminalResize(streamId, msg.cols, msg.rows);
            } else if (msg.type === 'mouse' && msg.enabled !== undefined) {
              sendTerminalMouse(streamId, msg.enabled);
            }
          } catch { /* ignore */ }
        });

        ws.on('close', () => {
          closeTerminalStream(streamId);
        });
      } catch (err) {
        console.error(`[TERMINAL] Agent routing failed for ${tmuxSession}:`, (err as Error).message);
        ws.send(JSON.stringify({ type: 'output', data: '\r\nFailed to connect through agent.\r\n' }));
        ws.close(1011, 'agent error');
      }
    })().catch((err) => {
      console.error(`[TERMINAL] Terminal routing failed:`, (err as Error).message);
      ws.close(1011, 'lookup error');
    });
    return;
  }

  // Browser pane WebSocket:
  // /termag/ws/browser?projectId=&workstream=&url=&width=&height=
  if (path === `${BASE_PATH}/ws/browser`) {
    handleBrowserPaneSocket(ws, url, loggedInUserId).catch((err) => {
      console.error('[BROWSER-PANE] socket failed:', (err as Error).message);
      try { ws.close(1011, 'lookup error'); } catch { /* already closed */ }
    });
    return;
  }

  // Status WebSocket: /termag/ws/status (the browser) or
  // /termag/api/cli/v1/ws/status (the TUI) — receives status push events
  if (path === `${BASE_PATH}/ws/status` || cliRoute === 'status') {
    if (!loggedInUserId) {
      ws.close(1008, 'login required');
      return;
    }

    prismaIndex.user.findUnique({ where: { id: loggedInUserId } }).then(async (user) => {
      if (!user) {
        ws.close(1008, 'unknown user');
        return;
      }

      // What reaches this user through sharing (services/statusAudience.ts). A change made while this socket is still
      // connecting reaches no socket yet, so one seen since (shareChangeEpoch) re-reads the scope once it is
      // registered: a member removed meanwhile never gets frames on a stale grant (Devin, #2690).
      const epoch = shareChangeEpoch();
      const scope = await loadSharedScope(user.id);
      const boxes = await prismaIndex.instance.findMany({ where: { userId: user.id }, select: { id: true, hostUnixUser: true } });
      const ownedBoxes = new Map(boxes.map(b => [b.id, b.hostUnixUser]));
      const checkedAt = Date.now();

      const clientInfo: StatusClientInfo = { ...scope, userId: user.id, unixUsername: user.unixUsername, sharedCheckedAt: checkedAt, ownedBoxes, boxCheckedAt: new Map(boxes.map(b => [b.id, checkedAt])) };
      statusClients.set(ws, clientInfo);
      if (shareChangeEpoch() !== epoch) void startSharedRefresh(clientInfo);
      void noteNeedsYouReader(user.id);
      console.log(`[STATUS] Client connected for ${user.unixUsername} (shared owners: [${scope.sharedOwners.join(',')}], total: ${statusClients.size})`);

      // Send current statuses for this user so the client starts with the right state.
      for (const [key, status] of getAllStatuses()) {
        const { session, instanceId } = parseStatusKey(key);
        const route = statusRoute(clientInfo, session, instanceId);
        if (route === 'own' || (route === 'runner' && isOwnRunnerSessionStatus(session, instanceId, ownedBoxes))) {
          ws.send(statusFrame(session, status));
        } else if (route === 'shared') {
          // The scope was read just now. Same stripping as the live fan-out.
          ws.send(sharedStatusPayload(session, status));
        }
      }

      // Application-level heartbeat. The protocol-level ping above keeps the
      // connection alive and lets the SERVER notice a dead browser, but browser
      // JavaScript cannot observe pings, so a page whose network silently died
      // (VPN drop = half-open TCP, no FIN ever arrives) sees an open, quiet
      // socket forever and keeps rendering stale statuses. A visible message on
      // the same cadence gives the client something to time out on.
      const appHb = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try { ws.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() })); } catch {}
      }, WS_HEARTBEAT_MS);
      ws.once('close', () => clearInterval(appHb));
    }).catch(() => {
      ws.close(1008, 'auth error');
    });


    ws.on('close', () => {
      statusClients.delete(ws);
      console.log(`[STATUS] Client disconnected (total: ${statusClients.size})`);
    });
    return;
  }

  // Agent WebSocket: /termag/ws/agent, Authorization: Bearer tmag_xxx (or the
  // legacy ?token=tmag_xxx, see auth/agentWsToken.ts)
  if (path === `${BASE_PATH}/ws/agent`) {
    agentSockets.add(ws);
    // Every 1008 here is logged with why and whose (services/agentWsRefusals.ts), never the token.
    const agentVersion = agentVersionFromHeaders(req.headers);
    // The real caller, not the nginx gateway: behind nginx every socket peer is
    // loopback, which would group rowless refusals of one cause across boxes
    // (services/agentWsRefusals.ts RefusalThrottle) and log the proxy instead.
    const peer = peerAddress(req) || null;
    const refuse = (reason: string, r: Omit<AgentWsRefusal, 'reason' | 'agentVersion' | 'peer'>) => {
      recordAgentWsRefusal({ ...r, reason, agentVersion, peer });
      ws.close(1008, reason);
    };
    const presented = agentWsToken(req.headers, url);
    if ('refusal' in presented) {
      if (presented.refusal === QUERY_TOKEN_REFUSAL) {
        agentTokenForms.refused();
        console.warn('[AGENT-WS] refused a token in the query string (AGENT_WS_QUERY_TOKEN=false)');
      }
      refuse(presented.refusal, { cause: presented.refusal === QUERY_TOKEN_REFUSAL ? 'query-token' : 'missing-token' });
      return;
    }
    const { token, form } = presented;
    let tokenId: string | null = null;
    holdFramesUntilReady(ws, async () => {
      const checked = await checkAgentToken(token);
      if (!checked.ok) {
        const row = 'row' in checked ? checked.row : null;
        refuse(TOKEN_REFUSAL_REASONS.invalidOrRevoked, {
          cause: checked.cause,
          tokenId: row?.id, userId: row?.userId, unixUser: row?.unixUser, instanceId: row?.instanceId,
          revokedAt: row?.revokedAt, expiresAt: row?.expiresAt,
        });
        return;
      }
      const result = checked.value;
      tokenId = result.token.id;
      const who = { tokenId, userId: result.user?.id ?? null, unixUser: result.user?.unixUsername ?? null, instanceId: result.instance?.id ?? null };
      // Only agent-scoped tokens may register as an agent. An admin token
      // that reached here would evict the user's real agent (agentRegistry
      // replaces the agent for the same key) — refuse instead.
      if (!acceptsScope('agentSocket', result.token.scope)) {
        refuse(TOKEN_REFUSAL_REASONS.wrongScope, { cause: 'wrong-scope', ...who });
        return;
      }
      if (result.instance?.status === QUARANTINED) {
        refuse('box is quarantined', { cause: 'quarantined', ...who });
        return;
      }
      // A box token works only from its own box, where the peer can say
      // (services/boxSourceBinding.ts).
      const bound = await bindDirectRequest('AGENT-WS', req, result.instance, result.user);
      if (!bound.ok) {
        refuse('box token used from another address', { cause: 'source-binding', ...who });
        return;
      }
      // result.instance is null for legacy per-user tokens, non-null for
      // instance-bound tokens minted by POST /api/instances. result.user is
      // null for a warm-pool token whose box has no owner yet. Neither one
      // (registerAgent would close it too) is refused here, so it is logged.
      if (!result.user && !result.instance) {
        refuse(TOKEN_REFUSAL_REASONS.noOwner, { cause: 'no-owner', tokenId });
        return;
      }
      const n = agentTokenForms.connected(ws, form, { userId: who.userId, instanceId: who.instanceId });
      ws.once('close', () => agentTokenForms.closed(ws));
      if (form === 'query') {
        console.warn(`[AGENT-WS] agent for ${who.instanceId ? `instance ${who.instanceId}` : `user ${who.userId}`} sent its token in the query string (${n} query-form connects since start); update its agent`);
      }
      registerAgent(result.user, ws, result.instance);
    }).catch((err) => {
      refuse('auth error', { cause: 'auth-error', tokenId });
      console.warn('[AGENT-WS] auth error:', (err as Error)?.message);
    });
    return;
  }

  ws.close(1008, 'unknown path');
});

// A turn starting, running or ending moves the session's last activity (Workstream.lastActivityAt).
setStatusActivityCallback(noteSessionActivity);

// Push status changes to all connected status clients
setStatusChangeCallback((sessionName: string, instanceId: string | null) => {
  const status = getStatus(sessionName, instanceId);
  const payload = statusFrame(sessionName, status);
  // A collaborator gets only the sessions of the projects shared with them
  // (statusRoute, services/statusAudience.ts), and those without the
  // milestone's PR URL (the prompt still works) or the review's: the owner
  // gets the full payload. The stripping dates from when this fan-out went to
  // anyone sharing any project with the owner; GET /api/sessions carries the
  // URL for the projects a collaborator has.
  const sharedPayload = status.milestone || status.review || status.reviews?.length ? sharedStatusPayload(sessionName, status) : payload;
  // Every fan-out, so a debug line (TERMAG_DEBUG=STATUS): it was the single
  // largest source of journal records shipped to Observability.
  debugLog('STATUS', () => `Push ${sessionName} to ${statusClients.size} clients`);
  for (const [client, clientInfo] of statusClients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    switch (statusRoute(clientInfo, sessionName, instanceId)) {
      case 'own':
        client.send(payload);
        break;
      case 'shared':
      case 'recheck':
        // In the scope, or a sharer's session outside it (maybe a workstream
        // made since it was read): either way only a fresh scope decides.
        sendThroughShare(clientInfo, () => statusRoute(clientInfo, sessionName, instanceId) === 'shared', () => {
          if (client.readyState === WebSocket.OPEN) client.send(sharedPayload);
        });
        break;
      case 'runner':
        // A cloud session's runner on one of this client's boxes, named after
        // the box's unix user. The box map may lack a box created since the
        // client connected, or hold a null for one still provisioning; the
        // lookup fills it in, and a null is re-checked after a minute.
        void ownedBoxUser(clientInfo, instanceId!).then(hostUser => {
          if (hostUser && isOwnRunnerSessionStatus(sessionName, instanceId, clientInfo.ownedBoxes) && client.readyState === WebSocket.OPEN) client.send(payload);
        });
        break;
    }
  }
});

// Cloud-session changes (a spawn outcome, a box's started/title/ended report,
// a lost sweep) go to the owner's status clients only: sessions are personal,
// not shared with project collaborators. The browser refetches the list.
// Simple-UI chat events (services/chatRunner.ts) carry prompts and file
// contents, so they go to the project's owner and the users this project is
// shared with, and the joined members of that one chat (mayReceiveChat, the
// scope's memberChats), never by the session-name prefix. The box owner's seat
// spend (ownerOnlyChatEvent) goes to the owner alone.
setChatPushCallback(({ owner, workstreamId, payload }) => {
  // A seat reading is remembered for the owner's spend pace (GET /api/usage/pace).
  void noteSeatReading(owner, payload.event);
  const body = JSON.stringify(payload);
  const chat = { owner, projectId: payload.projectId, workstreamId };
  for (const [client, clientInfo] of statusClients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    const route = chatPushRoute(payload.event, owner, clientInfo.unixUsername);
    if (route === 'owner') client.send(body);
    else if (route === 'share') sendThroughShare(clientInfo, () => mayReceiveChat(chat, clientInfo), () => {
      if (client.readyState === WebSocket.OPEN) client.send(body);
    });
  }
});

// A share accepted, revoked or left (routes/sharing.ts): the sockets it
// touches re-read their scope now, after any read already in flight, and get
// the current statuses it newly admits and a `status-gone` for each session it
// drops (shareChangeFrames), so an accepted share shows on a page that is
// already open and a revoked one stops, and clears, at once. Pushes in the
// meantime wait for the read (sendThroughShare).
setShareChangeCallback((change) => {
  for (const [client, clientInfo] of statusClients) {
    if (!shareChangeTouches(change, clientInfo)) continue;
    const before = clientInfo.sharedStatusKeys;
    void startSharedRefresh(clientInfo, clientInfo.sharedRefresh).then(() => {
      if (client.readyState !== WebSocket.OPEN) return;
      const { admitted, gone } = shareChangeFrames(before, clientInfo.sharedStatusKeys, getAllStatuses());
      for (const [key, status] of admitted) client.send(sharedStatusPayload(parseStatusKey(key).session, status));
      for (const key of gone) client.send(JSON.stringify({ type: 'status-gone', ...parseStatusKey(key) }));
    });
  }
});
startChatRelay();
// Every process: a turn end and a box's connect arrive where the box's socket is.
startChatTranscriptSync();
startChatResumeRestores();
// Project files and My files on each capable box's hello.
startProjectFilesGrants();
startHeldDelivery(deliverHeldMessage);
// Every process: it follows the chats its own boxes relay.
startIdleCompaction(chatContextFor);
// The ask finish notice reaches a chat through the chat send path (services/askNoticeSweep.ts).
setAskNoticeChatSender(sendAskNotice);
// Session follow's updates go to the following chat (services/prFollowDeliver.ts).
setFollowChatSender(sendFollowUpdate);
setFollowDelivery((rows, now) => deliverFollowUpdate(rows, now));
// Every process, for the same reason: a chat's PRs, linked to its workstream (services/chatPrLinks.ts).
startChatPrLinks();
// A session follows the PRs it opens (services/prFollowAuto.ts), behind session-follow-enabled.
startAutoFollow();
// Every process: a PR a session opens is linked to the attempts that made it (services/runLedger/store.ts), behind run-ledger-enabled.
startRunLedgerLinks();
// Every process too: a PR a session opens or changes, to its owner's browsers now (services/prLiveUpdates.ts).
startPrLiveUpdates(async userId => {
  const pipeline = await reloadPipelineForUser(userId);
  return pipeline && pipeline.lanes.flatMap(l => l.rows).flatMap(r => (r.kind === 'pr' && r.repo && r.number != null ? [{ repo: r.repo, number: r.number }] : []));
});
// Every process: a run's turn ends on whichever process relays its box.
startAutomationCompletion();
// Every process: a step's run that ended with no result fails its step (services/agentProcesses/steps.ts).
startAgentStepCompletion();
// Every process: what agent processes wait on a person for, to that person's browsers here when it changes
// (services/agentProcesses/needsYouFeed.ts). It looks at the engine only while someone is connected.
startNeedsYouFeed(() => new Set([...statusClients.values()].map(c => c.userId)));

// One of this user's projects or boxes was made, renamed, archived, powered or
// terminated (the browser, the CLI, a spawn, a sweep): their tabs refetch that
// list. Owner only.
// A burst (box, project, then workstream within seconds) is one reload per
// half second per list, not one per write.
setWorkspaceChangeCallback(coalesceWorkspaceChanges((ownerId, what) => {
  const payload = JSON.stringify({ type: 'workspace', what });
  for (const [client, clientInfo] of statusClients) {
    if (client.readyState === WebSocket.OPEN && clientInfo.userId === ownerId) client.send(payload);
  }
}, 500));
// A resize's phases (services/boxResize.ts), to the box owner's and the
// actor's (an admin's) status sockets on this process; other processes' tabs
// read the phase from the row when the workspace change makes them reload.
// The idle sweep holds a box while its disk grows (services/boxDiskBusy.ts).
registerDiskGrowBusyCheck();

setBoxResizePush((frame, userIds) => {
  const payload = JSON.stringify(frame);
  for (const [client, clientInfo] of statusClients) {
    if (client.readyState === WebSocket.OPEN && userIds.includes(clientInfo.userId)) client.send(payload);
  }
});
// Every project, workstream, workflow or share write that changes the list
// tells its owner and collaborators, whichever path made it.
// A span per Prisma operation, outermost, when the tracer is on (services/tracing/prismaSpans.ts).
if (tracingRegistered()) installOperationSpans(prismaIndex);
installWorkspaceWriteNotifier(prismaIndex);

// A space file put, moved or removed, heard from whichever process recorded it
// (services/spaces/spaceFileBus.ts): to the status sockets of people who can
// read the space (spaceFileFeed.ts).
function spaceFileClients() {
  return [...statusClients].filter(([ws]) => ws.readyState === WebSocket.OPEN)
    .map(([ws, info]) => ({ userId: info.userId, send: (frame: string) => { try { ws.send(frame); } catch {} } }));
}
let stopSpaceFileFeed: (() => void) | null = null;
// Page comments, to the same sockets under the same check (services/pageComments/pageCommentFeed.ts).
let stopPageCommentFeed: (() => void) | null = null;
// The inbox's live frame, to the person's own sockets (services/commentNotifications/notificationFeed.ts).
let stopNotificationFeed: (() => void) | null = null;
let stopSentSettle: (() => void) | null = null;
let stopSuspendListener: (() => void) | null = null;

setCloudSessionChangeCallback((owner, sessionId) => {
  const payload = JSON.stringify({ type: 'claude-session', sessionId, at: new Date().toISOString() });
  for (const [client, clientInfo] of statusClients) {
    if (client.readyState === WebSocket.OPEN && clientInfo.unixUsername === owner.unixUsername) client.send(payload);
  }
});

// --- Start ---
// The running commit is read now, before a checkout update can move HEAD
// under a process still running the old code.
void termagVersion().then(v => console.log(`[VERSION] termag ${v.sha?.slice(0, 12) ?? 'unknown'} (${v.source})`));

// Status is hydrated before listening, so the first /ws/status client already
// gets the pre-restart pills. A database error starts with an empty map. With
// the lease, hydrate arms no timers: they start once this process serves and
// has re-read the table (services/statusTakeover.ts).
if (leaseConfig) setStatusTimersSuspended(true);
let stopProjectClone: (() => void) | null = null;
let stopProjectEnvironment: (() => void) | null = null;
let stopEnvPool: (() => void) | null = null;
let stopWorkspaceSetup: (() => void) | null = null;
let stopChatGate: (() => void) | null = null;
let stopEventLoopMonitor: (() => void) | null = null;
// Working time banks by each person's day, so their zones are in before
// anything can bank: a span hydration banks late, or the first hook.
// Secrets Manager's values (services/secrets.ts) are in before anything serves; the Google
// strategy is rebuilt when its secret was read or rotated, since it takes the secret at construction.
const secretsOptions: LoadOptions = { onChange: name => { if (name === 'GOOGLE_CLIENT_SECRET') configurePassport(); } };
loadSecrets({ ...secretsOptions, startup: true })
  // SESSION_SECRET_ARN set and nothing readable: refuse to start rather than sign with a fallback.
  .catch(err => { console.error(`[SECRETS] ${(err as Error).message}; exiting`); process.exit(1); })
  .then(() => { startSecretsRefresh(secretsOptions); })
  .then(() => loadUserTimeZones())
  .catch((err: Error) => console.warn(`[WORKTIME] could not load time zones, banking by the orchestrator's day: ${err.message}`))
  .then(() => hydrateStatuses())
  .then(n => console.log(`[STATUS] hydrated ${n} session status(es) from session_statuses`))
  .catch(err => console.error('[STATUS] hydrate failed, starting empty:', (err as Error).message))
  // Before listening, so the probe cannot pass and traffic cannot arrive until
  // it is done: a deploy's reconnect burst otherwise meets cold Prisma
  // connections and a cold KMS client, which is what made those requests take
  // 4 to 20 s (chat-load-latency). Best-effort and time-bounded; it never throws.
  .then(() => runStartupWarmup(defaultWarmupTasks()))
  .finally(() => server.listen(PORT, BIND_HOST, () => {
  console.log(`termag backend running on ${BIND_HOST ?? '*'}:${PORT} at ${BASE_PATH}`);
  stopProjectClone = startProjectClone();
  stopProjectEnvironment = startProjectEnvironment();
  stopEnvPool = startEnvPool();
  stopWorkspaceSetup = startWorkspaceSetup();
  stopChatGate = startChatGate();
  startAskReplies();
  // A space orchestrator turn's text and end, to the process its Slack turn waits in (services/spaceSlack/relay.ts).
  stopSpaceTurnRelay = startSpaceTurnRelay({
    publish: async p => { await prismaIndex.$executeRaw`SELECT pg_notify(${SPACE_TURN_CHANNEL}, ${p})`; },
    listen,
  });
  stopSpaceFileFeed = startSpaceFileFeed(spaceFileClients);
  stopPageCommentFeed = startPageCommentFeed(spaceFileClients);
  stopNotificationFeed = startNotificationFeed(spaceFileClients);
  stopSentSettle = startSentSettle();
  stopSuspendListener = startSuspendListener();
  startAskQueue();
  startHumanActivityTracker();
  startWarpSampler();
  startContextSampler();
  if (leaseConfig) {
    const { holderId, label } = newHolder();
    lease = new OrchestratorLease({
      store: prismaLeaseStore, holderId, label, config: leaseConfig,
      onServe: () => drain.serve(),
      onDrain: () => drain.drain(),
    });
    lease.start().catch(err => console.error('[LEASE] start failed:', err));
  } else {
    drain.serve();
  }
  // The hello's capability bound, held and reapplied to connected agents when
  // it changes (services/helloCapabilitiesLimit.ts): watched before the client
  // exists, and read once more when init settles, since a client can be ready
  // before its ready event has a listener.
  const refreshCapabilityBound = watchMaxCapabilities(reapplyCapabilityBound);
  initFeatureFlags().catch(err => console.error('[LD] init failed:', err)).finally(refreshCapabilityBound);
  // Which product events are also spans (services/productEventSpans.ts), for the
  // service context, once the flags are read and on each change: read on every
  // event, so held.
  onFlagsReady(() => void setProductEventSpansFlag(
    async () => jsonVariationForContext('product-event-spans', serviceFlagContext(await termagVersion().then(v => v.sha, () => null), deploymentEnvironment()), null),
    listener => onFlagUpdate(['product-event-spans'], listener),
  ));
  startBazelCacheDelivery();
  startCliGoDelivery();
  // OpenTelemetry metrics and logs, when there is somewhere to send them (services/otel.ts).
  // The collector's config can appear after listen: initOtel retries until it is, and
  // these gauges register when the providers do, whenever that turns out to be.
  initOtel(process.env, () => {
    registerSpawnGauges(); registerDbPoolGauges(getPool); registerPoolAcquireMetrics();
    registerEventLoopGauges(() => (drain.isServing() ? 'serving' : 'draining'));
  });
  // The event-loop stall record, and the stall's stack behind eventloop-stall-profile-seconds (off by default).
  const stopStallMonitor = startEventLoopMonitor({
    registry: inflightRequests,
    role: () => (drain.isServing() ? 'serving' : 'draining'),
  });
  const stopStallStack = startStallStackWatchdog({
    minStallSeconds: async () => numberVariationForContext('eventloop-stall-profile-seconds',
      serviceFlagContext(await termagVersion().then(v => v.sha, () => null), deploymentEnvironment()), 0),
    // The first read can run before the client has its flags (the SDK serves the fallback then).
    watchFlag: refresh => { onFlagsReady(refresh); onFlagUpdate(['eventloop-stall-profile-seconds'], refresh); },
  });
  stopEventLoopMonitor = () => { stopStallMonitor(); stopStallStack(); };
  syncAdminBootstrap().catch(err => console.error('[ADMIN] bootstrap failed:', err));
}));

function shutdown() {
  console.log('termag shutting down...');
  stopEventLoopMonitor?.();
  lease?.stop();
  stopProjectClone?.();
  stopProjectEnvironment?.();
  stopEnvPool?.();
  stopWorkspaceSetup?.();
  stopChatGate?.();
  stopPowerSweep();
  stopProvisioningSweep();
  stopTmuxPoller();
  stopReviewSweep();
  stopChatStatusSweep();
  stopHumanActivityTracker();
  stopWarpSampler().catch(() => {});
  stopContextSampler().catch(() => {});
  stopTokenUsageSampler().catch(() => {});
  stopWarmPoolReconciler();
  stopCloudSessionSweeps();
  stopBoxUpdateSweep();
  stopToolAutoUpdateSweep();
  stopOrchestratorClaudeSweep();
  stopAskSweep();
  stopAskNoticeSweep();
  stopPrFollowWatch();
  stopAskReplies();
  stopSpaceTurnRelay?.();
  stopSpaceFileFeed?.();
  stopPageCommentFeed?.();
  stopNotificationFeed?.();
  stopSentSettle?.();
  stopSuspendListener?.();
  stopAskQueue();
  stopBriefingScheduler();
  stopLifecycleSweep();
  stopPreviewShareSweep();
  stopPreviewLinkSweep();
  stopNotificationSweep();
  stopArchivedTeamCheckoutSweep();
  // The external-task worker stops fetching and finishes the poll in flight, so a step it locks is handled before
  // the exit (worker/loop.ts, SHUTDOWN_WORKER_WAIT_MS). The creator sweep stops now, and the flag source closes only
  // once the worker has stopped: a closed client serves fallbacks, and neither may read one as a creator's flag.
  stopAgentStepHeartbeat();
  const workerStopped = stopAgentProcessWorker(SHUTDOWN_WORKER_WAIT_MS).catch(() => {});
  const ldClosed = workerStopped.then(() => closeFeatureFlags()).catch(() => {});
  // Close all WebSocket connections so the process can exit. A process that
  // was displaced (another one serves) closes with the drain code, which
  // agents and browsers redial at once.
  const displaced = leaseConfig !== null && !drain.isServing();
  // Forwards first, and before OTel's last export: each one's close is logged
  // and counted now, since the process won't wait out the handshakes.
  if (displaced) cliForward.closeAll(FORWARD_DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
  else cliForward.closeAll(1001, 'server shutting down');
  const otelFlushed = shutdownOtel().catch(() => {});
  for (const client of wss.clients) {
    // A host agent gets 1001 even when displaced: only this host could answer it.
    const { code, reason } = shutdownClose(drainRole(client), displaced);
    client.close(code, reason);
  }
  for (const client of t3RelayWss.clients) {
    if (displaced) client.close(RELAY_REDIAL_CLOSE_CODE, DRAIN_CLOSE_REASON);
    else client.close(1001, 'server shutting down');
  }
  for (const client of forwardWss.clients) {
    if (displaced) client.close(FORWARD_DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
    else client.close(1001, 'server shutting down');
  }
  previewHost.closeAll(displaced ? RELAY_REDIAL_CLOSE_CODE : 1001, displaced ? DRAIN_CLOSE_REASON : 'server shutting down');
  previewHost.stop();
  // A box's tunnel ends with the relayed socket it carries; these are the rest.
  for (const tunnel of agentTunnelWss.clients) tunnel.close(1001, 'server shutting down');
  wss.close();
  t3RelayWss.close();
  forwardWss.close();
  previewWss.close();
  agentTunnelWss.close();
  // Agent turns in Slack are stopped with a "termag restarted" note, which needs
  // a moment to post; the exit waits for it, within the 5-second limit below.
  const agentRunsStopped = stopAgentRunsForRestart(4000)
    .then(n => { if (n) console.log(`[AGENT] stopped ${n} agent run(s) for the restart`); })
    .catch(() => {});
  // The last spans, logs and metrics go out too, capped at 2 s, inside the
  // 5 s force exit below and systemd's TimeoutStopSec.
  const otelFlushedOrTimedOut = Promise.race([otelFlushed, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
  server.close(() => {
    void Promise.all([agentRunsStopped, workerStopped, ldClosed, otelFlushedOrTimedOut]).finally(() => process.exit(0));
  });
  // Force exit after 5 seconds if graceful shutdown hangs
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Prevent Slack Socket Mode errors from crashing the process
process.on('uncaughtException', (err) => {
  console.error('[WARN] Uncaught exception (staying alive):', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[WARN] Unhandled rejection (staying alive):', reason);
});
