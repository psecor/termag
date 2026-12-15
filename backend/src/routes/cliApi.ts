/**
 * /termag/api/cli/v1 — the `termag` CLI's API.
 *
 * Bearer-only. index.ts mounts it BEFORE the session, passport and ALB-bridge
 * middleware, so a cookie or an `x-amzn-oidc-data` header can never
 * authenticate here (audit F3, F7), and this is the one prefix the ALB lets
 * past Okta: from the internet only with a JWT its jwt-validation action
 * accepts, except POST /token and GET /jwks.json, which are public. Every
 * route is listed explicitly; never mount another router under it.
 *
 * The one sibling is routes/cliCredentials.ts, which index.ts mounts just ahead
 * of this router with the same bearer check.
 *
 * Accepted credentials:
 *   eyJ…     an access token (services/cliJwt.ts), minted from a device
 *            session by POST /token; what the CLI sends through the ALB
 *   tmcli_…  a device token minted by `termag login` (services/cliAuth.ts),
 *            the refresh token; accepted directly where there is no ALB
 *   tmag_…   an owner-bound, `agent`-scoped token, which is how the CLI on a
 *            box runs without logging in. Ownerless warm-pool tokens and
 *            `admin` tokens get 401 (services/cliStore.ts).
 *
 * The CLI's WebSockets (routes/cliWs.ts) sit under /api/cli/v1/ws/ and judge
 * their Authorization header with authenticateCliBearer below.
 *
 * Responses are a contract with shipped clients (services/cliViews.ts).
 */
