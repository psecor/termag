/**
 * Automations: a project whose prompt a fresh agent
 * runs on a cron schedule, each run a workstream and one chat-runner turn.
 *
 *   POST /api/automations                       create (project kind automation + the row)
 *   POST /api/automations/preview               a schedule's next occurrences, in words before Save
 *   GET  /api/automations                       mine and shared with me
 *   GET  /api/automations/:id                   one, with its last 50 runs (:id is the automation's or its project's id)
 *   PATCH /api/automations/:id                  triggers (or the legacy schedule), prompt, tier, enabled, space and folder, backend and model, …; clears a pause
 *   POST /api/automations/:id/run               a manual occurrence now (202)
 *   POST /api/automations/:id/runs/:runId/stop  interrupt a live run
 *   POST /api/automations/:id/runs/:runId/retire remove a finished run's worktree (:runId: the run's id or its workstream's)
 *   POST /api/automations/:id/runs/:runId/keep   keep a run in the automation's project, or stop: { kept }
 *   GET  /api/automations/:id/memory            the runs' notes file (owner)
 *   DELETE /api/automations/:id                 archive the project; the rows stay
 *
 * Everything but GET is owner-only and behind automations-enabled, read for
 * the owner and the box (403 automations_disabled). The run's conversation is
 * the project's chat routes (routes/chat.ts) with the run's workstream.
 *
 * An automation has one or more triggers:
 * create and PATCH take `triggers`, a list of specs (services/automations/
 * triggers.ts). They also take the legacy `schedule` + `timezone` as one
 * schedule trigger, and every view carries them (the first schedule
 * trigger's), for the CLIs on boxes that send and read them.
 */
import { resolvePlace, runnerOutside, type PlaceResult } from '../services/automations/projectPlace';
import { lockProject } from '../services/projectAccess';
import { AUTOMATIONS_REWORK_FLAG } from '../services/automations/reworkFlag';
import type { Prisma } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../db';
import { PROCESS_AUTOMATION_KIND } from '../services/automations/processKind';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { CHAT_PROVIDER_ID } from '../providers/registry';
import { instanceAgentTransport, sendForProject } from '../services/agentRegistry';
import { AUTOMATIONS_FLAG, NOTES_PUSH_DELAY_MS, decideAndStart } from '../services/automations/scheduler';
import { settleInterruptedRun } from '../services/automations/complete';
import { isRunTier } from '../services/automations/brief';
import { automationLimitsFor, type AutomationLimits } from '../services/automations/limits';
import { estimateMinutesPerDay, minGapMinutes, nextOccurrences, occurrenceMinute, parseSchedule, parseTimezone } from '../services/automations/schedule';
import { AUTOMATION_INCLUDE, automationFor, automationView, automationsFor, runsFor, seesRunDetails, type AutomationRow } from '../services/automations/store';
import { claimRunRetire, finishRunRetire, keepRun, releaseRunRetire } from '../services/automations/runRetire';
import { checkScheduleUnion, describeTriggers, MAX_TRIGGERS, MAX_WEBHOOK_TRIGGERS, parseSettle, parseTriggerList, scheduleTriggerFrom, unionNextOccurrences, webhookSpec, type TriggerInput, type WebhookTriggerInput } from '../services/automations/triggers';
import {
  addWebhookTrigger, deleteWebhookTrigger, IncomingWebhookStoreUnavailable, WebhookLimitReached, incomingWebhookStoreReady, revealUrl, revokeWebhookTrigger,
  rotateWebhookTrigger, secretProvider, type MintedUrl,
} from '../services/automations/incomingWebhook';
import { eventsFor } from '../services/automations/events';
import { INCOMING_WEBHOOKS_FLAG } from '../services/automations/incomingWebhookFlag';
import { backfillScheduleTriggers, legacyColumns, NoTriggerLeft, replaceTriggers, restartScheduleClocks, TooManyTriggers, triggerCreateData, triggersOf } from '../services/automations/triggerStore';
import { chatKeyFor } from '../services/chatRunner';
import { fireworksOfferedTo } from '../services/fireworksFlag';
import { FIREWORKS_CAPABILITY } from '../services/fireworksGateway';
import { CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { codexAutomationLaunch, mainAgentRow, namesModelChoice, parseModelChoice, vercelAutomationChoice } from '../services/automations/model';
import { EFFORT_OFF_REASON, effortChoiceOn, effortsFor, parseEffortChoice } from '../services/effortChoice';
import { memoryDir } from '../services/automations/runner';
import { SPACE_FOLDER_FLAG, SYNC_REFUSAL_TEXT, checkSpaceForOwner, publishReadmeFor } from '../services/automations/spaceSync';
import { chosenFolderRefusal, spaceFolderFor } from '../services/automations/spaceFolder';
import { boolVariation } from '../services/featureFlags';
import { isReservedProjectName, RESERVED_NAME_ERROR } from './projectNames';
import { AUTO_RUN_BOX, runBoxRefusal } from '../services/automations/placementSettings';
import { archiveOwnedProject, createProjectFor } from './projects';
import { RouteResult, sendResult } from './routeResult';
import { removeWorkstreamFor } from './workstreams';
import { parseAlertSettings, type AlertSettings } from '../services/automations/alerts';
import { ALERTS_FLAG } from '../services/automations/alertsFlag';
import { checkAlertChannel } from '../services/automations/alertChannel';
import { finishRunWithEvent } from '../services/automations/notices';
import { forgetWebhook, forgetWebhookWriteIn, parseWebhookField, sealWebhook, webhookStoreReady, WebhookStoreUnavailable } from '../services/automations/webhook';
import { forgetT3Hook, parseT3Fields, saveT3Hook, T3_AUTOMATION_KIND, t3HookStoreReady, T3HookStoreUnavailable } from '../services/automations/t3Hook';

const MAX_PROMPT = 20_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; code?: string };

const namesLegacySchedule = (body: Record<string, unknown>) => body.schedule !== undefined || body.timezone !== undefined;

/** The triggers a set's schedule ones must keep to together: each runs again, and their union keeps the minimum interval. */
function checkTriggers(triggers: readonly TriggerInput[], limits: AutomationLimits, now: Date): Parsed<TriggerInput[]> {
  const error = checkScheduleUnion(triggers.filter(t => t.kind === 'schedule'), limits, now);
  return error ? { ok: false, error } : { ok: true, value: [...triggers] };
}

const NEEDS_A_TRIGGER = { ok: false as const, error: 'An automation needs at least one trigger', code: 'last_trigger' };

/**
 * A create's triggers: `triggers` (schedules and webhooks), or the legacy
 * `schedule` + `timezone` as one schedule trigger (an older CLI, or the UI
 * before triggers), with exactly the errors those fields always had. Not both.
 */
function createTriggers(body: Record<string, unknown>, limits: AutomationLimits, now: Date): Parsed<{ schedules: TriggerInput[]; webhooks: WebhookTriggerInput[] }> {
  if (body.triggers !== undefined) {
    if (namesLegacySchedule(body)) return { ok: false, error: 'send triggers, or schedule and timezone, not both', code: 'triggers_and_schedule' };
    const list = parseTriggerList(body.triggers);
    if (!list.ok) return { ok: false, error: list.error, code: list.code };
    if (list.triggers.length + list.webhooks.length === 0) return NEEDS_A_TRIGGER;
    const checked = checkTriggers(list.triggers, limits, now);
    return checked.ok ? { ok: true, value: { schedules: checked.value, webhooks: list.webhooks } } : checked;
  }
  const t = scheduleTriggerFrom({ schedule: body.schedule, timezone: body.timezone });
  if (!t.ok) return { ok: false, error: t.error };
  const checked = checkTriggers([t.trigger], limits, now);
  return checked.ok ? { ok: true, value: { schedules: checked.value, webhooks: [] } } : checked;
}

/** The webhook triggers that can still start a run (not revoked). */
const liveWebhooks = (a: AutomationRow) => (a.triggers ?? []).filter(t => t.kind === 'webhook' && !t.revokedAt);

/**
 * A PATCH's schedule triggers, or null when it names none. `triggers` is the
 * whole new set of schedules (a stored one whose spec is in it stays); the
 * webhook triggers are kept, and are added, rotated and removed through
 * their own routes. It may be empty when a webhook can still start a run.
 * The legacy `schedule` / `timezone` replace the automation's schedule
 * trigger when it has at most one; with several, they would be ambiguous,
 * so they are refused.
 */
