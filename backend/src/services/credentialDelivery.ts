/**
 * Getting a user's credentials onto their boxes.
 *
 * Copied credentials (the GitHub fallback), the Claude gateway settings and
 * the agents' telemetry settings are pushed with credentials-apply / credentials-remove on every connect and on
 * every change, so rotation and deletion reach boxes the same way a first
 * delivery does; the box script content-compares, so a repeat is a no-op.
 * Neither holds a credential: the gateway and the GitHub broker both take the
 * box's own agent token and check it with the orchestrator on each request.
 *
 * Delivery needs a managed (EC2, owned) box whose agent advertised
 * credentials-v1, however it connected: nothing delivered is a secret.
 * External boxes and older agents keep today's flow.
 */

import { prisma } from '../db';
import { otlpDestinationFromEnv, type OtlpDestination } from '../config/env';
import { connectedOwnedBoxIds, instanceAgentTransport, sendToInstanceAgent } from './agentRegistry';
import { isManagedBox, type AgentConnection } from './instanceLifecycle';
import { isSetupOff } from './boxSetup';
import { autoCompactWindow, CLAUDE_CONTEXT_TOKENS_FLAG, CLAUDE_PROMPT_CACHE_TTL_FLAG, CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_FLAG, codexAutoCompactTokens, CODEX_CONTEXT_TOKENS_FLAG, DEFAULT_CLAUDE_CONTEXT_TOKENS, getClaudeGatewayConfig, gatewaySettings, PromptCacheTtl, promptCacheTtl } from './claudeGateway';
import { numberVariation, stringVariation, type FlagUser } from './featureFlags';
import { FIREWORKS_CAPABILITY, fireworksDelivery, getFireworksGatewayConfig } from './fireworksGateway';
import { getCredentialStoreConfig, githubStoreDeps } from './credentialStore';
import { getGithubBrokerUrl } from './githubBroker';
import { AGENT_TELEMETRY_CAPABILITY } from './launchCommand';
import { isApiConnector } from './apiBroker';
import { listConnectors } from './mcpConnectorStore';
import { getMcpBrokerUrl } from './mcpConnectors';
import { QUARANTINED } from './boxQuarantinePolicy';
import { BAZEL_CACHE_CAPABILITY } from './bazelCache';
import { deliverBazelCache } from './bazelCacheDelivery';
import { CLI_GO_CAPABILITY } from './cliGo';
import { deliverCliGo } from './cliGoDelivery';
import { mcpAgentTargets } from '../providers/registry';

export const CREDENTIALS_CAPABILITY = 'credentials-v1';
// The box routes git and gh through the orchestrator's GitHub broker. An agent
// with only credentials-v1 would install a token and key, so it gets remove.
export const GITHUB_BROKER_CAPABILITY = 'github-broker-v1';
// The box merges Claude Code's OpenTelemetry settings into the owner's
// settings.json. An agent without it gets no telemetry step: its
// termag-credentials would refuse the provider.
export const TELEMETRY_CAPABILITY = 'telemetry-v1';
// AGENT_TELEMETRY_CAPABILITY: the box records the destination for Codex,
// Cursor, Devin and pi, installs Cursor's hook, and has termag-agent-otel for
// the launches. An agent without it gets no
// agent-telemetry step.
export { AGENT_TELEMETRY_CAPABILITY };
// The box writes one Claude Code mcpServers entry per connector, pointed at
// the MCP broker with termag-mcp-headers. An agent
// without it gets no mcp step.
export const MCP_BROKER_CAPABILITY = 'mcp-broker-v1';
// The box's mcp provider also takes `agents`: the other agent CLIs to register
// each connector with, as a stdio entry that runs termag-mcp-bridge (the
// registry's mcpConfig). The agent
// advertises it only when its termag-credentials can, so a v2 box always gets
// the key and a v1 box never does: its script refuses any key it does not
// know.
export const MCP_AGENTS_CAPABILITY = 'mcp-broker-v2';
// The box writes pi's Fireworks provider and the Claude Code settings
// `termag-credentials launch-settings` prints. An agent without
// it gets no fireworks step.
export { FIREWORKS_CAPABILITY };
// The box writes the shared Bazel cache's block into /etc/bazel.bazelrc from
// the values it's sent, refuses a lower seq, and flushes on a higher
// flushGeneration, a remove's included.
// The step is sent by services/bazelCacheDelivery.ts, through its own queue
// per box; an agent without it gets none. (-v1 was option A's, never shipped.)
export { BAZEL_CACHE_CAPABILITY };
// The box opts in to the prebuilt Go CLI behind its launcher (cli-go-v1), sent by
// services/cliGoDelivery.ts after the rest, since the install it starts fetches through the
// GitHub broker; an agent without it gets none.
export { CLI_GO_CAPABILITY };
export const PROVIDERS = ['claude-gateway', 'github', 'telemetry', 'agent-telemetry', 'mcp', 'fireworks', 'bazel-cache', 'cli-go'] as const;
export type Provider = typeof PROVIDERS[number];