import { Router, RequestHandler, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { mountCliTuiRoutes, type CliTui } from './cliTui';
import { mountCliPrsRoutes, type CliPrs } from './cliPrs';
import {
  AuthCodeStore,
  CLI_TOKEN_PREFIX,
  cliSessionAfterUse,
  cliSessionValidity,
  generateCliToken,
  sha256Hex,
  shouldTouch,
} from '../services/cliAuth';
import { isJwtShaped, type CliJwt } from '../services/cliJwt';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import { closeCliSocketsForSession } from './cliWs';
import { bindDirectRequest, directPeer, loadBindingBox, lookupFailedFor, peerCouldBeABox, viaBoxAlb, type BindingResult, type DirectRequest } from '../services/boxSourceBinding';
import { shapeDevices } from '../services/cliViews';
import { mountCliLifecycleRoutes, type CliLifecycle } from './cliLifecycle';
import { mountCliModelRoutes, type CliModels } from './cliModels';
import { mountCliAskRoutes, type CliAsk } from './cliAsk';
import { mountCliLaunchRoutes, type CliLaunch } from './cliLaunch';
import { mountCliSendRoutes, type CliSend } from './cliSend';
import { mountCliSpeechRoutes, type CliSpeech } from './cliSpeech';
import { mountCliPreviewLinkRoutes, type CliPreviewLinks } from './cliPreviewLinks';
import { mountCliPreviewShareRoutes, type CliPreviewShares } from './cliPreviewShares';
import { mountCliT3Routes, type CliT3 } from './cliT3';
import { mountCliWorktimeRoutes, type CliWorktime } from './cliWorktime';
import { mountCliSpendRoutes, type CliSpend } from './cliSpend';
import { mountCliBoxPlacementRoutes, type CliBoxPlacement } from './cliBoxPlacement';
import { mountCliSessionSearchRoutes, type CliSessionSearch } from './cliSessionSearch';
import { mountCliAutomationRoutes, type CliAutomations } from './cliAutomations';
import { SUSPENDED_MESSAGE } from '../services/ownerAccess';
import { mountCliBugReportRoutes, type CliBugReports } from './cliBugReports';
import { mountCliFeedbackRoutes, type CliFeedback } from './cliFeedback';
import { mountCliAgentProcessRoutes } from './agentProcesses';
import { mountCliAgentStepRoutes } from './cliAgentProcesses';
import { mountCliAgentProcessRecordRoutes } from './agentProcessRecords';
import type { RecordInputService } from '../services/agentProcesses/input';
import type { AgentSteps } from '../services/agentProcesses/attempts';
import type { AgentProcesses } from '../services/agentProcesses/processes';
import type { NeedsYou } from '../services/agentProcesses/userTasks';
import { mountCliMcpConnectorRoutes, type CliMcpConnectors } from './cliMcpConnectors';
import { mountCliBriefingRoutes, type CliBriefings } from './cliBriefings';
import { mountCliEnvironmentRoutes } from './cliEnvironments';
import type { EnvironmentsDeps } from './environments';
import { mountCliSessionSpaceRoutes, type CliSessionSpace } from './cliSessionSpace';
import { mountCliGithubRepoRoutes, type CliGithubRepos } from './cliGithubRepos';
import { mountCliGoLaptopRoutes, type CliGoLaptop } from './cliGoLaptop';
import { mountCliChatRead, type CliChatRead } from './cliChatRead';
import { mountCliChatRoutes, type CliChats } from './cliChats';
import { mountCliUserProjectRoutes, type CliUserProjects } from './cliUserProjects';
import { mountCliDesktopThreadRoutes, type CliDesktopThreads } from './cliDesktopThreads';
import type { CliFeatures } from './cliFeatures';
const NO_FEATURES: CliFeatures = {
  automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false,
  usageSpend: false, sessionSpend: false,
};

import { mountCliDotfilesRoutes, type CliDotfiles } from './cliDotfiles';
import { mountCliGithubAttachmentsRoutes, type CliGithubAttachments } from './cliGithubAttachments';
import { parseCliUsage } from '../services/cliUsage';
import { recordProductEvent } from '../services/productEvents';
import { setServerSpanAttributes, userSpanAttributes } from '../services/tracing/requestSpan';

export interface CliApiDeps {
  /** The TUI's routes (routes/cliTui.ts); unset in tests that don't need them. */
  tui?: CliTui;
  /** The desktop's PR page writes (routes/cliPrs.ts): deferrals and review groups. */
  prs?: CliPrs;
  store: CliStore;
  codes: AuthCodeStore;
  /** A promise because KMS keys load asynchronously at startup. */
  jwt: Promise<CliJwt>;
  now?: () => Date;
  lifecycle?: CliLifecycle;
  /** Agent-to-agent asks (routes/cliAsk.ts). */
  ask?: CliAsk;
  /** `termag send`: a message into one of the caller's own chat sessions (routes/cliSend.ts). */
  send?: CliSend;
  /** `termag launch`: a new session of the caller's own, started from theirs (routes/cliLaunch.ts). */
  launch?: CliLaunch;
  /** The desktop app's box bridge (routes/cliT3.ts); its relay is mounted separately, in index.ts. */
  t3?: CliT3;
  /** The desktop app's speech model for on-device dictation (routes/cliSpeech.ts). */
  speech?: CliSpeech;
  /** The desktop app's working time (routes/cliWorktime.ts). */
  worktime?: CliWorktime;
  /** The desktop app's spend, GET /api/usage/spend's (routes/cliSpend.ts). */
  spend?: CliSpend;
  /** The desktop app's Runs on: Auto (routes/cliBoxPlacement.ts), over GET /api/boxes/placement's read. */
  boxPlacement?: CliBoxPlacement;
  /** Pane text search for the desktop's "Search terminal output" (routes/cliSessionSearch.ts). */
  sessionSearch?: CliSessionSearch;
  /** The desktop app's preview shares (routes/cliPreviewShares.ts), over the browser routes' handlers. */
  previewShares?: CliPreviewShares;
  /** `termag preview publish|list|revoke` (routes/cliPreviewLinks.ts), over the browser routes' service. */
  previewLinks?: CliPreviewLinks;
  /** Automations (routes/cliAutomations.ts), over the web UI's own handlers. */
  automations?: CliAutomations;
  /** `termag process` (routes/agentProcesses.ts): agent processes, the browser's routes' service. */
  agentProcesses?: AgentProcesses;
  /** `termag process needs-you|answer|delegate|forward` (routes/agentProcesses.ts, services/agentProcesses/userTasks.ts). */
  needsYou?: NeedsYou;
  /** An agent step's tools (routes/cliAgentProcesses.ts); null with no engine. */
  agentSteps?: () => AgentSteps | null;
  /** `termag process input` (routes/agentProcessRecords.ts): a record added by hand. */
  agentProcessRecords?: RecordInputService;
  /** `termag bug report` (routes/cliBugReports.ts). */
  bugReports?: CliBugReports;
  /** `termag feedback` (routes/cliFeedback.ts). */
  feedback?: CliFeedback;
  /** `termag models` (routes/cliModels.ts): the models a person may pick, as the web's pickers list them. */
  models?: CliModels;
  /** The user's MCP broker connectors, read-only (routes/cliMcpConnectors.ts). */
  mcpConnectors?: CliMcpConnectors;
  /** The desktop app's briefing card (routes/cliBriefings.ts). */
  briefings?: CliBriefings;
  /** `termag environment` (routes/cliEnvironments.ts): true for the Prisma store, or deps of their own (tests). */
  environments?: EnvironmentsDeps | true;
  /** A session's space, for the box's memory hooks (routes/cliSessionSpace.ts). */
  sessionSpace?: CliSessionSpace;
  /** The prebuilt Go CLI for a laptop: the opt-in and the artifact's download link (routes/cliGoLaptop.ts). */
  cliGoLaptop?: CliGoLaptop;
  /** The desktop app's repository picker (routes/cliGithubRepos.ts). */
  githubRepos?: CliGithubRepos;
  /** The desktop app's sidebar: termag web's sessions and their history (routes/cliChats.ts). */
  chats?: CliChats;
  chatRead?: CliChatRead;
  /** The desktop app's projects, Project files and My files (routes/cliUserProjects.ts). */
  userProjects?: CliUserProjects;
  /** A person's Macs copying their Mac-only desktop threads (routes/cliDesktopThreads.ts). */
  desktopThreads?: CliDesktopThreads;
  /** What termag turns on for the person, in GET /whoami (routes/cliFeatures.ts). */
  features?: (user: CliUser) => Promise<CliFeatures>;
  /** The desktop app's Settings → Dotfiles (routes/cliDotfiles.ts). */
  dotfiles?: CliDotfiles;
  /** `termag pr attach` (routes/cliGithubAttachments.ts): PR screenshots uploaded to GitHub as the user. */
  githubAttachments?: CliGithubAttachments;
}

export type CliCredential =
  /**
   * `issuedOnBoxId`: the box the sign-in was made on, or null. Every process on
   * that box can read its token, so some routes treat it as narrower than a
   * laptop's (routes/cliPreviewLinks.ts).
   */
  | { kind: 'device'; sessionId: string; deviceName: string; expiresAt: Date; maxExpiresAt: Date; issuedOnBoxId: string | null;
    /** When the sign-in was made: before #1107 recorded `issuedOnBoxId`, a box's reads null too. */
    issuedAt?: Date }
  /** `tokenId`: the box's agent token, for the admin audit log (routes/cliBugReports.ts). */
  | { kind: 'box'; boxId: string | null; tokenId?: string };

export interface CliAuth {
  user: CliUser;
  credential: CliCredential;
}

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

function authRequired(res: Response, message: string): void {
  res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: message, code: 'auth_required' });
}

