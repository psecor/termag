/**
 * Suspension: a person's access to termag ends at
 * once and can be given back. `suspendUser` marks the user suspended, which
 * services/ownerAccess.ts and the sign-in code turn into a refusal on every
 * path (sign-in, web sessions, device sign-ins, box and admin tokens, the
 * agent socket, the CLI API, the gateways, the MCP and API brokers), then
 * ends what they could still use: their agent tokens and CLI sign-ins are
 * revoked, their running boxes are stopped (never terminated, disks kept) and
 * their connected agent sockets are closed. Nothing is deleted: connectors,
 * stored credentials, projects, spaces and boxes stay.
 *
 * `liftSuspension` clears the mark and brings back the box tokens the
 * suspension revoked, so a stopped box connects again when it is started.
 * `purgeUser` is the manual step after it, for a user who is already
 * suspended: it deletes their MCP connectors (revoking upstream, Slack's
 * auth.revoke included), their stored GitHub and Fireworks credentials, and
 * terminates their boxes. Both suspension and purge are idempotent, and each
 * step records its outcome; a failed step does not stop the others.
 */

import { SCIM_ACTOR, linkedReason } from '../routes/scim';
import { prisma } from '../db';
import type { Prisma } from '@prisma/client';
import { requestPower } from './boxPower';
import { getBoxConfig } from './boxProvisioner';
import { manualTeardownHint } from './boxTeardownHint';
import { parseSharedBoxRole } from './boxSharedRole';
import { POWER_TRANSITIONS } from './boxPowerPolicy';
import { deleteCredentials, getCredentialStoreConfig } from './credentialStore';
import { FIREWORKS_PROVIDER } from './fireworksKey';
import { abortSlackRunsForUser, applySuspend, broadcastSuspend } from './suspendListener';
import { deleteConnector, forgetConnectorOAuth, listConnectors } from './mcpConnectorStore';
import { terminateOwnedBox } from '../routes/instances';

export type StepOutcome = 'done' | 'failed' | 'skipped';
export interface SuspensionStep {
  step: 'mark' | 'tokens' | 'sessions' | 'boxes' | 'sockets' | 'connectors' | 'credentials';
  outcome: StepOutcome;
  detail: string;
}

export interface SuspendResult {
  userId: string;
  email: string;
  suspendedAt: string;
  reason: string;
  /** The mark was already set before this call. */
  alreadySuspended: boolean;
  steps: SuspensionStep[];
}

export interface Actor { id?: string; googleEmail: string }

type PurgeUser = Parameters<typeof terminateOwnedBox>[0];
type BoxRow = { id: string; name: string; kind: string; status: string };

/** What the steps touch; the defaults are the database and the services above, tests pass fakes. */
export interface SuspensionEffects {
  now: () => Date;
  boxes: (userId: string) => Promise<BoxRow[]>;
  /** Terminated EC2 boxes whose EC2 is left to a person (services/boxTeardownHint.ts), which stay listed on every purge. */
  pendingTeardowns: (userId: string) => Promise<Array<BoxRow & { hint: string }>>;
  stopBox: (boxId: string) => Promise<void>;
  /** Terminates the box; resolves to the manual EC2 teardown instruction when the terminate leaves the EC2 for a person to remove. */
  terminateBox: (user: PurgeUser, boxId: string) => Promise<string | undefined>;
  /** Whether this orchestrator can stop boxes (box provisioning is configured). */
  canStopBoxes: () => boolean;
  /** Closes the user's agent sockets in this process; returns how many closed. */
  dropSockets: (userId: string) => number;
  /** Tells every orchestrator process to do the same (services/suspendBus.ts); rejects when it could not. */
  broadcastSuspend: (userId: string) => Promise<void>;
  /** Ends the user's in-flight Slack turns in this process; returns how many. */
  abortSlackRuns: (userId: string) => Promise<number>;
  connectors: (userId: string) => Promise<Array<{ id: string; name: string; authType: string; oauthMetadata?: unknown; userId: string }>>;
  /** Revokes an oauth connector's tokens upstream, Slack included, and deletes its stored secrets. */
  forgetConnector: (connector: { id: string; userId: string; oauthMetadata?: unknown }) => Promise<void>;
  deleteConnector: (userId: string, connectorId: string) => Promise<boolean>;
  deleteCredentials: (userId: string, providers: string[]) => Promise<void>;
  log: (line: string) => void;
}