function updateTriggers(a: AutomationRow, body: Record<string, unknown>, limits: AutomationLimits, now: Date): Parsed<TriggerInput[] | null> {
  if (body.triggers !== undefined) {
    if (namesLegacySchedule(body)) return { ok: false, error: 'send triggers, or schedule and timezone, not both', code: 'triggers_and_schedule' };
    const list = parseTriggerList(body.triggers);
    if (!list.ok) return { ok: false, error: list.error, code: list.code };
    if (list.webhooks.length) return { ok: false, error: 'add a webhook trigger with POST /automations/:id/triggers, not in triggers', code: 'webhook_in_triggers' };
    if (list.triggers.length === 0 && liveWebhooks(a).length === 0) return NEEDS_A_TRIGGER;
    return checkTriggers(list.triggers, limits, now);
  }
  if (!namesLegacySchedule(body)) return { ok: true, value: null };
  const current = triggersOf(a);
  const schedules = current.filter(t => t.kind === 'schedule');
  if (schedules.length > 1) {
    return { ok: false, error: `this automation has ${schedules.length} schedule triggers; change them with triggers, not schedule and timezone`, code: 'several_schedules' };
  }
  const t = scheduleTriggerFrom({ schedule: body.schedule ?? schedules[0]?.cron, timezone: body.timezone ?? schedules[0]?.timezone });
  if (!t.ok) return { ok: false, error: t.error };
  return checkTriggers([t.trigger], limits, now);
}

interface Settings extends AlertSettings {
  prompt?: string; tier?: string; enabled?: boolean; prOnChange?: boolean; wakeBox?: boolean; notifySlack?: boolean; maxRunMinutes?: number; keepRuns?: number; spaceName?: string | null;
}

/** The optional settings a create or PATCH may carry, validated; absent keys stay absent. */
function parseSettings(body: Record<string, unknown>, limits: AutomationLimits, requirePrompt: boolean): Parsed<Settings> {
  const out: Settings = {};
  if (body.prompt !== undefined || requirePrompt) {
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) return { ok: false, error: 'prompt is required' };
    if (body.prompt.length > MAX_PROMPT) return { ok: false, error: `prompt is longer than ${MAX_PROMPT} characters` };
    out.prompt = body.prompt;
  }
  if (body.tier !== undefined) {
    if (!isRunTier(body.tier)) return { ok: false, error: 'tier must be full or read' };
    out.tier = body.tier;
  }
  for (const k of ['enabled', 'prOnChange', 'wakeBox', 'notifySlack'] as const) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'boolean') return { ok: false, error: `${k} must be true or false` };
      out[k] = body[k] as boolean;
    }
  }
  if (body.maxRunMinutes !== undefined) {
    const v = body.maxRunMinutes;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > limits.maxRunMinutes) return { ok: false, error: `maxRunMinutes must be 1 to ${limits.maxRunMinutes}` };
    out.maxRunMinutes = v;
  }
  if (body.keepRuns !== undefined) {
    const v = body.keepRuns;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > limits.keepRunsMax) return { ok: false, error: `keepRuns must be 1 to ${limits.keepRunsMax}` };
    out.keepRuns = v;
  }
  if (body.spaceName !== undefined) {
    if (body.spaceName !== null && (typeof body.spaceName !== 'string' || !/^[a-z0-9-]{2,40}$/.test(body.spaceName))) return { ok: false, error: 'spaceName must be a space name or null' };
    out.spaceName = body.spaceName as string | null;
  }
  const alerts = parseAlertSettings(body);
  if (!alerts.ok) return alerts;
  Object.assign(out, alerts.value);
  return { ok: true, value: out };
}

/**
 * Keyword alerts, a non-DM target and the webhook are new things to do, so
 * they are refused while automation-alerts-enabled is off for the owner and
 * box. A body that carries the defaults or the row's own values back (a form
 * saving its view) goes through, and so does healthAlerts, which nothing
 * reads with the flag off.
 */
async function alertsRefused(
  user: Express.User, box: { id: string; name: string; kind: string } | null, s: AlertSettings, webhook: { url: string } | null | undefined,
  current: { alertPrefix: string | null; alertRegex: string | null; alertTarget: string } = { alertPrefix: null, alertRegex: null, alertTarget: 'dm' },
): Promise<RouteResult | null> {
  // What the row already has is not a new ask: a form saving its view back still saves.
  const asks = (!!s.alertPrefix && s.alertPrefix !== current.alertPrefix) || (!!s.alertRegex && s.alertRegex !== current.alertRegex)
    || (s.alertTarget !== undefined && s.alertTarget !== 'dm' && s.alertTarget !== current.alertTarget) || !!webhook;
  if (!asks || await boolVariation(ALERTS_FLAG, user, false, box)) return null;
  return { status: 403, body: { error: 'Automation alerts and webhooks are not enabled for you on this box', code: 'automation_alerts_disabled' } };
}

/**
 * A Slack channel as the alert target is checked on every save that leaves
 * one in place, chosen now or kept from before (services/automations/
 * alertChannel.ts): the owner must still be a member and the bot able to post
 * there, or the save is refused. Delivery checks the owner again before each
 * post (notices.ts ownedChannelOf), so leaving the channel between saves
 * stops the alerts too. `dm` and `project` need no check, and neither does a
 * pause (a save that turns the automation off and leaves the target alone):
 * a pause must never be refused because Slack is down or the owner left the
 * channel. Any other save of an automation that is off is still checked,
 * since Run now runs it and its alerts go to the channel.
 */
async function alertChannelRefused(user: Express.User, target: string | undefined, pausing: boolean): Promise<RouteResult | null> {
  if (pausing || target === undefined || target === 'dm' || target === 'project') return null;
  const owner = await prisma.user.findUnique({ where: { id: user.id }, select: { id: true, slackUserId: true, googleEmail: true } });
  if (!owner) return { status: 400, body: { error: 'Your user could not be read', code: 'alert_channel_unchecked' } };
  const check = await checkAlertChannel(owner, target);
  return check.ok ? null : { status: 400, body: { error: check.error, code: check.code } };
}

/** `webhook` from a body: undefined when absent, else the parsed URL or null (remove). */
function webhookField(body: Record<string, unknown>): Parsed<{ url: string } | null | undefined> {
  if (body.webhook === undefined) return { ok: true, value: undefined };
  return parseWebhookField(body.webhook);
}

const webhookStoreOff: RouteResult = { status: 503, body: { error: 'This termag has no credential store, so it cannot keep a webhook URL and its secret', code: 'credential_store_off' } };

async function flagFor(user: Express.User, instanceId: string | null): Promise<boolean> {
  const box = instanceId ? await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null;
  return boolVariation(AUTOMATIONS_FLAG, user, false, box);
}

/**
 * The folder is fixed (spaceFolder.ts): a body naming another is a 400, not
 * ignored, so a caller never believes its folder was used. The fixed one
 * itself goes through, so a client that sends the view back can still save.
 */
function folderRefused(raw: unknown, fixed: string | null): RouteResult | null {
  const error = chosenFolderRefusal(raw, fixed);
  return error ? { status: 400, body: { error, code: 'space_folder_fixed' } } : null;
}

const webhooksDisabled: RouteResult = { status: 403, body: { error: 'Incoming webhooks are not enabled for you on this box', code: 'incoming_webhooks_disabled' } };

async function webhooksFor(user: Express.User, instanceId: string | null): Promise<boolean> {
  const box = instanceId ? await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null;
  return boolVariation(INCOMING_WEBHOOKS_FLAG, user, false, box);
}

/**
 * A box agent's capabilities once its hello has said them. Until the hello a
 * transport exists with an empty list, which means "not said yet", not
 * "can't": null leaves the capability check to dispatch, as create does.
 */
function boxCapabilities(instanceId: string | null): string[] | null {
  const agent = instanceId ? instanceAgentTransport(instanceId) : null;
  return agent?.helloReceived ? agent.capabilities : null;
}

const disabled: RouteResult = { status: 403, body: { error: 'Automations are not enabled for you on this box', code: 'automations_disabled' } };

/**
 * A request's project and notes, under automations-rework-enabled for the owner and box: resolved into the
 * row's userProjectId and the spaceName the notes choice means, which goes on through the usual space checks. Off,
 * the two fields are ignored, as an older orchestrator ignores them.
 */
export async function placeFor(
  user: Express.User, box: { id: string; name: string; kind: string } | null, body: Record<string, unknown>, current: { userProjectId: string | null } | null,
): Promise<PlaceResult> {
  if (body.userProjectId === undefined && body.notes === undefined) return { ok: true };
  if (!(await boolVariation(AUTOMATIONS_REWORK_FLAG, user, false, box))) return { ok: true };
  const place = await resolvePlace(user.id, body, current);
  if (place.ok && place.spaceName !== undefined) body.spaceName = place.spaceName;
  return place;
}

/** The box a model choice must run on: an explicit Runs on box, else the project's (Auto's is picked at placement). */
function runDestination(projectInstanceId: string | null, runBox: unknown): string | null {
  return typeof runBox === 'string' && runBox !== AUTO_RUN_BOX ? runBox : projectInstanceId;
}