function devicesNeedSignIn(res: Response): void {
  res.status(403).json({
    error: "A box's own credentials cannot see or sign out your CLI sign-ins; run this on your laptop after `termag login`",
    code: 'box_credential',
  });
}

function userView(u: CliUser) {
  return { email: u.googleEmail, unixUsername: u.unixUsername, displayName: u.displayName };
}

export type CliBearerDeps = Pick<CliApiDeps, 'store' | 'jwt' | 'now'>;

export type CliBearerResult = { auth: CliAuth } | { error: string };

/**
 * Judge a raw bearer credential the way every /api/cli/v1 route does. Shared
 * with the CLI's WebSockets (routes/cliWs.ts), whose upgrade has no Express
 * request, so a revoked device sign-in is refused there on the same terms.
 */
export async function authenticateCliBearer(deps: CliBearerDeps, raw: string): Promise<CliBearerResult> {
  const now = deps.now ?? (() => new Date());
  if (!raw) return { error: 'Missing bearer token; run `termag login`' };

  let session: CliSessionRecord | null | undefined;
  if (raw.startsWith(CLI_TOKEN_PREFIX)) {
    session = await deps.store.findSessionByHash(sha256Hex(raw));
  } else if (isJwtShaped(raw)) {
    const claims = (await deps.jwt).verify(raw, now().getTime());
    session = claims && await deps.store.findSessionById(claims.jti);
    if (session && session.userId !== claims?.sub) session = null;
  }
  if (session !== undefined) {
    const at = now();
    if (!session) return { error: 'Unknown token; run `termag login`' };
    if (session.user.suspendedAt) return { error: SUSPENDED_MESSAGE };
    const validity = cliSessionValidity(session, at);
    if (!validity.valid) {
      return {
        error: validity.reason === 'revoked'
          ? 'This device was signed out; run `termag login`'
          : 'Sign-in expired; run `termag login`',
      };
    }
    if (shouldTouch(session.lastUsedAt, at)) {
      deps.store.touchSession(session.id, at).catch(() => {});
    }
    const after = cliSessionAfterUse(session, at);
    return {
      auth: {
        user: session.user,
        credential: {
          kind: 'device', sessionId: session.id, deviceName: session.deviceName,
          expiresAt: after.expiresAt, maxExpiresAt: after.maxExpiresAt, issuedOnBoxId: session.issuedOnBoxId ?? null,
          issuedAt: session.createdAt,
        },
      },
    };
  }

  if (raw.startsWith('tmag_')) {
    const agent = await deps.store.validateAgentToken(raw);
    if (agent) return { auth: { user: agent.user, credential: { kind: 'box', boxId: agent.instanceId, tokenId: agent.tokenId } } };
  }
  return { error: 'Invalid token; run `termag login`' };
}

