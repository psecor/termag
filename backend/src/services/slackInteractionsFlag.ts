/**
 * The Slack app's off switch: the boolean flag
 * `slack-interactions-enabled`. Off, termag does nothing in Slack: every
 * event, slash command, button, shortcut and view is acknowledged and dropped
 * (the Bolt middleware below), and the app's Web API client refuses every
 * call but `auth.test` (gateSlackClient). That leaves the Slack app installed
 * and its OAuth client working, so the Slack MCP server's sign-in, which uses
 * the termag Slack app as its client and pins the workspace with the bot's
 * auth.test (services/mcpOAuthSlackTeam.ts), keeps working. MCP calls
 * themselves go to mcp.slack.com with each person's own user token, not
 * through the bot.
 *
 * It is read for the orchestrator's service context plus the Slack workspace
 * and org in play (serviceSlackFlagContext): an event's own (Bolt's context, else
 * the payload), and for the app's client, which posts as the bot, the bot's
 * workspace from auth.test, asked once per process. So a rule can turn Slack
 * on for one workspace (`slack-workspace`, key T…) or a whole Enterprise Grid
 * org (`slack-org`, key E…) and leave it off everywhere else. With no
 * workspace known (the bot's auth.test failed, or a payload names none),
 * Slack is off: an unknown workspace must not slip past a rule that turns
 * its workspace off.
 *
 * It falls back on, so a deployment without a flag source keeps its Slack bot.
 * But while a flag source exists and has not received its flags yet
 * (a slow start, or the flag source down at boot), Slack stays off: the switch is
 * there to keep the bot quiet in a workspace, and a fallback must not undo it.
 *
 * Notifications (`slack-notifications-enabled`, a second switch read for the
 * same context): while interactions are off in a workspace, it lets through
 * only what slackNotifier() sends, and only in the notification shape
 * (isNotificationCall): a person lookup (users.lookupByEmail, users.info) and a
 * one-person DM from the bot (conversations.open for one user, chat.postMessage
 * to a user or D… DM with no thread, chat.update in a D… DM). Only two callers
 * use slackNotifier: Slack photos (routes/users.ts, services/slackPhotos.ts)
 * and multiplayer chat's DMs (services/chatMemberSlack.ts). Every other caller
 * of the app's client stays refused, whatever it sends, and nothing inbound
 * changes: events, commands, buttons and views are still acked and dropped by
 * slackInteractionsMiddleware, so the DMs' URL buttons open their link and
 * show no error, and nothing runs.
 *
 *   interactions on               everything, as before (notifications not read)
 *   interactions off, notif. on   auth.test, plus slackNotifier's lookups and DMs
 *   interactions off, notif. off  auth.test only
 *
 * So notifications only ever adds to a workspace that has interactions off,
 * and turning interactions off still leaves termag doing nothing interactive
 * in Slack. To stop the DMs and lookups too, turn notifications off. An
 * unknown workspace is off for both. Notifications falls back off, and is off
 * while the flag source hasn't delivered its flags, for the interactions switch's
 * reason: in a workspace that is off, an unknown must keep it quiet. Without
 * a flag source at all, interactions falls back on, so the lookups and DMs go
 * anyway.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { boolVariationForContext, flagsInitialized } from './featureFlags';
import { serviceSlackFlagContext, type FlagSlackWorkspace } from './featureFlags';
import { deploymentEnvironment } from './otel';
import { termagVersion } from './termagVersion';

export const SLACK_INTERACTIONS_FLAG = 'slack-interactions-enabled';
export const SLACK_NOTIFICATIONS_FLAG = 'slack-notifications-enabled';

/** The Web API methods the client still calls when the switch is off. */
export const SLACK_METHODS_WHEN_OFF: ReadonlySet<string> = new Set(['auth.test']);

/** The Slack error code a refused call carries, as Slack's own refusals do (`data.error`). */
export const SLACK_OFF_ERROR = 'termag_slack_interactions_off';