export const defaultEffects: SuspensionEffects = {
  now: () => new Date(),
  boxes: userId => prisma.instance.findMany({ where: { userId, status: { not: 'terminated' } }, select: { id: true, name: true, kind: true, status: true } }),
  pendingTeardowns: async userId => {
    const rows = await prisma.instance.findMany({
      where: { userId, status: 'terminated', kind: 'ec2' },
      select: { id: true, name: true, kind: true, status: true, ec2InstanceId: true, cleanedUpAt: true, readyAt: true, lastConnectedAt: true, iamRoleName: true, iamInstanceProfileName: true, iamRoleShared: true },
    });
    const provisioned = getBoxConfig() !== null;
    return rows.flatMap(r => { const hint = manualTeardownHint(r, provisioned, parseSharedBoxRole(process.env)); return hint ? [{ id: r.id, name: r.name, kind: r.kind, status: r.status, hint }] : []; });
  },
  stopBox: async boxId => {
    const box = await prisma.instance.findUniqueOrThrow({ where: { id: boxId } });
    await requestPower(box, 'stop');
  },
  terminateBox: async (user, boxId) => {
    const r = await terminateOwnedBox(user, boxId, true, { agentMayBeOffline: true });
    if (r.status >= 400) throw new Error(String((r.body as { error?: string }).error ?? `HTTP ${r.status}`));
    const body = r.body as { manualTeardown?: boolean; hint?: string };
    return body.manualTeardown ? body.hint : undefined;
  },
  canStopBoxes: () => getBoxConfig() !== null,
  dropSockets: applySuspend,
  broadcastSuspend,
  abortSlackRuns: abortSlackRunsForUser,
  connectors: userId => listConnectors(userId),
  forgetConnector: c => forgetConnectorOAuth(c, { slackRevoke: true }),
  deleteConnector,
  deleteCredentials,
  log: line => console.warn(line),
};