export async function createAutomationFor(user: Express.User, raw: unknown): Promise<RouteResult> {
  const body = { ...((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>) };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return { status: 400, body: { error: 'name required' } };
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return { status: 400, body: { error: 'name must be alphanumeric with dashes/underscores only' } };
  if (isReservedProjectName(name)) return { status: 400, body: { error: RESERVED_NAME_ERROR } };
  const instanceId = typeof body.instanceId === 'string' ? body.instanceId : null;
  if (!instanceId) return { status: 400, body: { error: 'An automation runs on a box: instanceId is required' } };
  const box = await prisma.instance.findFirst({ where: { id: instanceId, userId: user.id }, select: { id: true, name: true, kind: true } });
  if (!box) return { status: 400, body: { error: 'instanceId not found or not owned by you' } };
  if (!(await boolVariation(AUTOMATIONS_FLAG, user, false, box))) return disabled;
  const limits = await automationLimitsFor(user, box);
  const enabledCount = await prisma.automation.count({ where: { userId: user.id, enabled: true, kind: { not: PROCESS_AUTOMATION_KIND }, project: { archived: false } } });
  if (enabledCount >= limits.maxEnabledPerUser && body.enabled !== false) {
    return { status: 429, body: { error: `you already have ${enabledCount} automations enabled (limit ${limits.maxEnabledPerUser}); disable one first`, code: 'automation_limit' } };
  }
  // Where it lives: its project, and its notes as a choice that resolves to a space (projectPlace.ts). After
  // the limit, since resolving may make the person's Project files or My files (Devin, #2353).
  const place = await placeFor(user, box, body, null);
  if (!place.ok) return { status: place.status, body: { error: place.error, code: place.code } };
  const now = new Date();
  const triggers = createTriggers(body, limits, now);
  if (!triggers.ok) return { status: 400, body: { error: triggers.error, ...(triggers.code ? { code: triggers.code } : {}) } };
  const settings = parseSettings(body, limits, true);
  if (!settings.ok) return { status: 400, body: { error: settings.error } };
  const webhook = webhookField(body);
  if (!webhook.ok) return { status: 400, body: { error: webhook.error } };
  const alertRefusal = await alertsRefused(user, box, settings.value, webhook.value) ?? await alertChannelRefused(user, settings.value.alertTarget, false);
  if (alertRefusal) return alertRefusal;
  if (webhook.value && !webhookStoreReady()) return webhookStoreOff;
  if (settings.value.spaceName) {
    const space = await checkSpaceForOwner(user.id, settings.value.spaceName);
    if (!space.ok) return { status: 400, body: { error: SYNC_REFUSAL_TEXT[space.reason], code: space.reason } };
  }
  // The folder is .termag/automations/<id> (decision 13): no id yet, so no folder can match it.
  const refused = folderRefused(body.spaceFolder, null);
  if (refused) return refused;
  const tier = settings.value.tier ?? 'full';
  // A t3 automation runs a T3 Code scheduled task on its box (services/automations/t3Hook.ts).
  const kind = body.kind === undefined || body.kind === 'chat' ? 'chat' : body.kind === T3_AUTOMATION_KIND ? T3_AUTOMATION_KIND : null;
  if (!kind) return { status: 400, body: { error: 'kind is chat or t3' } };
  const boxError = await runBoxRefusal(user, body.runBox, kind, instanceId);
  if (boxError) return { status: 400, body: { error: boxError } };
  // The model must run on the box the runs land on, which is pinned elsewhere when Runs on names another box.
  // Auto's destination is chosen later, and its placement requires the agent's capabilities (placement.ts).
  // Auto picks its box at placement, where the agent's capabilities are checked (eligibleAutomationBoxes), so a
  // model is not refused here just because the home box lacks them; Vercel still needs a box for its gateway.
  const autoBox = body.runBox === AUTO_RUN_BOX;
  const modelBox = runDestination(instanceId, body.runBox);
  const codex = body.backend === 'codex';
  if (codex) {
    const launch = await codexAutomationLaunch(user, body.model, kind === 'chat' && tier === 'full', autoBox ? null : modelBox ? instanceAgentTransport(modelBox)?.capabilities ?? null : null);
    if (!launch.ok) return launch;
  }
  const vercel = body.backend === 'vercel'
    ? await vercelAutomationChoice(user.id, modelBox, body.model, kind === 'chat', autoBox ? null : boxCapabilities(modelBox))
    : null;
  if (vercel && !vercel.ok) return vercel;
  if (body.backend === 'fireworks' && !autoBox) {
    const caps = boxCapabilities(modelBox);
    if (caps && !caps.includes(FIREWORKS_CAPABILITY)) return { status: 409, body: { error: 'That box cannot run Fireworks models', code: 'runner-outdated' } };
  }
  const t3 = kind === T3_AUTOMATION_KIND ? parseT3Fields(body.t3) : null;
  if (t3 && !t3.ok) return { status: 400, body: { error: t3.error } };
  const webhooks = triggers.value.webhooks;
  if (webhooks.length && !(await boolVariation(INCOMING_WEBHOOKS_FLAG, user, false, box))) return webhooksDisabled;
  if (webhooks.length && kind === T3_AUTOMATION_KIND) return { status: 400, body: { error: 'an incoming webhook needs a chat automation: a T3 task cannot take its events', code: 'webhook_t3' } };
  if (webhooks.length && !incomingWebhookStoreReady()) return { status: 503, body: { error: 'This termag has no credential store, so it cannot keep a webhook secret', code: 'credential_store_off' } };
  // Before anything is made: with no store the webhook couldn't be kept, and a
  // project archived behind the refusal would block the name on a retry.
  if (t3 && !t3HookStoreReady()) {
    return { status: 503, body: { error: "This termag has no credential store, so it cannot keep a T3 task's webhook", code: 'credential_store_off' } };
  }
  if (body.repoUrl !== undefined && body.repoUrl !== null && typeof body.repoUrl !== 'string') return { status: 400, body: { error: 'repoUrl must be a string' } };
  if (body.defaultBranch !== undefined && body.defaultBranch !== null && typeof body.defaultBranch !== 'string') return { status: 400, body: { error: 'defaultBranch must be a string' } };

  // createProjectFor un-archives an archived project of the same name when
  // no repoUrl is given (routes/projects.ts), answering 200 with that
  // project: an automation needs its own fresh project, so a same-named
  // archived one is a conflict here, whatever box it lived on.
  const archivedTwin = await prisma.project.findFirst({ where: { userId: user.id, name, archived: true }, select: { id: true } });
  if (archivedTwin) return { status: 409, body: { error: `An archived project named ${name} exists; pick another name`, code: 'archived_name' } };

  // The effort its runs start at (services/effortChoice.ts), behind effort-choice-enabled: off, not kept, and the
  // answer says so; on, createProjectFor checks it is one the model takes.
  const askedEffort = body.effort === undefined || body.effort === null || body.effort === 'default' ? null : body.effort;
  const effortOn = askedEffort !== null && await effortChoiceOn(user, box);
  // The project, made as the simple UI makes a chat project: Claude in the
  // chat runner, so main runs no agent process and the clone goes the way a
  // chat project's does. A full-tier automation is the owner's trust tick.
  const created = await createProjectFor(user, {
    name, instanceId,
    repoUrl: (body.repoUrl as string | null | undefined) ?? null,
    defaultBranch: (body.defaultBranch as string | null | undefined) ?? null,
    // The inference choice rides on the agent row as a chat's does.
    initialAgent: {
      enabled: true, provider: codex ? CODEX_CHAT_PROVIDER_ID : CHAT_PROVIDER_ID,
      ...(typeof body.model === 'string' && { model: body.model }),
      ...(body.backend === 'fireworks' ? { backend: 'fireworks', model: typeof body.model === 'string' ? body.model : null } : {}),
      ...(vercel?.choice),
      ...(effortOn ? { effort: typeof askedEffort === 'string' ? askedEffort : String(askedEffort) } : {}),
    },
    chatTrusted: tier === 'full',
    kind: 'automation',
    claudeModel: typeof body.claudeModel === 'string' || body.claudeModel === null ? body.claudeModel : undefined,
    replaySessionId: typeof body.replaySessionId === 'string' ? body.replaySessionId : null,
  });
  if (created.status !== 201) {
    // 200 is an un-archive (a project made between the check above and this call): not ours to adopt.
    if (created.status === 200) return { status: 409, body: { error: `An archived project named ${name} exists; pick another name`, code: 'archived_name' } };
    return created;
  }
  const project = created.body as { id: string };
  // The schedules' clocks start at the save, not at the request: the checks and the project above
  // may cross a scheduled minute, which is not owed. The rows are a millisecond apart so the first
  // asked for is the first by creation (the legacy columns' source).
  const savedAt = new Date();
  const triggerRows = triggers.value.schedules.map((t, i) => ({ ...triggerCreateData(t, savedAt), createdAt: new Date(savedAt.getTime() + i) }));
  const legacy = legacyColumns(triggerRows.map((t, i) => ({ id: String(i), kind: t.kind, cron: t.cron ?? null, timezone: t.timezone ?? null, nextRunAt: (t.nextRunAt as Date | null) ?? null, lastOccurrence: (t.lastOccurrence as Date | null) ?? null, createdAt: t.createdAt })));
  let automation;
  try {
    automation = await prisma.automation.create({
      data: {
        // No Runs on choice follows the project's box, as a legacy row does: an explicit pin would outlive the
        // box it names when a failed box is replaced (routes/projects.ts retryCloneFor moves only the project).
        projectId: project.id, userId: user.id, runBox: typeof body.runBox === 'string' ? body.runBox : null,
        // Dual-written for an older orchestrator (services/automations/triggerStore.ts).
        schedule: legacy.schedule, timezone: legacy.timezone, prompt: settings.value.prompt!,
        kind, t3TaskId: t3?.ok ? t3.value.taskId : null,
        tier, enabled: settings.value.enabled ?? true, prOnChange: settings.value.prOnChange ?? true,
        wakeBox: settings.value.wakeBox ?? false, notifySlack: settings.value.notifySlack ?? false,
        maxRunMinutes: Math.min(settings.value.maxRunMinutes ?? 60, limits.maxRunMinutes),
        keepRuns: settings.value.keepRuns ?? 20, spaceName: settings.value.spaceName ?? null,
        ...(place.userProjectId !== undefined ? { userProjectId: place.userProjectId } : {}),
        alertPrefix: settings.value.alertPrefix ?? null, alertRegex: settings.value.alertRegex ?? null,
        alertTarget: settings.value.alertTarget ?? 'dm', healthAlerts: settings.value.healthAlerts ?? true,
        nextRunAt: legacy.nextRunAt, lastOccurrence: legacy.lastOccurrence,
        triggers: { create: triggerRows },
      },
      include: AUTOMATION_INCLUDE,
    });
  } catch (err) {
    // The project exists with no automation behind it: archive it so it does
    // not sit in the sidebar as a chat project nobody asked for.
    await archiveOwnedProject(user, project.id).catch(() => {});
    throw err;
  }
  if (t3?.ok) {
    try {
      await saveT3Hook(user.id, automation.id, t3.value.hookPath);
    } catch (err) {
      // No webhook kept, no automation: it could never run.
      await prisma.automation.delete({ where: { id: automation.id } }).catch(() => {});
      await archiveOwnedProject(user, project.id).catch(() => {});
      if (err instanceof T3HookStoreUnavailable) return { status: 503, body: { error: err.message, code: 'credential_store_off' } };
      throw err;
    }
  }
  // The secret is minted with the id, and shown once, in this answer. The
  // credential and the row's webhookHost are written in one transaction.
  let webhookSecret: string | null = null;
  if (webhook.value) {
    try {
      const sealed = await sealWebhook(user.id, automation.id, webhook.value.url);
      const [, withHost] = await prisma.$transaction([
        sealed.write,
        prisma.automation.update({ where: { id: automation.id }, data: { webhookHost: new URL(webhook.value.url).host }, include: AUTOMATION_INCLUDE }),
      ]);
      automation = withHost;
      webhookSecret = sealed.secret;
    } catch (err) {
      // Asked for a webhook and could not keep it: no automation, rather than one that silently sends nothing.
      // Nor a T3 hook sealed for it (the webhook's own write went with the failed transaction).
      if (t3?.ok) await forgetT3Hook(user.id, automation.id).catch(() => {});
      await prisma.automation.delete({ where: { id: automation.id } }).catch(() => {});
      await archiveOwnedProject(user, project.id).catch(() => {});
      if (err instanceof WebhookStoreUnavailable) return webhookStoreOff;
      throw err;
    }
  }
  // Each incoming webhook's URL is minted with its trigger's id and shown once, in this answer.
  const incomingWebhooks: MintedUrl[] = [];
  try {
    for (let i = 0; i < webhooks.length; i++) {
      incomingWebhooks.push(await addWebhookTrigger(user.id, automation.id, webhooks[i], new Date(savedAt.getTime() + triggerRows.length + i)));
    }
  } catch (err) {
    // Asked for a webhook and could not keep it: no automation, rather than one nothing can call.
    // The secrets minted before the failure go too (their rows are named, not cascaded).
    for (const m of incomingWebhooks) await prisma.userCredential.deleteMany({ where: { userId: user.id, provider: secretProvider(m.triggerId) } }).catch(() => {});
    if (t3?.ok) await forgetT3Hook(user.id, automation.id).catch(() => {});
    if (webhookSecret) await forgetWebhook(user.id, automation.id).catch(() => {});
    await prisma.automation.delete({ where: { id: automation.id } }).catch(() => {});
    await archiveOwnedProject(user, project.id).catch(() => {});
    if (err instanceof IncomingWebhookStoreUnavailable) return { status: 503, body: { error: err.message, code: 'credential_store_off' } };
    throw err;
  }
  if (incomingWebhooks.length) automation = (await prisma.automation.findUnique({ where: { id: automation.id }, include: AUTOMATION_INCLUDE }))!;
  // The folder is derived from the id, which the row has only now.
  if (automation.spaceName) {
    automation = await prisma.automation.update({ where: { id: automation.id }, data: { spaceFolder: spaceFolderFor(automation.id) }, include: AUTOMATION_INCLUDE });
  }
  console.log(`[AUTOMATION] ${user.unixUsername} created ${name} (${describeTriggers([...triggers.value.schedules, ...webhooks])}, ${tier})`);
  if (automation.spaceName && await boolVariation(SPACE_FOLDER_FLAG, user, false)) void publishReadmeFor(automation.id);
  return {
    status: 201,
    body: {
      project: created.body, automation: await automationView(automation as AutomationRow, user.id, savedAt), next: unionNextOccurrences(triggers.value.schedules, savedAt, 3).map(d => d.toISOString()),
      ...(webhookSecret ? { webhookSecret } : {}),
      ...(incomingWebhooks.length ? { incomingWebhooks, ...(automation.wakeBox ? {} : { warning: WAKE_OFF_WARNING }) } : {}),
      ...(askedEffort !== null && !effortOn ? { effortIgnored: EFFORT_OFF_REASON } : {}),
    },
  };
}

export async function previewScheduleFor(user: Express.User, raw: unknown): Promise<RouteResult> {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const limits = await automationLimitsFor(user, null);
  const s = parseSchedule(body.schedule);
  if (!s.ok) return { status: 400, body: { error: s.error } };
  const tz = parseTimezone(body.timezone);
  if (!tz.ok) return { status: 400, body: { error: tz.error } };
  const now = new Date();
  const gap = minGapMinutes(s.schedule, tz.timezone, now);
  const runMinutes = typeof body.maxRunMinutes === 'number' && body.maxRunMinutes > 0 ? Math.min(body.maxRunMinutes, limits.maxRunMinutes) : 60;
  return {
    status: 200,
    body: {
      normalised: s.schedule,
      timezone: tz.timezone,
      next: nextOccurrences(s.schedule, tz.timezone, now, 5).map(d => d.toISOString()),
      minGapMinutes: Number.isFinite(gap) ? gap : null,
      tooFrequent: gap < limits.minIntervalMinutes ? limits.minIntervalMinutes : null,
      keepsBoxUpMinutesPerDay: body.wakeBox === true ? estimateMinutesPerDay(s.schedule, tz.timezone, runMinutes, now) : null,
    },
  };
}

export async function listAutomationsFor(user: Express.User): Promise<RouteResult> {
  const rows = await automationsFor(user.id);
  const now = new Date();
  return { status: 200, body: await Promise.all(rows.map(r => automationView(r, user.id, now))) };
}

export async function automationDetailFor(user: Express.User, id: string): Promise<RouteResult> {
  const a = await automationFor(user.id, id);
  if (!a) return { status: 404, body: { error: 'Automation not found' } };
  const view = await automationView(a, user.id);
  return { status: 200, body: { ...view, runs: await runsFor(a.id, 50, { withKept: true, owner: a.userId === user.id, details: view.runDetails }) } };
}

async function owned(user: Express.User, id: string): Promise<AutomationRow | RouteResult> {
  const a = await automationFor(user.id, id);
  if (!a) return { status: 404, body: { error: 'Automation not found' } };
  if (a.userId !== user.id) return { status: 403, body: { error: "Only the automation's owner can change it" } };
  return a;
}
const isResult = (x: AutomationRow | RouteResult): x is RouteResult => 'status' in x && 'body' in x;

/** Deleting archives the project; the scheduler treats it as gone, so changing it or running it by hand is refused too. */
const archivedResult: RouteResult = { status: 409, body: { error: 'This automation is archived', code: 'automation_archived' } };

const boxScopedNotFound: RouteResult = { status: 404, body: { error: 'Automation not found' } };

function outsideBoxScope(a: AutomationRow, scope: string | null): boolean {
  return scope !== null && (a.project.instanceId !== scope || (a.runBox ?? a.project.instanceId) !== scope);
}

/** A save's resume refused under the project's lock: its creator left the project meanwhile. */
class RunnerLeft extends Error {}

export async function updateAutomationFor(user: Express.User, id: string, raw: unknown, scope: string | null = null): Promise<RouteResult> {
  const found = await owned(user, id);
  if (isResult(found)) return found;
  if (found.project.archived) return archivedResult;
  if (!(await flagFor(user, found.project.instanceId))) return disabled;
  // What an older process saved goes onto the triggers before this save reads them: a row it made
  // gets its trigger, and an edit of its keeps the schedule or zone this PATCH leaves out.
  await backfillScheduleTriggers(found.id);
  const a = (await automationFor(user.id, found.id)) ?? found;
  if (outsideBoxScope(a, scope)) return boxScopedNotFound;
  const body = { ...((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>) };
  const box = a.project.instanceId ? await prisma.instance.findUnique({ where: { id: a.project.instanceId }, select: { id: true, name: true, kind: true } }) : null;
  // A save other than a pause resumes it: in a project its creator has left, only once they're back or it's moved to
  // one of theirs. Asked before the place is read (it may make their My files), and again for the project it moves to.
  const resumes = !(Object.keys(body).length === 1 && body.enabled === false);
  // Sending back the project it's in isn't a move.
  const moves = body.userProjectId !== undefined && body.userProjectId !== a.userProjectId;
  if (resumes && !moves) {
    const outside = await runnerOutside(a.userId, a.userProjectId);
    if (outside) return { status: outside.status, body: { error: outside.error, code: outside.code } };
  }
  const place = await placeFor(user, box, body, a);
  if (!place.ok) return { status: place.status, body: { error: place.error, code: place.code } };
  const limits = await automationLimitsFor(user, box);
  const data: Record<string, unknown> = {};
  const boxError = await runBoxRefusal(user, body.runBox, a.kind, a.project.instanceId);
  if (boxError) return { status: 400, body: { error: boxError } };
  if (body.runBox !== undefined) data.runBox = body.runBox;
  if (place.userProjectId !== undefined) data.userProjectId = place.userProjectId;
  if (resumes) {
    const outside = await runnerOutside(a.userId, place.userProjectId !== undefined ? place.userProjectId : a.userProjectId);
    if (outside) return { status: outside.status, body: { error: outside.error, code: outside.code } };
  }
  const now = new Date();
  const triggers = updateTriggers(a, body, limits, now);
  if (!triggers.ok) return { status: triggers.code === 'several_schedules' ? 409 : 400, body: { error: triggers.error, ...(triggers.code ? { code: triggers.code } : {}) } };
  const settings = parseSettings(body, limits, false);
  if (!settings.ok) return { status: 400, body: { error: settings.error } };
  const rest = settings.value;
  const webhook = webhookField(body);
  if (!webhook.ok) return { status: 400, body: { error: webhook.error } };
  const alertRefusal = await alertsRefused(user, box, rest, webhook.value, a) ?? await alertChannelRefused(user, rest.alertTarget ?? a.alertTarget, rest.enabled === false && rest.alertTarget === undefined);
  if (alertRefusal) return alertRefusal;
  if (webhook.value && !webhookStoreReady()) return webhookStoreOff;
  const folders = await boolVariation(SPACE_FOLDER_FLAG, user, false);
  // The fixed folder, or the one the row still has from before it (until the move script moves it).
  const refused = folderRefused(body.spaceFolder, a.spaceFolder ?? spaceFolderFor(a.id));
  if (refused) return refused;
  const nextSpace = rest.spaceName !== undefined ? rest.spaceName : a.spaceName;
  const spaceChanged = !!nextSpace && nextSpace !== a.spaceName;
  // A space is checked when it is chosen, not on every save that carries the
  // same name back: once the owner loses write access to it, they could
  // otherwise save nothing until the mirror was cleared.
  if (spaceChanged) {
    const space = await checkSpaceForOwner(user.id, nextSpace!, a.projectId);
    if (!space.ok) return { status: 400, body: { error: SYNC_REFUSAL_TEXT[space.reason], code: space.reason } };
  }
  // The model the next run starts on lives on main's agent row (services/automations/model.ts); a run already made keeps its own.
  let agentChange: { id: string; provider?: string; backend: string | null; model: string | null } | null = null;
  // The effort the next run starts at (services/effortChoice.ts): checked against the model the row will have.
  let effortChange: { id: string; effort: string | null } | null = null;
  let effortIgnored: string | null = null;
  const agent = namesModelChoice(body) || body.effort !== undefined || rest.tier === 'read' ? await mainAgentRow(a.projectId) : null;
  if (rest.tier === 'read' && agent?.provider === CODEX_CHAT_PROVIDER_ID && !namesModelChoice(body)) {
    return { status: 400, body: { error: 'Choose a Claude model before switching to Read only' } };
  }
  if (namesModelChoice(body)) {
    if (!agent?.provider) return { status: 409, body: { error: 'This automation has no agent to change the model of', code: 'no_agent' } };
    const codex = body.backend === 'codex';
    const provider = codex ? CODEX_CHAT_PROVIDER_ID : CHAT_PROVIDER_ID;
    const fireworks = body.backend === 'fireworks' ? await fireworksOfferedTo(user) : null;
    // The model has to run on the box the runs land on, which an explicit Runs on may pin elsewhere.
    const askedRunBox = body.runBox !== undefined ? body.runBox : a.runBox;
    const autoBox = askedRunBox === AUTO_RUN_BOX;
    // Auto picks its box at placement (eligibleAutomationBoxes checks capabilities), so the model is not refused
    // here for the home box lacking them; Vercel still needs a box for its gateway.
    const modelBox = runDestination(a.project.instanceId, askedRunBox);
    const modelCaps = autoBox ? null : boxCapabilities(modelBox);
    const choice = codex
      ? await codexAutomationLaunch(user, body.model, a.kind === 'chat' && (rest.tier ?? a.tier) === 'full', modelCaps)
      : body.backend === 'vercel'
        ? await vercelAutomationChoice(user.id, modelBox, body.model, a.kind === 'chat', modelCaps)
        : parseModelChoice(body, provider, fireworks);
    if (!choice.ok) return 'status' in choice ? choice : { status: 400, body: { error: choice.error } };
    // A PATCH that names a model skips the box-move re-check below, so the destination's Fireworks capability is
    // checked here too (null caps defer to placement, as for Auto).
    if (choice.choice.backend === 'fireworks' && modelCaps && !modelCaps.includes(FIREWORKS_CAPABILITY)) {
      return { status: 409, body: { error: 'That box cannot run Fireworks models', code: 'runner-outdated' } };
    }
    if (choice.choice.backend === 'fireworks' && !a.project.instanceId) return { status: 400, body: { error: 'Fireworks models run only on a box' } };
    if (provider !== agent.provider || choice.choice.backend !== agent.backend || choice.choice.model !== agent.model) {
      agentChange = { id: agent.id, ...(provider !== agent.provider && { provider }), ...choice.choice };
    }
  }
  // An edit that only moves the run sends no model, but the model it has must still run on the new box:
  // Codex and Vercel are box-scoped (services/vercelGateway.ts, services/automations/model.ts).
  const askedBox = typeof body.runBox === 'string' && body.runBox !== AUTO_RUN_BOX ? body.runBox : null;
  const storedBox = a.runBox && a.runBox !== AUTO_RUN_BOX ? a.runBox : a.project.instanceId;
  if (askedBox && askedBox !== storedBox && !namesModelChoice(body)) {
    const current = agent ?? await mainAgentRow(a.projectId);
    if (current?.provider === CODEX_CHAT_PROVIDER_ID) {
      const launch = await codexAutomationLaunch(user, current.model, a.kind === 'chat' && (rest.tier ?? a.tier) === 'full', boxCapabilities(askedBox));
      if (!launch.ok) return launch;
    } else if (current?.backend === 'vercel') {
      const choice = await vercelAutomationChoice(user.id, askedBox, current.model, a.kind === 'chat', boxCapabilities(askedBox));
      if (!choice.ok) return choice;
    } else if (current?.backend === 'fireworks') {
      // Fireworks is box-scoped too, and Auto placement already requires FIREWORKS_CAPABILITY on connected boxes:
      // refuse a pin that cannot run it here rather than save and die at the next run. Null caps mean the box has
      // not said them yet, which placement lets through.
      const caps = boxCapabilities(askedBox);
      if (caps && !caps.includes(FIREWORKS_CAPABILITY)) return { status: 409, body: { error: 'That box cannot run Fireworks models', code: 'runner-outdated' } };
    }
  }
  if (body.effort !== undefined) {
    if (!agent?.provider) return { status: 409, body: { error: 'This automation has no agent to change the effort of', code: 'no_agent' } };
    if (!await effortChoiceOn(user, box)) {
      effortIgnored = EFFORT_OFF_REASON;
    } else {
      const next = agentChange ?? agent;
      const parsed = parseEffortChoice(body.effort, effortsFor(agentChange?.provider ?? agent.provider, next.backend, next.model), next);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error, code: parsed.code } };
      if ((parsed.effort ?? null) !== (agent.effort ?? null)) effortChange = { id: agent.id, effort: parsed.effort ?? null };
    }
  }
  Object.assign(data, rest);
  // A t3 automation's task, or its webhook after a rotation, saved again from the desktop.
  if (body.t3 !== undefined) {
    if (a.kind !== T3_AUTOMATION_KIND) return { status: 400, body: { error: 't3 is only for an automation that runs a T3 task' } };
    const t3 = parseT3Fields(body.t3);
    if (!t3.ok) return { status: 400, body: { error: t3.error } };
    try {
      await saveT3Hook(user.id, a.id, t3.value.hookPath);
    } catch (err) {
      if (err instanceof T3HookStoreUnavailable) return { status: 503, body: { error: err.message, code: 'credential_store_off' } };
      throw err;
    }
    data.t3TaskId = t3.value.taskId;
  }
  // Attaching a space, or another one, puts the automation in its fixed folder there; detaching keeps the column.
  if (spaceChanged) data.spaceFolder = spaceFolderFor(a.id);
  if (rest.enabled === true && !a.enabled) {
    const enabledCount = await prisma.automation.count({ where: { userId: user.id, enabled: true, kind: { not: PROCESS_AUTOMATION_KIND }, project: { archived: false } } });
    if (enabledCount >= limits.maxEnabledPerUser) return { status: 429, body: { error: `you already have ${enabledCount} automations enabled (limit ${limits.maxEnabledPerUser})`, code: 'automation_limit' } };
  }
  // The webhook's credential and the row change in one transaction, after
  // every check that can refuse the save: a refused or failed save changes
  // neither, so there is no rollback. A new URL mints a new secret (sealed
  // first, outside the transaction, so a KMS failure writes nothing; shown
  // once, below); null deletes the credential with the row's webhookHost.
  let webhookSecret: string | null = null;
  let credentialWrite: ((tx: Prisma.TransactionClient) => Promise<unknown>) | null = null;
  if (webhook.value) {
    try {
      const sealed = await sealWebhook(user.id, a.id, webhook.value.url);
      webhookSecret = sealed.secret;
      credentialWrite = sealed.writeIn;
    } catch (err) {
      if (err instanceof WebhookStoreUnavailable) return webhookStoreOff;
      throw err;
    }
    data.webhookHost = new URL(webhook.value.url).host;
  } else if (webhook.value === null) {
    credentialWrite = tx => forgetWebhookWriteIn(tx, user.id, a.id);
    data.webhookHost = null;
  }
  // A pause alone (the one change a box credential may make) keeps the pause reason and the failure count.
  // Any other save clears a pause and restarts every schedule's clock: occurrences
  // before now are not owed. The legacy columns are written with it.
  // The clocks start at the write, not at the request (a minute the checks above crossed is not owed),
  // and the answer's next runs are from the same instant.
  const pauseOnly = Object.keys(body).length === 1 && body.enabled === false;
  let savedAt = new Date();
  const newTriggers = triggers.value;
  let updated: Awaited<ReturnType<typeof saveRow>>;
  try { updated = await saveRow(); } catch (err) {
    if (err instanceof NoTriggerLeft) return { status: 400, body: { error: NEEDS_A_TRIGGER.error, code: NEEDS_A_TRIGGER.code } };
    if (err instanceof TooManyTriggers) return { status: 400, body: { error: `at most ${MAX_TRIGGERS} triggers` } };
    if (err instanceof RunnerLeft) return { status: 409, body: { error: err.message, code: 'runner_left' } };
    throw err;
  }
  function saveRow() { return prisma.$transaction(async tx => {
    // The resume, read again under the project's lock, which a removal or leave pauses it under (projectMembers.ts
    // rehomeLeaver): one that landed since the check above keeps it paused.
    const into = (place.ok && place.userProjectId !== undefined ? place.userProjectId : a.userProjectId) ?? null;
    if (!pauseOnly && into) {
      await lockProject(tx, into);
      const left = await runnerOutside(a.userId, into, tx);
      if (left) throw new RunnerLeft(left.error);
    }
    if (credentialWrite) await credentialWrite(tx);
    savedAt = new Date();
    const legacy = newTriggers
      ? await replaceTriggers(tx, a.id, newTriggers, savedAt, { keepsAWebhook: true })
      : await restartScheduleClocks(tx, a.id, savedAt);
    const row = await tx.automation.update({
      where: { id: a.id, ...(scope !== null ? { runBox: a.runBox ?? null, project: { instanceId: scope } } : {}) },
      data: { ...data, ...(pauseOnly ? {} : { pausedReason: null, consecutiveFailures: 0 }), ...legacy },
      include: AUTOMATION_INCLUDE,
    });
    // Save the trust ceiling, model and effort with the schedule so a scheduler cannot copy half a change.
    if (rest.tier === 'full') await tx.project.updateMany({ where: { id: a.projectId, chatTrustedAt: null }, data: { chatTrustedAt: now } });
    const agentId = agentChange?.id ?? effortChange?.id;
    if (agentId) {
      const { id: _id, ...choice } = agentChange ?? {};
      await tx.workflow.update({ where: { id: agentId }, data: { ...choice, ...(effortChange && { effort: effortChange.effort }) } });
    }
    return row;
  }).catch(err => {
    if (scope !== null && (err as { code?: string }).code === 'P2025') return null;
    throw err;
  }); }
  if (!updated) return boxScopedNotFound;
  // The README says what the automation is: a save may have changed that.
  if (folders && updated.spaceName) void publishReadmeFor(updated.id);
  return { status: 200, body: { ...(await automationView(updated as AutomationRow, user.id, savedAt)), ...(webhookSecret ? { webhookSecret } : {}), ...(effortIgnored ? { effortIgnored } : {}) } };
}