const GATED: Partial<Record<Provider, string>> = {
  telemetry: TELEMETRY_CAPABILITY,
  'agent-telemetry': AGENT_TELEMETRY_CAPABILITY,
  mcp: MCP_BROKER_CAPABILITY,
  fireworks: FIREWORKS_CAPABILITY,
  'bazel-cache': BAZEL_CACHE_CAPABILITY,
  'cli-go': CLI_GO_CAPABILITY,
};

/** The providers an agent with these capabilities can be sent steps for. */
export function providersFor(capabilities: string[]): Provider[] {
  return PROVIDERS.filter(p => {
    const gate = GATED[p];
    return !gate || capabilities.includes(gate);
  });
}

// User and box ids go into OTEL_RESOURCE_ATTRIBUTES unescaped, so ids only.
const CONTEXT_KEY = /^[A-Za-z0-9_-]+$/;
// The owner's unix username, also unescaped, so a query can group by a person
// rather than a cuid: a unix name's characters only (services/hostUnixUsername.ts),
// all of which the box's resource check allows (deploy/termag-credentials AGENT_RESOURCE).
const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

/** The resource keys of a box's owner: the user and box ids, and the owner's unix username. */
export interface ResourceKeys { user: string; box: string; name?: string | null }

// Settings env overrides only the variables it names, so whatever exporter
// setup the owner's shell exports would ride on our endpoint: a collector
// credential (headers, client key and certificate, generic or per signal) or
// a per-signal endpoint or protocol. Each is named here, empty, which Claude
// Code's exporter reads as unset (deploy/termag-credentials allows these keys
// only empty). The runner unsets the same variables instead.
const SIGNALS = ['METRICS', 'LOGS', 'TRACES'];
const CREDENTIAL_VARS = ['HEADERS', 'CLIENT_KEY', 'CLIENT_CERTIFICATE'];
const BLANKED = Object.fromEntries([
  ...CREDENTIAL_VARS.map(v => `OTEL_EXPORTER_OTLP_${v}`),
  ...SIGNALS.flatMap(s => [...CREDENTIAL_VARS, 'ENDPOINT', 'PROTOCOL'].map(v => `OTEL_EXPORTER_OTLP_${s}_${v}`)),
].map(k => [k, '']));

/**
 * Claude Code's OpenTelemetry for the interactive sessions on a box, as the
 * settings.json `env` keys termag-credentials merges in: the same export a
 * cloud runner session gets (deploy/termag-claude-runner), metrics, events and
 * traces to the configured project over OTLP/HTTP, with the owner's and the
 * box's ids. Metadata only: no OTEL_LOG_* gate is set, so spans and
 * events carry no prompt, response or tool content, and no exporter setup from
 * the owner's shell is left to ride on it (BLANKED). The box adds termag.box,
 * and the launch adds termag.project and termag.workstream
 * (termag-credentials telemetry-launch, services/launchCommand.ts).
 *
 * Every agent's resource carries the same four: termag.agent (claude here;
 * the other agents' pieces add theirs), termag.session.kind, termag.project
 * and termag.workstream, so one query shape covers them all.
 */
export function sessionTelemetrySettings(dest: OtlpDestination, keys: ResourceKeys): { env: Record<string, string> } {
  const attributes = interactiveResource(dest, keys, 'service.name=termag-claude-session,termag.agent=claude,');
  return {
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_ENDPOINT: dest.endpoint,
      OTEL_METRICS_INCLUDE_SESSION_ID: 'true',
      OTEL_RESOURCE_ATTRIBUTES: attributes,
      ...BLANKED,
    },
  };
}