/**
 * A box credential works only from its own box, where the peer can say
 * (services/boxSourceBinding.ts). Other credentials pass. Every route that
 * authenticates a CLI bearer, HTTP or socket upgrade, applies it.
 */
export async function bindCliBox(req: DirectRequest, auth: CliAuth): Promise<BindingResult> {
  const cred = auth.credential;
  if (cred.kind !== 'box' || !cred.boxId || !(viaBoxAlb(req) || peerCouldBeABox(directPeer(req)))) return { ok: true };
  let box: Awaited<ReturnType<typeof loadBindingBox>>;
  try {
    box = await loadBindingBox(cred.boxId);
  } catch (err) {
    return lookupFailedFor('CLI', cred.boxId, auth.user.id, err);
  }
  return bindDirectRequest('CLI', req, box, box?.user);
}

export function cliBearer(deps: CliBearerDeps): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const result = await authenticateCliBearer(deps, raw);
    if ('error' in result) { authRequired(res, result.error); return; }
    // A box credential works only from its own box, where the peer can say
    // (services/boxSourceBinding.ts).
    const bound = await bindCliBox(req, result.auth);
    if (!bound.ok) { res.status(403).json({ error: bound.message, code: 'box_token_elsewhere' }); return; }
    res.locals.cliAuth = result.auth satisfies CliAuth;
    // Who, on the request's server span, as requireAuth and the session's
    // user put it there for the browser: the CLI, TUI and desktop app alike.
    setServerSpanAttributes(req, userSpanAttributes(result.auth.user));
    next();
  });
}