export async function runNowFor(user: Express.User, id: string, scope: string | null = null): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (a.project.archived) return archivedResult;
  if (!(await flagFor(user, a.project.instanceId))) return disabled;
  // A run by hand ignores a pause, but not its creator having left the project it's in.
  const outside = await runnerOutside(a.userId, a.userProjectId);
  if (outside) return { status: outside.status, body: { error: outside.error, code: outside.code } };
  const full = await prisma.automation.findUnique({ where: { id: a.id }, include: { project: { include: { user: { select: { id: true, unixUsername: true, googleEmail: true, displayName: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } }, instance: true } } } });
  if (!full || (scope !== null && (full.project.instanceId !== scope || (full.runBox ?? full.project.instanceId) !== scope))) return boxScopedNotFound;
  const now = new Date();
  let run;
  try {
    run = await prisma.automationRun.create({ data: { automationId: a.id, trigger: 'manual', scheduledFor: occurrenceMinute(now), state: 'pending', ...(scope !== null ? { instanceId: scope } : {}) } });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') return { status: 409, body: { error: 'A manual run was already started this minute' } };
    throw err;
  }
  const box = full.project.instance ? { id: full.project.instance.id, name: full.project.instance.name, kind: full.project.instance.kind } : null;
  const limits = await automationLimitsFor(user, box);
  // A paused automation still runs by hand: the click is the owner saying go.
  const decision = await decideAndStart({ ...full, pausedReason: null }, run.id, limits, now);
  const row = await prisma.automationRun.findUnique({ where: { id: run.id }, include: { workstream: { select: { name: true } } } });
  const { runView } = await import('../services/automations/store');
  const view = row ? runView(row, now) : null;
  // Skipped is the owner's situation (409, with why); a start that failed on the box is the box's (502).
  if (decision.kind === 'skip') return { status: 409, body: { run: view, decision } };
  if (decision.kind === 'failed') return { status: 502, body: { error: `the run could not start: ${decision.error}`, run: view, decision } };
  return { status: 202, body: { run: view, decision } };
}