// The interactive resource every agent on a box shares; the service name is
// each agent's own. termag.user.name is the owner's unix username beside the
// user's cuid, so a dashboard can group agent spans, metrics and cost by
// person; never the email or display name.
function interactiveResource(dest: OtlpDestination, keys: ResourceKeys, service = ''): string {
  let attributes = `telemetry.project_id=${dest.project},${service}termag.session.kind=interactive`;
  if (CONTEXT_KEY.test(keys.user) && CONTEXT_KEY.test(keys.box)) {
    attributes += `,termag.user.id=${keys.user},termag.box.id=${keys.box}`;
    if (keys.name && USER_NAME.test(keys.name)) attributes += `,termag.user.name=${keys.name}`;
  }
  return attributes;
}

/**
 * The same destination and resource for the box's other agents (Codex,
 * Cursor, Devin, pi), which share no settings file with Claude Code: the box
 * records it and each agent's piece adds its own service.name and termag.agent.
 * Only an origin and attributes, so there is no
 * header or content switch to deliver.
 */
export function agentTelemetrySettings(dest: OtlpDestination, keys: ResourceKeys): { endpoint: string; resourceAttributes: string } {
  return { endpoint: dest.endpoint, resourceAttributes: interactiveResource(dest, keys) };
}

export type DeliveryStep =
  | { type: 'credentials-apply'; provider: Provider; payload: Record<string, unknown> }
  // The reason is shown on the box (termag-credentials status), so a box without a credential says why instead of failing quietly.
  | { type: 'credentials-remove'; provider: Provider; reason: string };

export interface DeliveryInput {
  // The Claude gateway settings when the gateway is configured and the user hasn't
  // skipped it; null otherwise.
  claudeSettings: Record<string, unknown> | null;
  claudeOffReason: string;
  // Set when the owner has a GitHub credential and the broker has a URL.
  // updatedAt is the credential row's, as ISO 8601: the box's agent keys its
  // one-rerun-per-connection dotfiles retry on it (agent/on-claim.js), so a
  // token the owner replaces on the Credentials page is a new connection and
  // a reconnect's redelivery is not.
  githubBroker: { url: string; login: string; updatedAt: string } | null;
  githubOffReason: string;
  // The stored GitHub row could not be read (KMS, a bad ciphertext). The box
  // gets no GitHub step, so a transient failure neither strips a working
  // broker nor holds up the other providers.
  githubUnknown?: boolean;
  // sessionTelemetrySettings when the orchestrator ships telemetry (otlpDestinationFromEnv).
  telemetry?: { env: Record<string, string> } | null;
  // agentTelemetrySettings, under the same condition.
  agentTelemetry?: { endpoint: string; resourceAttributes: string } | null;
  // The broker and the owner's connectors (ids and names only) when the broker
  // is configured, with the agent CLIs to register them with (mcpAgentTargets).
  mcp?: { broker: string; connectors: { id: string; name: string }[]; agents?: string[] } | null;
  mcpOffReason?: string;
  // The connectors could not be read: no mcp step, as for githubUnknown.
  mcpUnknown?: boolean;
  // fireworksDelivery when the orchestrator has a Fireworks config.
  fireworks?: Record<string, unknown> | null;
  fireworksOffReason?: string;
}

export const REASONS = {
  notManaged: 'this is not a termag-managed box, so termag delivers no credentials to it',
  setupOff: 'termag setup is off on this box: termag delivers no credentials to it; sign in to Claude and GitHub on the box yourself',
  oldAgent: "this box's termag agent predates the GitHub broker; update it (termag-reconcile) to get GitHub through termag",
  noGateway: 'the orchestrator has no Claude gateway configured; log in to Claude on this box',
  gatewayOff: 'Claude through the termag gateway is turned off on the Credentials page',
  noStore: 'the orchestrator has no credential store configured',
  noBroker: "the orchestrator has no GitHub broker URL (GITHUB_BROKER_URL, the gateway's GitHub host)",
  notConnected: 'GitHub is not connected: paste `gh auth token` on the termag Credentials page',
  noTelemetry: 'the orchestrator ships no telemetry (OBSERVABILITY_OTLP_ENDPOINT and OBSERVABILITY_PROJECT), so Claude Code here exports none',
  noAgentTelemetry: 'the orchestrator ships no telemetry (OBSERVABILITY_OTLP_ENDPOINT and OBSERVABILITY_PROJECT), so Codex, Cursor, Devin and pi here export none',
  noMcpBroker: 'the orchestrator has no MCP broker (MCP_BROKER_URL), so termag adds no MCP servers here',
  noFireworks: 'the orchestrator has no Fireworks gateway (FIREWORKS_GATEWAY_URL), so the Fireworks agents have no models here',
};