export function cliApiRouter(deps: CliApiDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date());
  const bearer = cliBearer(deps);

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  if (deps.tui) mountCliTuiRoutes(router, deps.tui, bearer);
  if (deps.prs) mountCliPrsRoutes(router, deps.prs, bearer);

  // The ALB's jwt-validation action fetches this; it is public.
  router.get('/jwks.json', asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json((await deps.jwt).jwks());
  }));

  // Public at the ALB too: the CLI has no access token yet when it calls this.
  // authorization_code trades a one-time code from /auth/cli/authorize for a
  // device token and a first access token; refresh_token trades the device
  // token for a new access token, which counts as a use of the session.
  router.post('/token', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const at = now();
    if (body.grant_type === 'refresh_token') {
      const raw = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const session = raw.startsWith(CLI_TOKEN_PREFIX) ? await deps.store.findSessionByHash(sha256Hex(raw)) : null;
      const validity = session && cliSessionValidity(session, at);
      if (session?.user.suspendedAt) { authRequired(res, SUSPENDED_MESSAGE); return; }
      if (!session || !validity?.valid) {
        authRequired(res, validity?.reason === 'revoked'
          ? 'This device was signed out; run `termag login`'
          : 'Sign-in expired; run `termag login`');
        return;
      }
      await deps.store.touchSession(session.id, at);
      const after = cliSessionAfterUse(session, at);
      const access = await (await deps.jwt).issue(session.userId, session.id, at.getTime());
      res.json({
        accessToken: access.token,
        accessTokenExpiresIn: access.expiresIn,
        expiresAt: after.expiresAt.toISOString(),
        maxExpiresAt: after.maxExpiresAt.toISOString(),
      });
      return;
    }
    if (body.grant_type !== 'authorization_code') {
      res.status(400).json({ error: 'grant_type must be authorization_code or refresh_token', code: 'unsupported_grant_type' });
      return;
    }
    const grant = deps.codes.redeem(body.code as string, body.code_verifier as string, at.getTime());
    if (!grant) {
      res.status(400).json({ error: 'Invalid or expired code; run `termag login` again', code: 'invalid_grant' });
      return;
    }
    // Where the sign-in is made: a CLI on a box sends the box's own credential
    // with the exchange (`box_token`), and the session records that box. The
    // request's address can't tell (boxes reach the orchestrator through shared
    // NAT and the ALB), so this is the signal: the shipped CLI always sends it
    // on a box, and a token made without it needed a person to approve the
    // sign-in in their browser all the same. Any valid box credential marks it,
    // whoever owns the box: narrower is the safe side.
    const rawBox = typeof body.box_token === 'string' && body.box_token.startsWith('tmag_') ? body.box_token : null;
    const box = rawBox ? await deps.store.validateAgentToken(rawBox) : null;
    const { token, tokenHash, tokenPrefix } = generateCliToken();
    const session = await deps.store.createSession({
      userId: grant.userId, deviceName: grant.deviceName, tokenHash, tokenPrefix, now: at, issuedOnBoxId: box?.instanceId ?? null,
    });
    if (session.user.suspendedAt) {
      // Made before the user could be read, so end it at once; nothing is handed out.
      await deps.store.revokeSession(session.id, at);
      res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'user_suspended' });
      return;
    }
    const validity = cliSessionValidity(session, at);
    const access = await (await deps.jwt).issue(session.userId, session.id, at.getTime());
    res.status(201).json({
      token,
      tokenPrefix,
      accessToken: access.token,
      accessTokenExpiresIn: access.expiresIn,
      deviceName: session.deviceName,
      user: userView(session.user),
      expiresAt: validity.expiresAt.toISOString(),
      maxExpiresAt: validity.maxExpiresAt.toISOString(),
    });
  }));

  // `termag logout`: revoke the presented device token.
  router.delete('/token', bearer, asyncHandler(async (_req, res) => {
    const { credential } = cliAuth(res);
    if (credential.kind !== 'device') {
      res.status(400).json({ error: 'Box credentials are not a CLI sign-in and cannot be logged out', code: 'box_credential' });
      return;
    }
    await deps.store.revokeSession(credential.sessionId, now());
    closeCliSocketsForSession(credential.sessionId);
    res.status(204).end();
  }));

  // The desktop's Settings → CLI sign-ins: the web's /api/cli-devices, with
  // which one is the caller's own. A device sign-in only: a box's own token
  // never sees or signs out its owner's devices.
  router.get('/devices', bearer, asyncHandler(async (_req, res) => {
    const { user, credential } = cliAuth(res);
    if (credential.kind !== 'device') { devicesNeedSignIn(res); return; }
    const devices = shapeDevices(await deps.store.listDevices(user.id), now());
    res.json({ devices: devices.map(d => ({ ...d, current: d.id === credential.sessionId })) });
  }));

  router.delete('/devices/:id', bearer, asyncHandler(async (req, res) => {
    const { user, credential } = cliAuth(res);
    if (credential.kind !== 'device') { devicesNeedSignIn(res); return; }
    if (!await deps.store.revokeDevice(user.id, req.params.id, now())) {
      res.status(404).json({ error: 'Device not found', code: 'device_not_found' });
      return;
    }
    closeCliSocketsForSession(req.params.id);
    res.status(204).end();
  }));

  // `admin`: the termag desktop shows its Admin link to admins only (the page checks again).
  router.get('/whoami', bearer, asyncHandler(async (_req, res) => {
    const { user, credential } = cliAuth(res);
    const admin = deps.store.isAdmin ? await deps.store.isAdmin(user.id) : false;
    // A flag lookup that fails shows the feature as off, never fails the sign-in check.
    const features = deps.features ? await deps.features(user).catch(() => NO_FEATURES) : NO_FEATURES;
    res.json({
      user: { ...userView(user), admin },
      features,
      credential: credential.kind === 'device'
        ? {
          kind: 'device',
          deviceName: credential.deviceName,
          expiresAt: credential.expiresAt.toISOString(),
          maxExpiresAt: credential.maxExpiresAt.toISOString(),
        }
        : { kind: 'box', boxId: credential.boxId },
    });
  }));

  // The CLI's usage report (services/cliUsage.ts):
  // one per command run, recorded as the cli.command product event.
  router.post('/usage', bearer, (req, res) => {
    const parsed = parseCliUsage(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error, code: 'invalid_usage' }); return; }
    const { user, credential } = cliAuth(res);
    recordProductEvent('cli.command', { user: user.id, box: credential.kind === 'box' ? credential.boxId : null }, {
      ...parsed.detail, credential: credential.kind,
    });
    res.status(204).end();
  });

  router.get('/boxes', bearer, asyncHandler(async (_req, res) => {
    res.json({ boxes: await deps.store.listBoxes(cliAuth(res).user.id) });
  }));

  router.get('/projects', bearer, asyncHandler(async (_req, res) => {
    res.json({ projects: await deps.store.listProjects(cliAuth(res).user.id) });
  }));

  if (deps.lifecycle) mountCliLifecycleRoutes(router, deps.lifecycle, bearer);
  if (deps.ask) mountCliAskRoutes(router, deps.ask, bearer);
  if (deps.send) mountCliSendRoutes(router, deps.send, bearer);
  if (deps.launch) mountCliLaunchRoutes(router, deps.launch, bearer);
  if (deps.t3) mountCliT3Routes(router, deps.t3, bearer);
  if (deps.speech) mountCliSpeechRoutes(router, deps.speech, bearer);
  if (deps.worktime) mountCliWorktimeRoutes(router, deps.worktime, bearer);
  if (deps.spend) mountCliSpendRoutes(router, deps.spend, bearer, now);
  if (deps.boxPlacement) mountCliBoxPlacementRoutes(router, deps.boxPlacement, bearer);
  if (deps.sessionSearch) mountCliSessionSearchRoutes(router, deps.sessionSearch, bearer);
  if (deps.previewShares) mountCliPreviewShareRoutes(router, deps.previewShares, bearer);
  if (deps.previewLinks) mountCliPreviewLinkRoutes(router, deps.previewLinks, bearer);
  if (deps.automations) mountCliAutomationRoutes(router, deps.automations, bearer);
  if (deps.bugReports) mountCliBugReportRoutes(router, deps.bugReports, bearer, now);
  if (deps.feedback) mountCliFeedbackRoutes(router, deps.feedback, bearer, now);
  // The attempt routes first: `/agent-processes/:ref…` would otherwise take `attempts`.
  if (deps.agentSteps) mountCliAgentStepRoutes(router, deps.agentSteps, bearer);
  if (deps.agentProcessRecords) mountCliAgentProcessRecordRoutes(router, deps.agentProcessRecords, bearer);
  if (deps.agentProcesses) mountCliAgentProcessRoutes(router, deps.agentProcesses, bearer, deps.needsYou);
  if (deps.mcpConnectors) mountCliMcpConnectorRoutes(router, deps.mcpConnectors, bearer);
  if (deps.models) mountCliModelRoutes(router, deps.models, bearer);
  if (deps.sessionSpace) mountCliSessionSpaceRoutes(router, deps.sessionSpace, bearer);
  if (deps.githubRepos) mountCliGithubRepoRoutes(router, deps.githubRepos, bearer);
  if (deps.cliGoLaptop) mountCliGoLaptopRoutes(router, deps.cliGoLaptop, bearer);
  if (deps.briefings) mountCliBriefingRoutes(router, deps.briefings, bearer);
  if (deps.environments) mountCliEnvironmentRoutes(router, deps.environments === true ? undefined : deps.environments, bearer);
  if (deps.chatRead) mountCliChatRead(router, deps.chatRead, bearer);
  if (deps.chats) mountCliChatRoutes(router, deps.chats, bearer);
  if (deps.userProjects) mountCliUserProjectRoutes(router, deps.userProjects, bearer);
  if (deps.desktopThreads) mountCliDesktopThreadRoutes(router, deps.desktopThreads, bearer);
  if (deps.dotfiles) mountCliDotfilesRoutes(router, deps.dotfiles, bearer);
  if (deps.githubAttachments) mountCliGithubAttachmentsRoutes(router, deps.githubAttachments, bearer);

  router.use((_req, res) => {
    res.status(404).json({ error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' });
  });

  return router;
}

/**
 * /termag/api/cli-devices — the web UI's view of signed-in CLI devices.
 * Cookie-auth (normal API stack), so a device can be revoked from the browser.
 */
export function cliDevicesRouter(deps: { store: CliStore; now?: () => Date }): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date());

  router.get('/', requireAuth, asyncHandler(async (req, res) => {
    res.json(shapeDevices(await deps.store.listDevices(req.user!.id), now()));
  }));

  router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
    const ok = await deps.store.revokeDevice(req.user!.id, req.params.id, now());
    if (!ok) { res.status(404).json({ error: 'Device not found' }); return; }
    closeCliSocketsForSession(req.params.id);
    res.json({ ok: true });
  }));

  return router;
}
