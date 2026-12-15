/**
 * Product events: what people do with termag, as OpenTelemetry signals in the
 * same telemetry project as everything else. Each event is one log record, `event.name` set, plus one
 * increment of the `termag.product.events` counter by name, both through the
 * global API: with no provider registered (services/otel.ts, nothing to send
 * to) every call here is a no-op, as for services/spawnMetrics.ts.
 *
 * Every event carries `termag.user.id` (the user id, the key the
 * browser SDK and the agents' resources use) and, when a box is involved,
 * `termag.box.id` (the instance id), so a funnel joins browser
 * sessions, agent telemetry and these on the same two keys. Metadata only:
 * attribute values are enums, ids, names, counts and seconds. Never a prompt,
 * pane text, a brief, an email or a credential; a string value longer than
 * MAX_VALUE_LENGTH is cut, as a guard against a caller passing a message. The
 * one exception is `session.titled`, a chat's few-word title, which its owner
 * can turn off (services/sessionTitleEvent.ts).
 *
 * An event `product-event-spans` names is also one span, from a provider no
 * request sampling reaches (services/productEventSpans.ts), and then its log
 * record and its span carry the same `event.id`. Unnamed events are as before.
 */
import { metrics, type Attributes, type Counter } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { onOtelReady } from './otel';
import { emitProductEventSpan, EVENT_ID, newEventId, productEventSpansOn } from './productEventSpans';

export const PRODUCT_EVENT_SCOPE = 'termag.product';
export const PRODUCT_EVENT_COUNTER = 'termag.product.events';
const USER = 'termag.user.id';
const BOX = 'termag.box.id';
const MAX_VALUE_LENGTH = 128;

/** The vocabulary. Add here first. */
export const PRODUCT_EVENTS = [
  'project.created',
  'agent.session.started',
  'agent.session.ended',
  'agent.status.changed',
  'workstream.created',
  'share.invited',
  'cloud.session.queued',
  'cloud.session.placed',
  'cloud.session.started',
  'cloud.session.ended',
  'box.provisioned',
  // A new box's first connect: cold provisioning time (services/boxPowerEvents.ts).
  'box.ready',
  'box.resumed',
  // A warm-pool claim, hit or miss, by size, for tuning box-warm-pool-sizes
  // (services/warmPoolSizes.ts).
  'box.pool.claim',
  // Every stop or hibernate asked for, whoever asked, and what the power
  // sweep settled it to (services/boxPowerEvents.ts).
  'box.sleep.requested',
  'box.sleep.settled',
  // Auto-stop idle boxes: the warning, the park,
  // what held a box up, Keep running, and whether a DM reached the owner.
  // Starts are box.resumed, which says who started the box and how long
  // after an auto-park.
  'box.idle.warned',
  'box.parked',
  'box.park.deferred',
  'box.kept_running',
  'box.idle.notice',
  // A resize that ran (services/boxResize.ts): from, to, who asked, how long, how it ended.
  'box.resize',
  // A root-disk grow that ended, and how many of its file-system tries found the root full
  // (services/boxDisk.ts); a box update that found the disk low, and what it freed
  // (routes/boxUpdatePolicy.ts, from deploy/termag-box-update's report).
  'box.disk.grow',
  'box.disk.low',
  // One run of a box's disk hygiene (deploy/termag-bazel-hygiene: stale Bazel output
  // bases, the unclaimed baked base, old repository contents), by tier and trigger
  // (routes/boxUpdatePolicy.ts POST /disk-hygiene, services/boxDiskHygiene.ts).
  'box.disk.hygiene',
  'environment.setup',
  // Preview links
  // (services/previewLinkTelemetry.ts). requested_by_agent: `termag preview
  // request` (services/previewLinkRequests.ts).
  'preview_link.published',
  'preview_link.opened',
  'preview_link.refused',
  'preview_link.revoked',
  'preview_link.ended',
  'preview_link.requested_by_agent',
  'preview_link.viewer_removed',
  'cli.command',
  'slack.command',
  // A `termag ask` message the orchestrator took (services/askService.ts): one per
  // message created, a new thread's first or a follow-up, by its sender.
  'ask.sent',
  // What work leaves a box (docs/agents/observability.md): a push through the
  // GitHub broker (services/githubAuthz.ts), and a PR the agent's own shell
  // opened or merged, from the PostToolUse milestone (routes/status.ts).
  'github.push',
  'pr.opened',
  'pr.merged',
  // A file an agent wrote or edited, by the top two directories of its path
  // in the checkout (routes/status.ts, POST /api/status/edit).
  'agent.file.edited',
  // An MCP tool call, by server (a known one, else other) and outcome
  // (routes/status.ts, POST /api/status/mcp; services/mcpUseEvent.ts).
  'agent.mcp.used',
  // A chat's session title, generated or a person's, where its owner leaves
  // Settings > Telemetry on (services/sessionTitleEvent.ts).
  'session.titled',
  // Where agents and people save files: one per
  // upload signed, under project-files-enabled (services/projectFiles.ts recordFilesSaved).
  'files.saved',
  // A file moved between Project files and My files (routes/spaces.ts files/move-to).
  'files.moved',
  'try_early.toggled',
  // A New session's start, create to first assistant text, by phase (services/sessionStartTiming.ts).
  'session.start.timed',
  // A long Claude chat compacted for being idle, before its prompt cache went cold (services/idleCompaction.ts), at
  // the compact turn's end: how it went, the context it had and how long it had sat, and whether it ran as Full access
  // (chat-idle-compaction-full-access-enabled).
  'chat.idle_compacted',
  // The desktop app in use, at most once every four hours per user
  // (services/software/clients.ts). The browser sends its own client.opened.
  'client.opened',
] as const;
export type ProductEventName = typeof PRODUCT_EVENTS[number];