export async function stopRunFor(user: Express.User, id: string, runId: string, scope: string | null = null): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (outsideBoxScope(a, scope)) return boxScopedNotFound;
  let run = await prisma.automationRun.findFirst({ where: { id: runId, automationId: a.id }, include: { workstream: { select: { id: true } } } });
  if (!run || (scope !== null && (run.instanceId ?? a.project.instanceId) !== scope)) return { status: 404, body: { error: 'Run not found' } };
  if (run.state === 'pending') {
    const skipped = await prisma.automationRun.updateMany({ where: { id: run.id, state: 'pending' }, data: { state: 'skipped', reason: 'interrupted', finishedAt: new Date() } });
    if (skipped.count > 0) return { status: 200, body: { ok: true } };
    // The scheduler claimed it between the read and this write: stop what it is now.
    run = await prisma.automationRun.findFirst({ where: { id: runId, automationId: a.id }, include: { workstream: { select: { id: true } } } });
    if (!run || (scope !== null && (run.instanceId ?? a.project.instanceId) !== scope)) return { status: 404, body: { error: 'Run not found' } };
  }
  if (run.state !== 'running') return { status: 409, body: { error: 'This run is not live' } };
  // The row first, then the interrupt: the turn-end the interrupt causes
  // would otherwise race this write (services/automations/scheduler.ts timeOutRuns).
  const stopped = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'running' }, { state: 'failed', reason: 'interrupted', finishedAt: new Date() });
  if (stopped === 0) return { status: 409, body: { error: 'This run is not live' } };
  const instanceId = run.instanceId ?? a.project.instanceId;
  if (run.workstream && instanceId) {
    await sendForProject({ userId: a.userId, instanceId }, 'chat-interrupt', { chatKey: chatKeyFor(run.executionProjectId ?? a.projectId, run.workstream.id) }, 10_000)
      .catch(err => console.warn(`[AUTOMATION] ${a.project.name}: interrupt failed: ${(err as Error).message}`));
  }
  // Stop owns the run's end: its notes push takes its place in the queue now,
  // ahead of any later run's pull, and the push and the branch summary and
  // report happen once the interrupt has stopped the turn's writes
  // (complete.ts settleInterruptedRun), not from the tree as it is mid-turn.
  await settleInterruptedRun(run.id, NOTES_PUSH_DELAY_MS);
  return { status: 200, body: { ok: true } };
}

