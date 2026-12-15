/**
 * The `cli-go` credential step: the per-box opt-in to the prebuilt Go termag
 * behind a box's launcher (the Go CLI switch-over spec,
 * artifacts/cli-go-switch-over/spec.md in the termag space; the box side is
 * deploy/termag-credentials' cli-go provider and deploy/termag-cli-go-install).
 * Nothing is a credential: the payload is only a `seq`, and the box fetches
 * the binary itself, with its gh login through the GitHub broker.
 *
 *   apply   credentials-apply  {provider: "cli-go", payload: {seq, fallback?: true}}
 *           fallback: only to an agent that announced cli-go-fallback-v1; its box then installs
 *           main's newest build when CI has none for its checkout's key, on main's history
 *   remove  credentials-remove {provider: "cli-go", reason, seq}
 *
 * Sent at every connect, after the rest of the delivery (so the box's gh is
 * signed in to the broker before the install it starts fetches), and again on
 * its own when box-cli-go-enabled changes or the flag source becomes ready. One
 * delivery per box at a time; a `seq` that only rises lets the box refuse a
 * step that lands after a newer one.
 */
import { prisma } from '../db';
import { boolVariationOrUnknown, flagsInitialized, onFlagUpdate, onFlagsReady } from './featureFlags';
import { connectedOwnedBoxes, instanceAgentTransport, sendToInstanceAgent } from './agentRegistry';
import { isManagedBox } from './instanceLifecycle';
import { isSetupOff } from './boxSetup';
import { QUARANTINED } from './boxQuarantinePolicy';
import { CLI_GO_CAPABILITY, CLI_GO_FALLBACK_CAPABILITY, CLI_GO_FLAG } from './cliGo';

export { CLI_GO_CAPABILITY, CLI_GO_FALLBACK_CAPABILITY, CLI_GO_FLAG };
export const CLI_GO_OFF_REASON = 'the Go CLI is not enabled for this box (flag box-cli-go-enabled), so termag here runs the Node CLI';

/** The step before its `seq`; null means send nothing, and the box keeps what it has. */
export type CliGoStep =
  | { type: 'credentials-apply'; provider: 'cli-go' }
  | { type: 'credentials-remove'; provider: 'cli-go'; reason: string };

type Box = { user: Parameters<typeof boolVariationOrUnknown>[1]; instance: { id: string; name: string; kind: string }; capabilities?: readonly string[] };

/**
 * box-cli-go-enabled for the owner and the box. the flag source not initialized
 * yet, or the evaluation failed: no step, so an outage or a restart never
 * flips a box (the fallback, off, would opt every box out).
 */
export async function cliGoStepFor(box: Box): Promise<CliGoStep | null> {
  if (!flagsInitialized()) return null;
  const enabled = await boolVariationOrUnknown(CLI_GO_FLAG, box.user, false, box.instance);
  if (enabled === null) {
    console.warn(`[CLI-GO] ${CLI_GO_FLAG} could not be evaluated for instance ${box.instance.id}; sending no step`);
    return null;
  }
  return enabled
    ? { type: 'credentials-apply', provider: 'cli-go' }
    : { type: 'credentials-remove', provider: 'cli-go', reason: CLI_GO_OFF_REASON };
}

let lastSeq = 0;
/** Above every seq this process has sent, and above the clock's milliseconds (as bazel-cache's). */
export function nextCliGoSeq(now: number = Date.now()): number {
  lastSeq = Math.max(now, lastSeq + 1);
  return lastSeq;
}

// The delivery running for each box: the next waits for it, and evaluates the flag when its turn
// comes, so the box ends on the latest evaluation.
const chains = new Map<string, Promise<void>>();

/** For tests. */
export function resetCliGoDelivery(): void {
  chains.clear();
  for (const t of scheduled.values()) clearTimeout(t);
  scheduled.clear();
  lastSeq = 0;
}

/**
 * The box as its agent is connected now, if it may take the step: an agent that announced
 * cli-go-v1, on a managed owned box with termag setup on, not quarantined or terminated (read
 * now, as bazel-cache's liveBox does). A box refused delivery gets its remove from the delivery's
 * refusal steps instead.
 */
async function liveBox(instanceId: string): Promise<Box | null> {
  const agent = instanceAgentTransport(instanceId);
  if (!agent || !agent.capabilities.includes(CLI_GO_CAPABILITY)) return null;
  const conn = agent.conn;
  if (conn.kind !== 'owned-box' || !isManagedBox(conn.instance) || isSetupOff(conn.instance)) return null;
  const row = await prisma.instance.findUnique({ where: { id: instanceId }, select: { status: true } });
  if (!row || row.status === QUARANTINED || row.status === 'terminated') return null;
  return { user: conn.user, instance: conn.instance, capabilities: agent.capabilities };
}

/** Evaluates and sends this box's `cli-go` step after any still running for it. Rejects with the send's error. */
export function deliverCliGo(instanceId: string): Promise<void> {
  const prev = chains.get(instanceId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    const box = await liveBox(instanceId);
    const step = box && await cliGoStepFor(box);
    if (!step) return;
    const seq = nextCliGoSeq();
    if (step.type === 'credentials-apply') {
      const fallback = box.capabilities?.includes(CLI_GO_FALLBACK_CAPABILITY) ?? false;
      await sendToInstanceAgent(instanceId, step.type, { provider: step.provider, payload: fallback ? { seq, fallback: true } : { seq } }, 30_000);
      console.log(`[CRED] applied cli-go on instance ${instanceId} (seq ${seq})`);
    } else {
      await sendToInstanceAgent(instanceId, step.type, { provider: step.provider, reason: step.reason, seq }, 30_000);
      console.log(`[CRED] removed cli-go on instance ${instanceId} (seq ${seq})`);
    }
  });
  chains.set(instanceId, run);
  run.finally(() => { if (chains.get(instanceId) === run) chains.delete(instanceId); }).catch(() => undefined);
  return run;
}

const scheduled = new Map<string, NodeJS.Timeout>();
export const CLI_GO_REDELIVERY_SPREAD_MS = 60_000;

/**
 * Sends the step again to every connected box that can take it, each at a random moment within a
 * minute, so a fleet-wide change doesn't burst (and the boxes' installs don't all fetch at once).
 * A box already waiting isn't scheduled twice. Returns how many were scheduled.
 */
export function redeliverCliGo(why: string, random: () => number = Math.random): number {
  let n = 0;
  for (const b of connectedOwnedBoxes()) {
    const id = b.instance.id;
    if (!b.capabilities.includes(CLI_GO_CAPABILITY) || !isManagedBox(b.instance) || scheduled.has(id)) continue;
    const timer = setTimeout(() => {
      scheduled.delete(id);
      deliverCliGo(id).catch(err => console.error(`[CLI-GO] redelivery to instance ${id} failed:`, (err as Error).message));
    }, Math.floor(random() * CLI_GO_REDELIVERY_SPREAD_MS));
    timer.unref?.();
    scheduled.set(id, timer);
    n++;
  }
  if (n) console.log(`[CLI-GO] ${why}: redelivering to ${n} box(es) over the next minute`);
  return n;
}

/** At startup: redeliver when box-cli-go-enabled changes and when the flag source becomes ready. */
export function startCliGoDelivery(): void {
  onFlagUpdate([CLI_GO_FLAG], () => { redeliverCliGo(`${CLI_GO_FLAG} changed`); });
  onFlagsReady(() => { redeliverCliGo('the flag source is ready'); });
}