/** Who and where: the user id, and the box when there is one. */
export interface ProductEventContext {
  user: string | null | undefined;
  box?: string | null;
}

export type ProductEventValue = string | number | boolean | null | undefined;
export type ProductEventDetail = Record<string, ProductEventValue>;

/** A built record: what emit() sends, exposed for tests and the counter. */
export interface ProductEventRecord {
  name: ProductEventName;
  attributes: Attributes;
}

/**
 * The attributes of one event: the keys, then the detail under `termag.`
 * (`provider` → `termag.provider`), skipping null and undefined. Pure.
 */
export function productEventRecord(name: ProductEventName, ctx: ProductEventContext, detail: ProductEventDetail = {}): ProductEventRecord {
  const attributes: Attributes = { 'event.name': name };
  if (ctx.user) attributes[USER] = ctx.user;
  if (ctx.box) attributes[BOX] = ctx.box;
  for (const [key, value] of Object.entries(detail)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    attributes[`termag.${key}`] = typeof value === 'string' ? value.slice(0, MAX_VALUE_LENGTH) : value;
  }
  return { name, attributes };
}

let counter: Counter | null = null;
function eventsCounter(): Counter {
  counter ??= metrics.getMeter(PRODUCT_EVENT_SCOPE).createCounter(PRODUCT_EVENT_COUNTER, {
    description: 'Product events by event.name (one per log record of the same name)',
  });
  return counter;
}

// The counter is looked up lazily and cached, and a usage report can record the first
// event while initOtel still waits for the collector's config: the counter that binds
// is then the global API's no-op, and without this it would stay one for the process's
// life — the logs resume when the providers land, the counts would not. Re-bind then.
onOtelReady(() => { counter = null; });

/** Record one event. Never throws: telemetry must not fail the action it describes. */
export function recordProductEvent(name: ProductEventName, ctx: ProductEventContext, detail: ProductEventDetail = {}): void {
  try {
    const record = productEventRecord(name, ctx, detail);
    if (productEventSpansOn(name)) {
      record.attributes[EVENT_ID] = newEventId();
      try {
        emitProductEventSpan(name, record.attributes);
      } catch (err) {
        console.warn(`[PRODUCT] could not record ${name}'s span:`, (err as Error).message);
      }
    }
    logs.getLogger(PRODUCT_EVENT_SCOPE).emit({
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: name,
      attributes: record.attributes,
    });
    const counted: Attributes = { 'event.name': name };
    if (ctx.box) counted[BOX] = ctx.box;
    eventsCounter().add(1, counted);
  } catch (err) {
    console.warn(`[PRODUCT] could not record ${name}:`, (err as Error).message);
  }
}

/** Test hook: the counter is re-created from the current global meter provider. */
export function resetProductEventsForTests(): void {
  counter = null;
}
