/**
 * Keeping space links true to Slack: the
 * pause on a Slack Connect share, and the reconcile, which checks every linked
 * channel with `conversations.info` on the leader at startup and daily.
 *
 * [S4] Whether Slack delivers termag's own removal (`member_left_channel`,
 * `channel_left`, `group_left`) and renames reliably is pending the spike;
 * `channel_left` "is sometimes withheld". slack/channelEvents.ts acts on the
 * events when they come, and the reconcile catches what they missed:
 *
 *   archived                      unlink, archived
 *   shared with another org       pause, ext_shared
 *   no longer shared              lift an ext_shared pause
 *   termag not a member, or the
 *   bot can't see it any more     unlink, removed
 *   renamed, or made private      the row follows
 *
 * and sets `lastCheckedAt`. A Slack error other than channel_not_found leaves
 * the link as it is, to be checked next time.
 */
import { failRoot, traceSweep } from '../tracing/spans';
import { unlink, type LinkDeps } from './link';
import { spaceWords, targetPhrase, type TargetWords } from './target';

export const RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** After startup, so the Slack connection and the lease have settled. */
export const RECONCILE_STARTUP_DELAY_MS = 2 * 60 * 1000;
/** Between conversations.info calls (Tier 3: 50+ a minute). */
export const RECONCILE_PACE_MS = 1_500;

/** What Slack calls the space (tech spec §18.3): its project, else the team space. */
async function wordsOf(ld: LinkDeps, spaceId: string): Promise<TargetWords> {
  const space = await ld.spaces.findSpace(spaceId);
  if (!space) return spaceWords(spaceId);
  return ld.targetWords ? ld.targetWords(space).catch(() => spaceWords(space.name)) : spaceWords(space.name);
}

function slackErrorOf(err: unknown): string {
  const e = err as { data?: { error?: string }; message?: string };
  return e?.data?.error || e?.message || 'unknown_error';
}

/**
 * Pauses a link because the channel is shared with another organisation:
 * answers stop until an owner unlinks it. Records `slack.channel_pause` in the
 * space's audit (where termag shows it) and DMs each of the space's owners in
 * Slack. A no-op for a channel that isn't linked or is already paused.
 */
export async function pauseLink(ld: LinkDeps, channelId: string, reason: 'ext_shared', via: 'slack_event' | 'reconcile', now = new Date()): Promise<boolean> {
  const row = await ld.store.pauseChannel(channelId, reason, now);
  if (!row) return false;
  const spaceSlack = await ld.store.spaceSlackById(row.spaceSlackId);
  if (!spaceSlack) return true;
  await ld.spaces.recordEvent({
    spaceId: spaceSlack.spaceId, actorUserId: 'system', action: 'slack.channel_pause', surface: 'slack',
    note: `linkedVia=${via}; reason=${reason}; channel=${channelId}; name=#${row.name}`,
  });
  if (ld.slack) {
    const owners = [...(await ld.spaces.memberRoles(spaceSlack.spaceId))].filter(([, role]) => role === 'owner').map(([id]) => id);
    const text = `#${row.name} was shared with another organisation (Slack Connect), so termag paused this channel's link to ${targetPhrase(await wordsOf(ld, spaceSlack.spaceId))}: it won't answer there. Unlink it with \`/t unlink\` in the channel, or in termag.`;
    for (const slackId of (await ld.store.slackIdsOf(owners)).values()) {
      await ld.slack.chat.postMessage({ channel: slackId, text })
        .catch(err => console.error(`[SPACE-SLACK] Telling ${slackId} about the pause of ${channelId} failed:`, slackErrorOf(err)));
    }
  }
  return true;
}

/**
 * Lifts a Slack Connect pause once the channel is no longer shared with
 * another organisation (`channel_unshared`): only a pause whose reason was the
 * share, never another kind. Records `slack.channel_resume` and tells the
 * owners. A no-op otherwise.
 */
export async function resumeLink(ld: LinkDeps, channelId: string, reason: 'ext_shared', via: 'slack_event' | 'reconcile'): Promise<boolean> {
  const row = await ld.store.resumeChannel(channelId, reason);
  if (!row) return false;
  const spaceSlack = await ld.store.spaceSlackById(row.spaceSlackId);
  if (!spaceSlack) return true;
  // The entry point goes in the note as linkedVia=, as for every slack.* event
  // (SpaceEvent.via keeps its meaning: the box access was inherited through).
  await ld.spaces.recordEvent({
    spaceId: spaceSlack.spaceId, actorUserId: 'system', action: 'slack.channel_resume', surface: 'slack',
    note: `linkedVia=${via}; reason=${reason}; channel=${channelId}; name=#${row.name}`,
  });
  if (ld.slack) {
    const owners = [...(await ld.spaces.memberRoles(spaceSlack.spaceId))].filter(([, role]) => role === 'owner').map(([id]) => id);
    const text = `#${row.name} is no longer shared with another organisation, so its link to ${targetPhrase(await wordsOf(ld, spaceSlack.spaceId))} is active again.`;
    for (const slackId of (await ld.store.slackIdsOf(owners)).values()) {
      await ld.slack.chat.postMessage({ channel: slackId, text })
        .catch(err => console.error(`[SPACE-SLACK] Telling ${slackId} about the resume of ${channelId} failed:`, slackErrorOf(err)));
    }
  }
  return true;
}