/** Shown to someone who runs a slash command while the switch is off. */
export const SLACK_OFF_COMMAND_TEXT = "termag isn't available in Slack yet.";

export type SlackWorkspaceLookup = () => Promise<FlagSlackWorkspace | null>;
export type SlackInteractionsCheck = (workspace: FlagSlackWorkspace) => Promise<boolean>;

/**
 * Whether termag may act in this workspace. With no workspace (the bot's
 * auth.test failed, or a payload names none) it is off without asking
 * the flag source: a rule that turns one workspace or org off must not be
 * skipped because the workspace is unknown, and the fallthrough decide.
 */
export async function slackInteractionsAllowed(workspace: FlagSlackWorkspace | null, enabled: SlackInteractionsCheck = slackInteractionsEnabled): Promise<boolean> {
  return workspace ? enabled(workspace) : false;
}

export async function slackInteractionsEnabled(workspace: FlagSlackWorkspace): Promise<boolean> {
  if (!flagsInitialized()) return false;
  const sha = await termagVersion().then(v => v.sha, () => null);
  return boolVariationForContext(SLACK_INTERACTIONS_FLAG, serviceSlackFlagContext(sha, deploymentEnvironment(), workspace), true);
}

/**
 * Whether termag may send slackNotifier's lookups and DMs in this workspace
 * while interactions are off there. Falls back off, and is off while
 * the flag source has no flags yet (see the header).
 */
export async function slackNotificationsEnabled(workspace: FlagSlackWorkspace): Promise<boolean> {
  if (!flagsInitialized()) return false;
  const sha = await termagVersion().then(v => v.sha, () => null);
  return boolVariationForContext(SLACK_NOTIFICATIONS_FLAG, serviceSlackFlagContext(sha, deploymentEnvironment(), workspace), false);
}

/** A Slack user id (U…, or W… on Enterprise Grid). */
const USER_ID = /^[UW][A-Z0-9]{2,}$/;
/** A one-to-one DM's conversation id: Slack's D… ids are only ever an IM between two parties. */
const DM_ID = /^D[A-Z0-9]{2,}$/;

/**
 * Whether a message's blocks hold only link buttons as controls: a button with
 * a `url` opens its link in the person's browser, and the action Slack still
 * sends for it is acked and dropped while interactions are off. Any other
 * control (a plain button, a menu, an input) would do nothing, so isn't sent.
 */
function onlyLinkControls(blocks: unknown): boolean {
  if (blocks === undefined) return true;
  let list = blocks;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return false; }
  }
  if (!Array.isArray(list)) return false;
  const linkButton = (e: unknown) => {
    const el = (e ?? {}) as Record<string, unknown>;
    return el.type === 'button' && typeof el.url === 'string';
  };
  return list.every(b => {
    const block = (b ?? {}) as Record<string, unknown>;
    if (block.type === 'actions') return Array.isArray(block.elements) && block.elements.every(linkButton);
    if (block.type === 'input') return false;
    return block.accessory === undefined || linkButton(block.accessory);
  });
}

/**
 * Whether a Web API call is in the notification shape: a person lookup, or a
 * one-person DM from the bot (no channel, group DM, thread or broadcast) whose
 * only controls are link buttons. Pure; reads the arguments as
 * @slack/web-api hands them to makeRequest.
 */
export function isNotificationCall(method: string, args: unknown): boolean {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const is = (v: unknown, re: RegExp) => typeof v === 'string' && re.test(v);
  switch (method) {
    case 'users.lookupByEmail': return typeof a.email === 'string' && a.email.includes('@');
    case 'users.info': return is(a.user, USER_ID);
    case 'conversations.open': return is(a.users, USER_ID) && a.channel === undefined;
    case 'chat.postMessage':
      return (is(a.channel, USER_ID) || is(a.channel, DM_ID)) && a.thread_ts === undefined && a.reply_broadcast === undefined
        && a.attachments === undefined && onlyLinkControls(a.blocks);
    case 'chat.update':
      return is(a.channel, DM_ID) && typeof a.ts === 'string' && a.reply_broadcast === undefined
        && a.attachments === undefined && onlyLinkControls(a.blocks);
    default: return false;
  }
}