/**
 * Every provider the agent supports (providersFor) gets exactly one step,
 * so a box converges on the stored state whatever it held before: what isn't
 * stored is removed. All but `bazel-cache` and `cli-go`, which
 * deliverToInstanceNow sends through bazelCacheDelivery.ts and cliGoDelivery.ts
 * (they need a seq, and are redelivered on their own).
 */
export function planDelivery(input: DeliveryInput, capabilities: string[]): DeliveryStep[] {
  const steps: DeliveryStep[] = [];
  steps.push(input.claudeSettings
    ? { type: 'credentials-apply', provider: 'claude-gateway', payload: input.claudeSettings }
    : { type: 'credentials-remove', provider: 'claude-gateway', reason: input.claudeOffReason });
  if (input.githubUnknown) {
    // Left as it was.
  } else if (!input.githubBroker) {
    steps.push({ type: 'credentials-remove', provider: 'github', reason: input.githubOffReason });
  } else if (!capabilities.includes(GITHUB_BROKER_CAPABILITY)) {
    steps.push({ type: 'credentials-remove', provider: 'github', reason: REASONS.oldAgent });
  } else {
    steps.push({
      type: 'credentials-apply',
      provider: 'github',
      payload: { broker: input.githubBroker.url, login: input.githubBroker.login, updatedAt: input.githubBroker.updatedAt },
    });
  }
  if (capabilities.includes(TELEMETRY_CAPABILITY)) {
    steps.push(input.telemetry
      ? { type: 'credentials-apply', provider: 'telemetry', payload: input.telemetry }
      : { type: 'credentials-remove', provider: 'telemetry', reason: REASONS.noTelemetry });
  }
  if (capabilities.includes(AGENT_TELEMETRY_CAPABILITY)) {
    steps.push(input.agentTelemetry
      ? { type: 'credentials-apply', provider: 'agent-telemetry', payload: input.agentTelemetry }
      : { type: 'credentials-remove', provider: 'agent-telemetry', reason: REASONS.noAgentTelemetry });
  }
  if (capabilities.includes(MCP_BROKER_CAPABILITY) && !input.mcpUnknown) {
    const payload: Record<string, unknown> | null = input.mcp ? { broker: input.mcp.broker, connectors: input.mcp.connectors } : null;
    if (input.mcp && payload && capabilities.includes(MCP_AGENTS_CAPABILITY)) payload.agents = input.mcp.agents ?? [];
    steps.push(payload
      ? { type: 'credentials-apply', provider: 'mcp', payload }
      : { type: 'credentials-remove', provider: 'mcp', reason: input.mcpOffReason ?? REASONS.noMcpBroker });
  }
  if (capabilities.includes(FIREWORKS_CAPABILITY)) {
    steps.push(input.fireworks
      ? { type: 'credentials-apply', provider: 'fireworks', payload: input.fireworks }
      : { type: 'credentials-remove', provider: 'fireworks', reason: input.fireworksOffReason ?? REASONS.noFireworks });
  }
  return steps;
}

export interface RequestingAgent {
  conn: AgentConnection;
  capabilities: string[];
}

function isManagedBoxConnection(conn: AgentConnection): boolean {
  return conn.kind === 'owned-box' && isManagedBox(conn.instance);
}

/** Why an agent that speaks credentials-v1 gets none, or null if it gets them. */
export function refusalFor(agent: RequestingAgent): string | null {
  if (!isManagedBoxConnection(agent.conn)) return REASONS.notManaged;
  return agent.conn.kind === 'owned-box' && isSetupOff(agent.conn.instance) ? REASONS.setupOff : null;
}