export interface ReconcileResult { checked: number; unlinked: number; paused: number; resumed: number; refreshed: number; refrozen: number; failed: number }

/** One pass over every linked channel. */
export async function reconcileLinks(ld: LinkDeps, opts: { now?: () => Date; pace?: (ms: number) => Promise<void>; paceMs?: number } = {}): Promise<ReconcileResult> {
  const result: ReconcileResult = { checked: 0, unlinked: 0, paused: 0, resumed: 0, refreshed: 0, refrozen: 0, failed: 0 };
  if (!ld.slack) return result;
  const now = opts.now ?? (() => new Date());
  const pace = opts.pace ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const drop = async (channelId: string, reason: 'archived' | 'removed') => {
    const res = await unlink(ld, { channelId, actor: null, via: 'reconcile', reason, mode: 'commit' });
    if (res.kind === 'unlinked') result.unlinked++;
  };

  // One channel's failure (a database blip mid-unlink) is counted and logged, and the pass goes on to the rest.
  const channelFailed = (channelId: string, err: unknown) => {
    result.failed++;
    failRoot(err);
    console.error(`[SPACE-SLACK] Reconcile: ${channelId} failed:`, (err as Error).message);
  };

  const channels = await ld.store.linkedChannels();
  for (const [i, row] of channels.entries()) {
    if (i > 0) await pace(opts.paceMs ?? RECONCILE_PACE_MS);
    let info;
    try {
      info = (await ld.slack.conversations.info({ channel: row.channelId })).channel;
    } catch (err) {
      const error = slackErrorOf(err);
      // The bot can't see it: removed from a private channel, or the channel is gone.
      if (error === 'channel_not_found') {
        result.checked++;
        await drop(row.channelId, 'removed').catch(e => channelFailed(row.channelId, e));
        continue;
      }
      result.failed++;
      failRoot(err);
      console.error(`[SPACE-SLACK] Reconcile: conversations.info ${row.channelId} failed:`, error);
      continue;
    }
    result.checked++;
    if (!info) { result.failed++; continue; }
    try {
      if (info.is_archived) { await drop(row.channelId, 'archived'); continue; }
      if (info.is_member === false) { await drop(row.channelId, 'removed'); continue; }
      if (info.is_ext_shared && !row.pausedAt && await pauseLink(ld, row.channelId, 'ext_shared', 'reconcile', now())) result.paused++;
      // A missed channel_unshared: the share ended, so its pause (and only that kind) lifts.
      if (info.is_ext_shared === false && row.pausedAt && row.pauseReason === 'ext_shared'
        && await resumeLink(ld, row.channelId, 'ext_shared', 'reconcile')) result.resumed++;
      const patch: { name?: string; isPrivate?: boolean; lastCheckedAt: Date } = { lastCheckedAt: now() };
      if (info.name && info.name !== row.name) patch.name = info.name;
      if (typeof info.is_private === 'boolean' && info.is_private !== row.isPrivate) patch.isPrivate = info.is_private;
      if (patch.name !== undefined || patch.isPrivate !== undefined) result.refreshed++;
      await ld.store.refreshChannel(row.channelId, patch);
    } catch (err) {
      channelFailed(row.channelId, err);
    }
  }
  // An unlink whose freeze failed after the row was marked: its channel is no
  // longer in linkedChannels, so its space threads are frozen again here.
  const freezer = ld.freezer;
  const refreeze = freezer?.unfrozenUnlinkedChannels && freezer.refreezeUnlinked ? await freezer.unfrozenUnlinkedChannels().catch(err => { channelFailed('(unfrozen threads)', err); return []; }) : [];
  for (const channelId of refreeze) {
    try {
      // Guarded: a channel relinked since it was listed is left alone.
      if (await freezer!.refreezeUnlinked!(channelId, now()) > 0) result.refrozen++;
    } catch (err) {
      channelFailed(channelId, err);
    }
  }
  return result;
}

/**
 * The leader's schedule: once after startup, then daily, each pass its own
 * `termag.sweep.space-link-reconcile` trace. Returns stop. `skip` is read each
 * pass: the fake workspace's channels aren't real Slack's, and asking Slack
 * about them would unlink them as removed.
 */
export function startReconcile(ld: () => LinkDeps, opts: { skip?: () => boolean; reconcile?: typeof reconcileLinks } = {}): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const tick = traceSweep('space-link-reconcile', async () => {
    if (opts.skip?.()) return;
    try {
      const r = await (opts.reconcile ?? reconcileLinks)(ld());
      if (r.checked || r.failed || r.refrozen) console.log(`[SPACE-SLACK] Reconcile: ${r.checked} checked, ${r.unlinked} unlinked, ${r.paused} paused, ${r.resumed} resumed, ${r.refreshed} updated, ${r.refrozen} refrozen, ${r.failed} failed`);
    } catch (err) {
      failRoot(err);
      console.error('[SPACE-SLACK] Reconcile failed:', (err as Error).message);
    }
  });
  const pass = async () => {
    if (stopped) return;
    await tick();
    if (!stopped) timer = setTimeout(pass, RECONCILE_INTERVAL_MS);
  };
  timer = setTimeout(pass, RECONCILE_STARTUP_DELAY_MS);
  timer.unref?.();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