/** Set only while slackNotifier's own call runs: the gate lets the notification path through for it alone. */
const notificationCall = new AsyncLocalStorage<true>();

type ApiMethod = (args: Record<string, unknown>) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The calls slackNotifier makes: a person lookup, and a DM from the bot. */
export interface SlackNotifier {
  users: { lookupByEmail: ApiMethod; info: ApiMethod };
  conversations: { open: ApiMethod };
  chat: { postMessage: ApiMethod; update: ApiMethod };
}

/**
 * The Slack app's client, narrowed to the notification calls, for the two
 * callers allowed them while interactions are off (see the header). Each call
 * is the client's own bound method, run so the gate knows it came from here;
 * the gate still checks its shape and slack-notifications-enabled. With
 * interactions on, the calls go through as any other. Null without a client.
 */
export function slackNotifier(client: unknown): SlackNotifier | null {
  if (!client) return null;
  const c = client as Record<string, Record<string, ApiMethod> | undefined>;
  const call = (group: string, name: string): ApiMethod => args => notificationCall.run(true, () => {
    const fn = c[group]?.[name];
    if (typeof fn !== 'function') return Promise.reject(new Error(`Slack client has no ${group}.${name}`));
    return fn.call(c[group], args);
  });
  return {
    users: { lookupByEmail: call('users', 'lookupByEmail'), info: call('users', 'info') },
    conversations: { open: call('conversations', 'open') },
    chat: { postMessage: call('chat', 'postMessage'), update: call('chat', 'update') },
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/**
 * The workspace a Bolt request is from: Bolt's context (teamId, enterpriseId),
 * else the payload's team_id / team.id and enterprise_id / enterprise.id. Pure.
 */
export function workspaceOfRequest(context: unknown, body: unknown): FlagSlackWorkspace | null {
  const c = (context ?? {}) as Record<string, unknown>;
  const b = (body ?? {}) as Record<string, unknown>;
  const team = (b.team ?? {}) as Record<string, unknown>;
  const enterprise = (b.enterprise ?? {}) as Record<string, unknown>;
  const teamId = str(c.teamId) ?? str(b.team_id) ?? str(team.id);
  const enterpriseId = str(c.enterpriseId) ?? str(b.enterprise_id) ?? str(enterprise.id);
  if (!teamId && !enterpriseId) return null;
  return { teamId: teamId ?? '', enterpriseId };
}

/** How long after a failed auth.test the bot's workspace is asked again. */
export const BOT_WORKSPACE_RETRY_MS = 30_000;

/**
 * The bot's own workspace, from auth.test on this client (a call the gate
 * always lets through), asked once and kept. A failed ask is null, so every
 * call is refused (slackInteractionsAllowed), and is asked again on the first
 * call after BOT_WORKSPACE_RETRY_MS, so an outage does not send an auth.test
 * per refused call.
 */
export function botWorkspaceLookup(client: unknown, now: () => number = Date.now): SlackWorkspaceLookup {
  let known: Promise<FlagSlackWorkspace | null> | null = null;
  let failedAt: number | null = null;
  return () => {
    if (failedAt !== null && now() - failedAt < BOT_WORKSPACE_RETRY_MS) return Promise.resolve(null);
    known ??= (async () => {
      try {
        const r = await (client as { auth: { test: () => Promise<Record<string, unknown>> } }).auth.test();
        const teamId = str(r.team_id);
        if (!teamId) throw new Error('auth.test named no team');
        failedAt = null;
        return { teamId, enterpriseId: str(r.enterprise_id), name: str(r.team) };
      } catch (err) {
        console.warn(`[SLACK] auth.test failed, so the bot's workspace is unknown and its Web API calls are refused until it answers:`, (err as Error).message);
        known = null;
        failedAt = now();
        return null;
      }
    })();
    return known;
  };
}

/** The method a request is for: makeRequest gets the method name, or a full URL for a file upload. */
function methodOf(url: string): string {
  return /^https?:\/\//.test(url) ? url : url.replace(/^\/+/, '');
}

function offError(method: string): Error {
  // The shape @slack/web-api gives a platform error, so callers that read
  // `err.data.error` treat it as any other refusal.
  const err = new Error(`An API error occurred: ${SLACK_OFF_ERROR}`) as Error & { code: string; data: unknown };
  err.code = 'slack_webapi_platform_error';
  err.data = { ok: false, error: SLACK_OFF_ERROR, method };
  return err;
}

const GATED = Symbol('slackInteractionsGated');
let refusedLogged = false;

/**
 * Makes a WebClient refuse every call but SLACK_METHODS_WHEN_OFF while the
 * switch is off for `workspace`, decided per call, except a call slackNotifier
 * makes in the notification shape while `notifications` is on there. Wraps the
 * instance's makeRequest: each bound method (`client.chat.postMessage`, …)
 * goes through apiCall, which looks makeRequest up on the instance with the
 * call's arguments, and so does filesUploadV2's upload. Retries happen inside
 * the original makeRequest, so a call is decided once.
 * slackInteractionsFlag.test.ts calls a real WebClient to keep that true across
 * @slack/web-api upgrades. Idempotent; returns the client.
 */
export function gateSlackClient<T>(
  client: T,
  workspace: SlackWorkspaceLookup,
  enabled: SlackInteractionsCheck = slackInteractionsEnabled,
  notifications: SlackInteractionsCheck = slackNotificationsEnabled,
): T {
  const c = client as unknown as { makeRequest?: (url: string, ...rest: unknown[]) => Promise<unknown>; [GATED]?: true };
  if (!c || typeof c.makeRequest !== 'function' || c[GATED]) return client;
  const original = c.makeRequest.bind(c);
  c.makeRequest = async (url: string, ...rest: unknown[]) => {
    const method = methodOf(url);
    if (SLACK_METHODS_WHEN_OFF.has(method)) return original(url, ...rest);
    const ws = await workspace();
    if (await slackInteractionsAllowed(ws, enabled)) return original(url, ...rest);
    const fromNotifier = notificationCall.getStore() === true;
    if (!(fromNotifier && isNotificationCall(method, rest[0]) && (await slackInteractionsAllowed(ws, notifications)))) {
      if (!refusedLogged) {
        refusedLogged = true;
        console.log(`[SLACK] ${SLACK_INTERACTIONS_FLAG} is off: Slack Web API calls are refused (first: ${method})`);
      }
      throw offError(method);
    }
    return original(url, ...rest);
  };
  c[GATED] = true;
  return client;
}

interface BoltMiddlewareArgs {
  body?: unknown;
  context?: unknown;
  command?: unknown;
  ack?: (response?: unknown) => Promise<void>;
  client?: unknown;
  next: () => Promise<void>;
}

/**
 * Bolt global middleware: off for the request's workspace (or with none in
 * the request), acknowledges
 * whatever came in (a slash command with a one-line ephemeral notice) and
 * stops there, so no listener runs. On, gates the listener's own client for
 * that workspace too, so a long run (an agent turn streaming into a thread)
 * stops posting if the switch goes off mid-way.
 */
export function slackInteractionsMiddleware(enabled: SlackInteractionsCheck = slackInteractionsEnabled) {
  return async (args: BoltMiddlewareArgs): Promise<void> => {
    const workspace = workspaceOfRequest(args.context, args.body);
    if (!(await slackInteractionsAllowed(workspace, enabled))) {
      if (args.ack) {
        try {
          await (args.command ? args.ack({ response_type: 'ephemeral', text: SLACK_OFF_COMMAND_TEXT }) : args.ack());
        } catch (err) {
          console.warn('[SLACK] ack while interactions are off failed:', (err as Error).message);
        }
      }
      return;
    }
    if (args.client) gateSlackClient(args.client, async () => workspace, enabled);
    await args.next();
  };
}

export function resetSlackInteractionsForTests(): void {
  refusedLogged = false;
}