async function deliveryInputFor(userId: string, instanceId: string): Promise<{ input: DeliveryInput; githubError: Error | null }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true, claudeGatewayEnabled: true },
  });
  const gateway = getClaudeGatewayConfig();
  const claudeSettings = gateway && user?.claudeGatewayEnabled
    ? gatewaySettings(gateway, await gatewayTuningFor(user, instanceId))
    : null;
  const store = getCredentialStoreConfig();
  const brokerUrl = getGithubBrokerUrl();
  let githubBroker: DeliveryInput['githubBroker'] = null;
  let githubOffReason = !store ? REASONS.noStore : !brokerUrl ? REASONS.noBroker : REASONS.notConnected;
  let githubError: Error | null = null;
  if (store) {
    try {
      const github = await githubStoreDeps(store, userId).readSnapshot();
      if (github && brokerUrl) githubBroker = { url: brokerUrl, login: github.secret.login, updatedAt: github.updatedAt.toISOString() };
      else if (!github) githubOffReason = REASONS.notConnected;
    } catch (err) {
      githubError = err as Error;
    }
  }
  const telemetry = otlpDestinationFromEnv(process.env);
  const mcp = await mcpInputFor(userId, instanceId);
  const fireworks = fireworksInputFor();
  return {
    input: {
      claudeSettings,
      claudeOffReason: !gateway ? REASONS.noGateway : REASONS.gatewayOff,
      githubBroker,
      githubOffReason,
      githubUnknown: githubError !== null,
      telemetry: telemetry && sessionTelemetrySettings(telemetry, { user: userId, box: instanceId, name: user?.unixUsername }),
      agentTelemetry: telemetry && agentTelemetrySettings(telemetry, { user: userId, box: instanceId, name: user?.unixUsername }),
      ...mcp,
      ...fireworks,
    },
    githubError,
  };
}

/**
 * The flag-driven parts of the gateway settings, each read for the box's owner
 * and the box: claude-context-tokens as the auto-compact window
 * (claudeGateway.ts autoCompactWindow; null is the model's full window) and
 * claude-prompt-cache-ttl as the prompt cache TTL (promptCacheTtl; null leaves
 * the variable out), claude-subagent-prompt-cache-ttl as the subagents'
 * (the same values), and codex-context-tokens as where Codex chat turns
 * compact (codexAutoCompactTokens; null is Codex's own).
 */
async function gatewayTuningFor(user: FlagUser, instanceId: string): Promise<{ compactWindow: number | null; cacheTtl: PromptCacheTtl | null; subagentCacheTtl: PromptCacheTtl | null; codexCompact: number | null }> {
  const box = await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } });
  const ctx = box && { id: box.id, name: box.name, kind: box.kind };
  return {
    compactWindow: autoCompactWindow(await numberVariation(CLAUDE_CONTEXT_TOKENS_FLAG, user, DEFAULT_CLAUDE_CONTEXT_TOKENS, ctx)),
    cacheTtl: promptCacheTtl(await stringVariation(CLAUDE_PROMPT_CACHE_TTL_FLAG, user, '', ctx)),
    subagentCacheTtl: promptCacheTtl(await stringVariation(CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_FLAG, user, '', ctx)),
    codexCompact: codexAutoCompactTokens(await numberVariation(CODEX_CONTEXT_TOKENS_FLAG, user, 0, ctx)),
  };
}

async function mcpInputFor(userId: string, instanceId: string): Promise<Pick<DeliveryInput, 'mcp' | 'mcpOffReason' | 'mcpUnknown'>> {
  const broker = getMcpBrokerUrl();
  if (!broker) return { mcp: null, mcpOffReason: REASONS.noMcpBroker };
  try {
    // A connector of kind "api" is for the API broker, not an MCP server.
    const connectors = (await listConnectors(userId)).filter(c => !isApiConnector(c)).map(c => ({ id: c.id, name: c.name }));
    return { mcp: { broker, connectors, agents: mcpAgentTargets() } };
  } catch (err) {
    console.error(`[CRED] could not read MCP connectors for instance ${instanceId}:`, (err as Error).message);
    return { mcpUnknown: true };
  }
}

function fireworksInputFor(): Pick<DeliveryInput, 'fireworks' | 'fireworksOffReason'> {
  const cfg = getFireworksGatewayConfig();
  return cfg ? { fireworks: fireworksDelivery(cfg) } : { fireworks: null, fireworksOffReason: REASONS.noFireworks };
}

/**
 * Whether this orchestrator ever delivers GitHub to a box: only through the
 * broker, so it needs the credential store and a broker URL (deliveryInputFor).
 * Without them a box's `githubDeliveredAt` is never stamped.
 */