async function step(steps: SuspensionStep[], name: SuspensionStep['step'], run: () => Promise<{ outcome?: StepOutcome; detail: string }>): Promise<void> {
  try {
    const r = await run();
    steps.push({ step: name, outcome: r.outcome ?? 'done', detail: r.detail });
  } catch (err) {
    steps.push({ step: name, outcome: 'failed', detail: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 120);

/**
 * Suspends the user. Null for no such user. A user already suspended keeps the
 * first time and reason, and every step runs again over what is left.
 */
export async function suspendUser(
  userId: string, reason: string, actor: Actor, fx: SuspensionEffects = defaultEffects,
): Promise<SuspendResult | null> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return null;
  const at = fx.now();
  const steps: SuspensionStep[] = [];
  const alreadySuspended = !!user.suspendedAt;
  let suspendedAt = user.suspendedAt ?? at;
  let suspendedReason = user.suspendedReason ?? reason;

  // An admin's suspension of a user Okta suspended takes the suspension over: Okta lifts only what it set, so it must not lift an incident response.
  // One conditional write, so a lift that landed since the read leaves the row as that lift left it.
  const takeOver = alreadySuspended && user.suspendedBy === SCIM_ACTOR && actor.googleEmail !== SCIM_ACTOR;

  // The mark first: from here every path refuses the person, whatever the later steps do.
  await step(steps, 'mark', async () => {
    if (takeOver) {
      // A second account Okta suspended with another keeps its link in the reason, which a reactivation of the first looks for.
      const linked = !!user.suspendedReason?.startsWith(linkedReason(''));
      const taken = linked ? `${user.suspendedReason}; ${reason}`.slice(0, 600) : reason;
      const r = await prisma.user.updateMany({ where: { id: userId, suspendedBy: SCIM_ACTOR }, data: { suspendedBy: actor.googleEmail, suspendedReason: taken } });
      if (r.count === 1) { suspendedReason = taken; return { detail: `suspended since ${suspendedAt.toISOString()}; now held by an admin` }; }
      // A lift landed since the read: the admin's suspension is made afresh, so the steps below never run over a user who is not suspended.
      const again = await prisma.user.updateMany({ where: { id: userId, suspendedAt: null }, data: { suspendedAt: at, suspendedReason: taken, suspendedBy: actor.googleEmail } });
      if (again.count === 1) { suspendedAt = at; suspendedReason = taken; return { detail: 'suspended (an Okta suspension was lifted meanwhile)' }; }
      return { detail: 'suspended meanwhile by another request' };
    }
    if (!alreadySuspended) await prisma.user.update({ where: { id: userId }, data: { suspendedAt, suspendedReason, suspendedBy: actor.googleEmail } });
    return { detail: alreadySuspended ? `already suspended since ${suspendedAt.toISOString()}` : 'suspended' };
  });

  await step(steps, 'tokens', async () => {
    // Every token they hold: their boxes', their per-user agents' and admin tokens. The mark says a suspension revoked it, so a lift brings a box's own back.
    const r = await prisma.agentToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: at, revokedBySuspension: true } });
    return { detail: `${r.count} agent/admin token(s) revoked` };
  });
  await step(steps, 'sessions', async () => {
    const r = await prisma.cliSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: at } });
    // Before the boxes step: a Slack turn runs `claude` with bypassPermissions as this backend's user.
    const slackRuns = await fx.abortSlackRuns(userId);
    return { detail: `${r.count} CLI sign-in(s) revoked; ${slackRuns} Slack run(s) stopped here` };
  });

  await step(steps, 'sockets', async () => {
    // By owner, not by the box list: a failed listing must not leave a socket open.
    const n = fx.dropSockets(userId);
    await fx.broadcastSuspend(userId);
    return { detail: `${n} agent socket(s) closed here; other processes told` };
  });

  await step(steps, 'boxes', async () => {
    const boxes = await fx.boxes(userId);
    if (!fx.canStopBoxes()) return { outcome: 'skipped', detail: `${boxes.length} box(es) left running: box provisioning is not configured on this orchestrator` };
    const stoppable = new Set<string>(POWER_TRANSITIONS.stop.from);
    const results: string[] = [];
    let failed = 0;
    for (const box of boxes) {
      if (box.kind !== 'ec2' || !stoppable.has(box.status)) { results.push(`${box.name}: left as ${box.status}`); continue; }
      try { await fx.stopBox(box.id); results.push(`${box.name}: stopping`); } catch (err) {
        failed++;
        results.push(`${box.name}: ${errText(err)}`);
      }
    }
    return { outcome: failed ? 'failed' : boxes.length ? 'done' : 'skipped', detail: results.join('; ') || 'no boxes' };
  });

  fx.log(`[SUSPEND] ${user.googleEmail} (${userId}) suspended by ${actor.googleEmail}: ${reason}; ${steps.map(s => `${s.step}=${s.outcome}`).join(' ')}`);
  return { userId, email: user.googleEmail, suspendedAt: suspendedAt.toISOString(), reason: suspendedReason, alreadySuspended, steps };
}

export interface LiftResult { userId: string; email: string; wasSuspended: boolean; boxTokensRestored: number }
export type LiftOutcome = LiftResult | { refused: 'not-found' | 'purge-in-progress' | 'not-owner' };

class PurgeInProgress extends Error {}
class NotOwner extends Error {}

/**
 * Lifts the suspension: sign-in works again and each box's own token the
 * suspension revoked is valid again, so a box started afterwards connects.
 * CLI sign-ins and admin tokens stay revoked, and nothing deleted is restored.
 */