/**
 * Keep a run in its automation's project, or stop keeping it (as asked), under
 * automations-rework-enabled for the owner and box: `{ kept: boolean }`. A kept run is never retired by keepRuns
 * (scheduler.ts retireBeyondKeep) and the sidebar lists it with the project's sessions. Only for an automation with a
 * project, and a run that still has its worktree. :runId is the run's id or its workstream's, as for Retire.
 */
export async function keepRunFor(user: Express.User, id: string, runId: string, raw: unknown): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (a.project.archived) return archivedResult;
  const box = a.project.instanceId ? await prisma.instance.findUnique({ where: { id: a.project.instanceId }, select: { id: true, name: true, kind: true } }) : null;
  if (!(await boolVariation(AUTOMATIONS_REWORK_FLAG, user, false, box))) return { status: 404, body: { error: 'Not found', code: 'rework_off' } };
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof body.kept !== 'boolean') return { status: 400, body: { error: 'kept must be true or false' } };
  if (body.kept && !a.userProjectId) return { status: 409, body: { error: 'This automation has no project to keep a run in', code: 'no_project' } };
  const run = await prisma.automationRun.findFirst({ where: { automationId: a.id, OR: [{ id: runId }, { workstreamId: runId }] } });
  if (!run) return { status: 404, body: { error: 'Run not found' } };
  if (body.kept && !run.workstreamId) return { status: 409, body: { error: "This run's worktree is gone", code: 'retired' } };
  if (!body.kept) {
    // Stopping needs no project: a kept run of an automation whose project was cleared can still be let go (Bugbot, #2354).
    await prisma.automationRun.update({ where: { id: run.id }, data: { keptAt: null } });
  } else if (!run.keptAt && !(await keepRun(run.id, new Date()))) {
    // A removal claimed it first (runRetire.ts), so a keep now would be confirmed and then lost (Devin, #2354).
    return { status: 409, body: { error: "This run's worktree is being retired", code: 'retiring' } };
  }
  return { status: 200, body: { ok: true, kept: body.kept } };
}