export function deliversGithub(env: NodeJS.ProcessEnv = process.env): boolean {
  return getCredentialStoreConfig(env) !== null && getGithubBrokerUrl(env) !== null;
}

// Deliveries still running, by box. A warm claim starts one without waiting
// (warmPoolClaim.ts, welcomeOwner); a caller about to use the box, such as
// the spawn route placing a runner on a box it just claimed , can
// wait for it here instead of racing the box's settings writes.
const inFlight = new Map<string, Set<Promise<void>>>();

/**
 * A promise for every delivery to this box still running (a claim's and, say,
 * the owner's credential change, which can overlap), or null when none is.
 * Settles once all of them have, however they ended; their errors are their
 * starters' to log.
 */
export function deliveryInFlight(instanceId: string): Promise<void> | null {
  const running = inFlight.get(instanceId);
  if (!running || running.size === 0) return null;
  return Promise.all([...running].map(p => p.then(() => undefined, () => undefined))).then(() => undefined);
}

export function deliverToInstance(instanceId: string, userId: string): Promise<void> {
  const run = deliverToInstanceNow(instanceId, userId);
  const running = inFlight.get(instanceId) ?? new Set<Promise<void>>();
  running.add(run);
  inFlight.set(instanceId, running);
  run.finally(() => {
    running.delete(run);
    if (running.size === 0 && inFlight.get(instanceId) === running) inFlight.delete(instanceId);
  }).catch(() => undefined);
  return run;
}

async function deliverToInstanceNow(instanceId: string, userId: string): Promise<void> {
  const agent = instanceAgentTransport(instanceId);
  if (!agent || !agent.capabilities.includes(CREDENTIALS_CAPABILITY)) return;
  // Read now, not from the row the socket authenticated with: a box
  // quarantined after its agent's token was checked must get nothing.
  const box = await prisma.instance.findUnique({ where: { id: instanceId }, select: { status: true } });
  if (!box || box.status === QUARANTINED || box.status === 'terminated') {
    console.warn(`[CRED] instance ${instanceId} is ${box?.status ?? 'gone'}; delivering nothing`);
    return;
  }
  // A box that gets nothing is still told why.
  const refusal = refusalFor(agent);
  let firstError: Error | null = null;
  let steps: DeliveryStep[];
  if (refusal) {
    steps = providersFor(agent.capabilities).map(provider => ({ type: 'credentials-remove', provider, reason: refusal }));
  } else {
    const { input, githubError } = await deliveryInputFor(userId, instanceId);
    firstError = githubError;
    steps = planDelivery(input, agent.capabilities);
  }
  // A refused box's bazel-cache remove is among the steps above; a managed
  // box's step goes through its queue, at every connect even if unchanged.
  const bazelCache = !refusal && agent.capabilities.includes(BAZEL_CACHE_CAPABILITY)
    ? deliverBazelCache(instanceId, { force: true }).catch((err: Error) => { firstError ??= err; })
    : null;
  for (const step of steps) {
    const { type, provider } = step;
    const payload = step.type === 'credentials-apply' ? { payload: step.payload } : { reason: step.reason };
    // The payload is never logged; sendOnAgent logs nothing, and errors carry
    // only the box script's own message.
    try {
      await sendToInstanceAgent(instanceId, type, { provider, ...payload }, 30_000);
      console.log(`[CRED] ${type === 'credentials-apply' ? 'applied' : 'removed'} ${provider} on instance ${instanceId}`);
      if (provider === 'github') {
        await prisma.instance.update({
          where: { id: instanceId },
          data: { githubDeliveredAt: type === 'credentials-apply' ? new Date() : null },
        });
      }
    } catch (err) {
      firstError ??= err as Error;
    }
  }
  // After the loop: the github step above has signed the box's gh in to the broker, which the
  // install the cli-go apply starts fetches through. A refused box's remove is among the steps.
  if (!refusal && agent.capabilities.includes(CLI_GO_CAPABILITY)) {
    await deliverCliGo(instanceId).catch((err: Error) => { firstError ??= err; });
  }
  await bazelCache;
  if (firstError) throw firstError;
}

export async function deliverToUserBoxes(userId: string): Promise<void> {
  await Promise.all(connectedOwnedBoxIds(userId).map(id =>
    deliverToInstance(id, userId).catch(err => {
      console.error(`[CRED] delivery to instance ${id} failed:`, err.message);
    })));
}