export async function liftSuspension(
  userId: string, actor: Actor, fx: Pick<SuspensionEffects, 'log'> = defaultEffects, opts: { onlyBy?: string } = {},
): Promise<LiftOutcome> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { refused: 'not-found' };
  // One transaction: the box tokens come back and the mark clears together, so a failure leaves
  // the user suspended with its tokens still marked, and a repeat finds both. A user who is no
  // longer marked still has any tokens a half-finished earlier lift left revoked restored.
  // The mark clears only while no purge holds its claim (purgeUser), and that write comes
  // first: a refusal throws, which rolls the token writes back.
  let restored: number;
  try {
    restored = await prisma.$transaction(async tx => {
      if (user.suspendedAt) {
        const cleared = await tx.user.updateMany({
          where: { id: userId, suspendedAt: { not: null }, ...(opts.onlyBy ? { suspendedBy: opts.onlyBy } : {}), ...claimLive(new Date()) },
          data: { suspendedAt: null, suspendedReason: null, suspendedBy: null },
        });
        if (cleared.count === 0) {
          // Another lift may have cleared it first; a purge holding the claim is the refusal.
          const now = await tx.user.findUnique({ where: { id: userId }, select: { suspendedAt: true, suspendedBy: true } });
          // `onlyBy` is judged in the write itself, so a suspension an admin set since the caller read the user is not lifted.
          if (now?.suspendedAt && opts.onlyBy && now.suspendedBy !== opts.onlyBy) throw new NotOwner();
          if (now?.suspendedAt) throw new PurgeInProgress();
        }
      }
      const restoredTokens = await tx.agentToken.updateMany({
        where: { userId, revokedBySuspension: true, scope: 'agent', instance: { status: { notIn: ['terminated', 'quarantined'] } }, instanceId: { not: null } },
        data: { revokedAt: null },
      });
      await tx.agentToken.updateMany({ where: { userId, revokedBySuspension: true }, data: { revokedBySuspension: false } });
      return restoredTokens.count;
    });
  } catch (err) {
    if (err instanceof PurgeInProgress) return { refused: 'purge-in-progress' };
    if (err instanceof NotOwner) return { refused: 'not-owner' };
    throw err;
  }
  fx.log(`[SUSPEND] ${user.googleEmail} (${userId}) lifted by ${actor.googleEmail}${user.suspendedAt ? '' : ' (was not suspended)'}; ${restored} box token(s) restored`);
  return { userId, email: user.googleEmail, wasSuspended: !!user.suspendedAt, boxTokensRestored: restored };
}

export interface PurgeResult { userId: string; email: string; steps: SuspensionStep[] }
export type PurgeOutcome = PurgeResult | { refused: 'not-found' | 'not-suspended' | 'purge-in-progress' };

/** A purge claim older than this no longer holds a lift off: its process is taken to have died. */
export const PURGE_CLAIM_STALE_MS = 30 * 60_000;
const claimLive = (now: Date) => ({ OR: [{ purgeStartedAt: null }, { purgeStartedAt: { lt: new Date(now.getTime() - PURGE_CLAIM_STALE_MS) } }] });

/**
 * Purges a user who is already suspended: deletes their MCP connectors
 * (revoked upstream first, Slack's auth.revoke included), their stored GitHub
 * and Fireworks credentials, and terminates their boxes. Refuses anyone who is
 * not suspended, and is repeatable.
 */