export async function retireRunFor(user: Express.User, id: string, runId: string, scope: string | null = null): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (outsideBoxScope(a, scope)) return boxScopedNotFound;
  // :runId is the run's id, or its workstream's (the sidebar knows a run by its worktree, and its list of runs is finite).
  const run = await prisma.automationRun.findFirst({ where: { automationId: a.id, OR: [{ id: runId }, { workstreamId: runId }] } });
  if (!run || (scope !== null && (run.instanceId ?? a.project.instanceId) !== scope)) return { status: 404, body: { error: 'Run not found' } };
  if (run.state === 'running' || run.state === 'pending') return { status: 409, body: { error: 'Stop the run first' } };
  if (!run.workstreamId) return { status: 200, body: { ok: true, already: true } };
  // A run kept in its project isn't retired from any menu (Lab's, the workspace's) while the rework is on: Stop keeping
  // it first (Devin, #2354). With the rework off a keep means nothing, so Retire drops it along with the worktree.
  let rework = false;
  if (run.keptAt) {
    const box = a.project.instanceId ? await prisma.instance.findUnique({ where: { id: a.project.instanceId }, select: { id: true, name: true, kind: true } }) : null;
    rework = await boolVariation(AUTOMATIONS_REWORK_FLAG, user, false, box);
    if (rework) return { status: 409, body: { error: 'This run is kept in its project; stop keeping it first', code: 'kept' } };
  }
  // Claimed like the sweep's (runRetire.ts), so a keep can't land while the worktree goes.
  const claimedAt = new Date();
  if (!(await claimRunRetire(run.id, claimedAt, { evenKept: !!run.keptAt && !rework }))) {
    return { status: 409, body: { error: 'This run is being kept or retired; reload and try again', code: 'retiring' } };
  }
  // A throw is a failed removal too, as in the sweep: the claim goes back either way (Bugbot, #2354). The run's
  // workstream may live in its own checkout project (executionProjectId), not the automation's home project.
  const result = await removeWorkstreamFor(user, run.executionProjectId ?? a.projectId, run.workstreamId, { force: false })
    .catch(err => ({ status: 500, body: { error: (err as Error).message } }));
  if (result.status >= 300 && result.status !== 404) {
    await releaseRunRetire(run.id, claimedAt);
    return result;
  }
  await finishRunRetire(run.id, claimedAt);
  return { status: 200, body: { ok: true } };
}

/** The notes file the runs share, read off the box. Owner only: it may hold anything a run wrote. */
export async function memoryFor(user: Express.User, id: string, scope: string | null = null): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (outsideBoxScope(a, scope)) return boxScopedNotFound;
  const latest = await prisma.automationRun.findFirst({
    where: { automationId: a.id, chatSessionId: { not: null }, instanceId: { not: null } },
    orderBy: { startedAt: 'desc' }, select: { instanceId: true },
  });
  const instanceId = latest?.instanceId ?? a.project.instanceId;
  if (scope !== null && instanceId !== scope) return boxScopedNotFound;
  if (!instanceId) return { status: 400, body: { error: 'This automation has no box' } };
  const box = await prisma.instance.findFirst({ where: { id: instanceId, userId: user.id }, select: { hostHome: true } });
  if (!box) return { status: 404, body: { error: 'The run box is unavailable' } };
  const path = `${memoryDir(box?.hostHome ?? `/home/${user.unixUsername}`, a.projectId)}/MEMORY.md`;
  try {
    const got = await sendForProject({ userId: a.userId, instanceId }, 'read-file', { path }, 10_000) as { content?: unknown };
    return { status: 200, body: { path, content: typeof got?.content === 'string' ? got.content.slice(0, 200_000) : null } };
  } catch (err) {
    const message = (err as Error).message;
    if (/ENOENT|no such file/i.test(message)) return { status: 200, body: { path, content: null } };
    return { status: 503, body: { error: `Could not read the notes file: ${message}`, path } };
  }
}

export async function deleteAutomationFor(user: Express.User, id: string, scope: string | null = null): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (outsideBoxScope(a, scope)) return boxScopedNotFound;
  const archived = await archiveOwnedProject(user, a.projectId, { boxScope: scope });
  // Its webhook can start the T3 task on the box: an archived automation keeps none.
  if (a.kind === T3_AUTOMATION_KIND && archived.status < 300) await forgetT3Hook(user.id, a.id).catch(() => {});
  // Nor a webhook: its URL and secret go with it, whatever the row says (a
  // credential a failed save left behind included; forgetting none is a no-op).
  if (archived.status < 300) await forgetWebhook(user.id, a.id).catch(() => {});
  // Nor an incoming webhook: every URL stops answering, and its secret goes.
  if (archived.status < 300) {
    for (const t of (a.triggers ?? []).filter(x => x.kind === 'webhook' && !x.revokedAt)) await revokeWebhookTrigger(user.id, t.id).catch(() => {});
  }
  return archived;
}

// ── Incoming webhook triggers: the owner's only ──

/** An owned automation's webhook trigger, or the refusal. */
type TriggerRow = NonNullable<AutomationRow['triggers']>[number];
type OwnedWebhook = { a: AutomationRow; t: TriggerRow };
const isRefusal = (x: OwnedWebhook | RouteResult): x is RouteResult => 'status' in x;

async function ownedWebhook(user: Express.User, id: string, triggerId: string): Promise<OwnedWebhook | RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  const t = (a.triggers ?? []).find(x => x.id === triggerId && x.kind === 'webhook');
  if (!t) return { status: 404, body: { error: 'No such webhook trigger on this automation' } };
  return { a, t };
}

const storeOff = (err: unknown): RouteResult | null =>
  err instanceof IncomingWebhookStoreUnavailable ? { status: 503, body: { error: err.message, code: 'credential_store_off' } } : null;

/** POST /:id/triggers `{kind: "webhook", settle?}`: a new incoming webhook; its URL is in this answer. */
/** Said with a new incoming webhook on an automation whose box is not woken for a run. */
export const WAKE_OFF_WARNING = "Wake box is off: a call that arrives while the box is asleep waits, queued, until the box is up. Turn Wake box on to start it for a call.";

