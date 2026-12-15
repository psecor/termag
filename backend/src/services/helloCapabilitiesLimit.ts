/**
 * The hello's capability bound, from the number flag
 * `agent-hello-max-capabilities`: the constant fell behind the agent's list
 * twice (32, then 128 in #688 and #2437), and both times the cutoff was
 * silent, so the bound can now be changed without a deploy.
 *
 * Held in memory, not read per hello: a hello is parsed synchronously,
 * because a frame that follows it on the same socket (an RPC reply, an
 * on-warm status) must already see its capabilities. So the flag is read for
 * the service context when the flag source is ready and on every change of the
 * flag (product-event-spans is held the same way). Until the first read — a
 * deployment without a flag source, or the seconds after a start before its
 * client is ready, which is when a deploy's reconnect burst arrives — the
 * bound is the code constant MAX_CAPABILITIES. A changed bound is reapplied
 * to the agents already connected (agentRegistry.ts reapplyCapabilityBound),
 * so a box that said hello in that window is not held to the old one until
 * it reconnects.
 *
 * The served value is clamped (warmPoolSize.ts's pattern): the floor is at
 * or above a fully set-up box's list (the canary in agentHello.test.ts), so
 * no served value can cut one, and the ceiling keeps the bound bounding.
 */
import { numberVariationForContext, onFlagUpdate, onFlagsReady } from './featureFlags';
import { serviceFlagContext } from './featureFlags';
import { deploymentEnvironment } from './otel';
import { MAX_CAPABILITIES, clampMaxCapabilities } from './agentHello';

export const MAX_CAPABILITIES_FLAG = 'agent-hello-max-capabilities';

let current = MAX_CAPABILITIES;

/** The bound a hello is parsed under now. */
export function maxCapabilitiesNow(): number {
  return current;
}

/** Reads the flag once, clamped, and holds it. Resolves to the bound now held. */
export async function refreshMaxCapabilities(): Promise<number> {
  current = await readMaxCapabilities();
  return current;
}

// The service context without a version: the bound is targeted by neither
// version nor person, and every replica must agree on it.
async function readMaxCapabilities(): Promise<number> {
  return clampMaxCapabilities(await numberVariationForContext(MAX_CAPABILITIES_FLAG, serviceFlagContext(null, deploymentEnvironment()), MAX_CAPABILITIES));
}

/**
 * Keeps the held bound current, on the flag source's ready event and every
 * change of the flag, and calls `onChange` when the bound moves. Register it
 * before initFeatureFlags makes the client, and run the refresh it returns
 * once initFeatureFlags settles: a client can be ready inside `init` itself
 * (the e2e stack's TestData source is), before any `ready` listener exists,
 * so the event alone can miss the first read.
 */
export function watchMaxCapabilities(onChange: (bound: number, before: number) => void): () => void {
  const refresh = () => {
    // The bound before is taken when the read lands, not when it starts, so two
    // overlapping refreshes (the ready event and index.ts's own, both at start
    // with a source that is ready at once) report one move, not two.
    readMaxCapabilities()
      .then(after => { const before = current; current = after; if (after !== before) onChange(after, before); })
      .catch(err => console.warn(`[AGENT] ${MAX_CAPABILITIES_FLAG} read failed, keeping ${current}:`, (err as Error).message));
  };
  onFlagsReady(refresh);
  onFlagUpdate([MAX_CAPABILITIES_FLAG], refresh);
  return refresh;
}

/** Tests only: back to the code constant. */
export function resetMaxCapabilitiesForTest(): void {
  current = MAX_CAPABILITIES;
}