export async function purgeUser(userId: string, actor: Actor, fx: SuspensionEffects = defaultEffects): Promise<PurgeOutcome> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { refused: 'not-found' };
  if (!user.suspendedAt) return { refused: 'not-suspended' };

  // The claim is one conditional write: it holds only while the user is suspended and no other
  // purge has it, and while held a lift refuses, so no step below runs after a lift.
  const claimedAt = fx.now();
  const claim = await prisma.user.updateMany({
    where: { id: userId, suspendedAt: { not: null }, ...claimLive(claimedAt) },
    data: { purgeStartedAt: claimedAt },
  });
  if (claim.count === 0) {
    const now = await prisma.user.findUnique({ where: { id: userId }, select: { suspendedAt: true } });
    return { refused: now?.suspendedAt ? 'purge-in-progress' : 'not-suspended' };
  }
  // The claim's value is its holder's token: renewing moves it (so it never goes stale mid-purge)
  // and fails once a lift or another purge changed it, and release clears only the holder's own.
  let token = claimedAt;
  const keep = async () => {
    const at = fx.now();
    const r = await prisma.user.updateMany({ where: { id: userId, suspendedAt: { not: null }, purgeStartedAt: token }, data: { purgeStartedAt: at } });
    if (r.count === 0) throw new Error('the purge claim was lost: the user was lifted or another purge took over');
    token = at;
  };
  try {
    return await runPurge(user, actor, fx, keep);
  } finally {
    await prisma.user.updateMany({ where: { id: userId, purgeStartedAt: token }, data: { purgeStartedAt: null } }).catch(err => fx.log(`[PURGE] ${userId}: could not release the purge claim: ${errText(err)}`));
  }
}

/** `keep` renews the purge's claim before each step and item, and throws when the claim is no longer the purge's. */
async function runPurge(user: { id: string; googleEmail: string }, actor: Actor, fx: SuspensionEffects, keep: () => Promise<void>): Promise<PurgeResult> {
  const userId = user.id;
  const steps: SuspensionStep[] = [];

  await step(steps, 'connectors', async () => {
    await keep();
    const connectors = await fx.connectors(userId);
    const results: string[] = [];
    let failed = 0;
    for (const c of connectors) {
      try {
        await keep();
        // Revoke upstream (best effort), then delete the row and its secrets.
        if (c.authType === 'oauth' && getCredentialStoreConfig()) await fx.forgetConnector(c).catch(() => {});
        await fx.deleteConnector(userId, c.id);
        results.push(`${c.name}: deleted`);
      } catch (err) {
        failed++;
        results.push(`${c.name}: ${errText(err)}`);
      }
    }
    return { outcome: failed ? 'failed' : connectors.length ? 'done' : 'skipped', detail: results.join('; ') || 'no connectors' };
  });

  await step(steps, 'credentials', async () => {
    await keep();
    await fx.deleteCredentials(userId, ['github', FIREWORKS_PROVIDER]);
    return { detail: 'stored GitHub and Fireworks credentials deleted' };
  });

  await step(steps, 'boxes', async () => {
    await keep();
    const boxes = await fx.boxes(userId);
    const results: string[] = [];
    let failed = 0;
    for (const box of boxes) {
      try {
        await keep();
        const hint = await fx.terminateBox(user as unknown as PurgeUser, box.id);
        if (box.kind === 'external') results.push(`${box.name}: terminated; its chat sessions on the host are left running, stop them there`);
        else if (hint) { failed++; results.push(`${box.name}: terminated; its EC2 still needs a manual teardown: ${hint}`); }
        else results.push(`${box.name}: terminated`);
      } catch (err) {
        failed++;
        results.push(`${box.name}: ${errText(err)}`);
      }
    }
    // A terminated box whose EC2 is still there stays in every purge's result until it is removed.
    const pending = await fx.pendingTeardowns(userId);
    const handled = new Set(boxes.map(b => b.id));
    for (const box of pending.filter(b => !handled.has(b.id))) { failed++; results.push(`${box.name}: terminated; its EC2 still needs a manual teardown: ${box.hint}`); }
    return { outcome: failed ? 'failed' : boxes.length ? 'done' : 'skipped', detail: results.join('; ') || 'no boxes' };
  });

  fx.log(`[PURGE] ${user.googleEmail} (${userId}) by ${actor.googleEmail}; ${steps.map(s => `${s.step}=${s.outcome}`).join(' ')}`);
  return { userId, email: user.googleEmail, steps };
}