export async function addTriggerFor(user: Express.User, id: string, raw: unknown): Promise<RouteResult> {
  const a = await owned(user, id);
  if (isResult(a)) return a;
  if (a.project.archived) return archivedResult;
  if (!(await flagFor(user, a.project.instanceId))) return disabled;
  if (!(await webhooksFor(user, a.project.instanceId))) return webhooksDisabled;
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (body.kind !== 'webhook') return { status: 400, body: { error: 'kind must be webhook; schedules are set with PATCH triggers' } };
  if (a.kind === T3_AUTOMATION_KIND) return { status: 400, body: { error: 'an incoming webhook needs a chat automation: a T3 task cannot take its events', code: 'webhook_t3' } };
  let settle: number | null = null;
  if (body.settle !== undefined && body.settle !== null) {
    settle = parseSettle(body.settle);
    if (settle === null) return { status: 400, body: { error: 'settle is a duration from 0s to 10m, such as 10s or 2m' } };
  }
  try {
    const minted = await addWebhookTrigger(user.id, a.id, { spec: webhookSpec(settle), settleSeconds: settle });
    console.log(`[AUTOMATION] ${user.unixUsername} ${a.project.name}: added incoming webhook ${minted.triggerId}`);
    const fresh = (await automationFor(user.id, a.id))!;
    // A call that finds the box parked waits for it, so with Wake box off a call can sit queued for hours.
    const warning = a.wakeBox ? undefined : WAKE_OFF_WARNING;
    return { status: 201, body: { ...minted, ...(warning ? { warning } : {}), automation: await automationView(fresh, user.id) } };
  } catch (err) {
    // A revoked webhook holds its place (a rotate brings it back), so it counts; deleteTriggerFor always lets one go to make room.
    if (err instanceof WebhookLimitReached) return { status: 409, body: { error: `at most ${MAX_WEBHOOK_TRIGGERS} webhook triggers, revoked ones included, and ${MAX_TRIGGERS} triggers in all; remove one to make room`, code: 'trigger_limit' } };
    const off = storeOff(err);
    if (off) return off;
    throw err;
  }
}

/** POST /:id/triggers/:tid/rotate: a new secret, the old URL dead at once; the new URL is in this answer. */
export async function rotateTriggerFor(user: Express.User, id: string, triggerId: string): Promise<RouteResult> {
  const found = await ownedWebhook(user, id, triggerId);
  if (isRefusal(found)) return found;
  if (found.a.project.archived) return archivedResult;
  if (!(await webhooksFor(user, found.a.project.instanceId))) return webhooksDisabled;
  try {
    const minted = await rotateWebhookTrigger(user.id, triggerId);
    console.log(`[AUTOMATION] ${user.unixUsername} ${found.a.project.name}: rotated incoming webhook ${triggerId}`);
    return { status: 200, body: minted };
  } catch (err) {
    const off = storeOff(err);
    if (off) return off;
    throw err;
  }
}

/** POST /:id/triggers/:tid/revoke: the URL answers 404 from now on; rotate brings it back with a new secret. */
export async function revokeTriggerFor(user: Express.User, id: string, triggerId: string): Promise<RouteResult> {
  const found = await ownedWebhook(user, id, triggerId);
  if (isRefusal(found)) return found;
  await revokeWebhookTrigger(user.id, triggerId);
  console.log(`[AUTOMATION] ${user.unixUsername} ${found.a.project.name}: revoked incoming webhook ${triggerId}`);
  return { status: 200, body: { triggerId, revoked: true } };
}

/** GET /:id/triggers/:tid/url: the full URL, for its owner. */
export async function triggerUrlFor(user: Express.User, id: string, triggerId: string): Promise<RouteResult> {
  const found = await ownedWebhook(user, id, triggerId);
  if (isRefusal(found)) return found;
  if (found.t.revokedAt || !found.t.secretHash) return { status: 409, body: { error: 'This webhook is revoked; rotate it for a new URL', code: 'revoked' } };
  const url = await revealUrl(user.id, found.t);
  if (!url) return { status: 503, body: { error: "The webhook's secret can't be read right now; rotate it for a new URL", code: 'secret_unreadable' } };
  return { status: 200, body: { triggerId, url } };
}

/**
 * DELETE /:id/triggers/:tid: a webhook trigger and its secret go (its events
 * stay). The automation keeps a trigger: a live webhook goes only while
 * another trigger can start a run, and a revoked one (which starts nothing,
 * but holds a place in addTriggerFor's cap) while any other trigger remains.
 */
export async function deleteTriggerFor(user: Express.User, id: string, triggerId: string): Promise<RouteResult> {
  const found = await ownedWebhook(user, id, triggerId);
  if (isRefusal(found)) return found;
  const outcome = await deleteWebhookTrigger(user.id, triggerId);
  if (outcome === 'last_trigger') return { status: 409, body: { error: 'An automation needs at least one trigger; revoke this one instead, or add another first', code: 'last_trigger' } };
  if (outcome === 'gone') return { status: 404, body: { error: 'No such webhook trigger on this automation' } };
  console.log(`[AUTOMATION] ${user.unixUsername} ${found.a.project.name}: removed incoming webhook ${triggerId}`);
  return { status: 200, body: { triggerId, removed: true } };
}

/**
 * GET /:id/events[?run=<id>&full=1]: what arrived and what became of it; owner and sharees. `text: false` leaves out
 * what the sender chose (preview, content type, payload). A team project's other members see the automation but get
 * 404 here, not an empty list: its payloads are the owner's and sharees' (store.ts seesRunDetails).
 */
export async function eventsListFor(user: Express.User, id: string, query: { run?: unknown; full?: unknown; text?: boolean }): Promise<RouteResult> {
  const a = await automationFor(user.id, id);
  if (!a || !(await seesRunDetails(a, user.id))) return { status: 404, body: { error: 'Automation not found' } };
  const runId = typeof query.run === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(query.run) ? query.run : undefined;
  // The cap's box is the destination box's, as dispatchWebhookEvents reads it: the automation's concrete runBox
  // pin, else the home box (Auto places a run later, and the home box stands in).
  const destBoxId = a.runBox && a.runBox !== AUTO_RUN_BOX && a.runBox !== a.project.instanceId ? a.runBox : null;
  const dest = destBoxId ? await prisma.instance.findFirst({ where: { id: destBoxId, userId: a.userId, autoTerminatedAt: null }, select: { id: true, name: true, kind: true } }) : null;
  const box = dest ?? (a.project.instanceId ? await prisma.instance.findUnique({ where: { id: a.project.instanceId }, select: { id: true, name: true, kind: true } }) : null);
  // The cap that gates the automation's runs is its owner's, whoever is looking.
  const owner = a.project.userId === user.id ? user : (await prisma.user.findUnique({ where: { id: a.project.userId } })) ?? user;
  const limits = await automationLimitsFor(owner, box);
  const events = await eventsFor(a.id, { runId, full: query.full === '1' || query.full === 'true', text: query.text, webhookRunsPerHour: limits.webhookRunsPerHour });
  return { status: 200, body: { events, webhookRunsPerHour: limits.webhookRunsPerHour } };
}

export function automationsRouter(): Router {
  const router = Router();
  router.get('/', requireAuth, asyncHandler(async (req, res) => sendResult(res, await listAutomationsFor(req.user!))));
  router.post('/', requireAuth, asyncHandler(async (req, res) => sendResult(res, await createAutomationFor(req.user!, req.body))));
  router.post('/preview', requireAuth, asyncHandler(async (req, res) => sendResult(res, await previewScheduleFor(req.user!, req.body))));
  router.get('/:id', requireAuth, asyncHandler(async (req, res) => sendResult(res, await automationDetailFor(req.user!, req.params.id))));
  router.patch('/:id', requireAuth, asyncHandler(async (req, res) => sendResult(res, await updateAutomationFor(req.user!, req.params.id, req.body))));
  router.post('/:id/run', requireAuth, asyncHandler(async (req, res) => sendResult(res, await runNowFor(req.user!, req.params.id))));
  router.post('/:id/runs/:runId/stop', requireAuth, asyncHandler(async (req, res) => sendResult(res, await stopRunFor(req.user!, req.params.id, req.params.runId))));
  router.post('/:id/runs/:runId/retire', requireAuth, asyncHandler(async (req, res) => sendResult(res, await retireRunFor(req.user!, req.params.id, req.params.runId))));
  router.post('/:id/runs/:runId/keep', requireAuth, asyncHandler(async (req, res) => sendResult(res, await keepRunFor(req.user!, req.params.id, req.params.runId, req.body))));
  router.get('/:id/memory', requireAuth, asyncHandler(async (req, res) => sendResult(res, await memoryFor(req.user!, req.params.id))));
  router.delete('/:id', requireAuth, asyncHandler(async (req, res) => sendResult(res, await deleteAutomationFor(req.user!, req.params.id))));
  router.post('/:id/triggers', requireAuth, asyncHandler(async (req, res) => sendResult(res, await addTriggerFor(req.user!, req.params.id, req.body))));
  router.post('/:id/triggers/:tid/rotate', requireAuth, asyncHandler(async (req, res) => sendResult(res, await rotateTriggerFor(req.user!, req.params.id, req.params.tid))));
  router.post('/:id/triggers/:tid/revoke', requireAuth, asyncHandler(async (req, res) => sendResult(res, await revokeTriggerFor(req.user!, req.params.id, req.params.tid))));
  router.get('/:id/triggers/:tid/url', requireAuth, asyncHandler(async (req, res) => sendResult(res, await triggerUrlFor(req.user!, req.params.id, req.params.tid))));
  router.delete('/:id/triggers/:tid', requireAuth, asyncHandler(async (req, res) => sendResult(res, await deleteTriggerFor(req.user!, req.params.id, req.params.tid))));
  router.get('/:id/events', requireAuth, asyncHandler(async (req, res) => sendResult(res, await eventsListFor(req.user!, req.params.id, req.query))));
  return router;
}
