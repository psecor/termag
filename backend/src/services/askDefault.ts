/**
 * termag's default for asks on Fireworks, kept soft (artifacts/fireworks-default/design.md §1.2, §2.4). A new thread
 * that `ask-default-model` started on a Fireworks model (askService.ts defaultAskModel) records it with
 * AgentMessage.modelDefaulted, and its chat keeps it as a default (Workflow.defaultBackend), never as an explicit
 * `fireworks` pick. So a start that can't run Fireworks any more (a queued start, a follow-up after a kill switch)
 * runs on the box's default Claude model, with a note, instead of failing with fireworks_unavailable. A Fireworks
 * model someone asked for (`--model fireworks:<id>`, a thread that keeps one) is still refused as before.
 *
 * Fireworks or Claude is decided by services/inferenceDefault.ts (surface `ask`), once per turn; a box that can
 * run the default gets the backend with `backendFallback`, so a box whose Fireworks isn't set up runs that turn on
 * Claude too (agent/ask-chat.js, ask-backend-fallback-v1) and its reply says so.
 */
import { prisma } from '../db';
import { launchChoice } from './agentRuntime';
import { ASK_CHAT_PROVIDER } from './askChat';
import { ASK_BACKEND_FALLBACK_CAPABILITY, FIREWORKS_PREFIX, isFireworksAskModel, type AskFireworksFacts } from './askModel';
import type { ChatLaunch } from './chatLaunch';
import { narrowToDefault, resolveDefaultInference, type DefaultFallback } from './inferenceDefault';

/** Why a defaulted turn runs on Claude: the resolver's reason, or the ask's own (a headless run, the model choice off, an older agent, or an --effort). */
export type AskDefaultFallback = DefaultFallback | 'headless' | 'model-choice-off' | 'agent-predates-model' | 'effort-not-offered';

const REASON_TEXT: Partial<Record<AskDefaultFallback, string>> = {
  'headless': 'the run is headless, outside the thread\'s chat',
  'model-choice-off': 'choosing the model is not on for you on this box (flag ask-model-choice-enabled)',
  'agent-predates-model': 'the box\'s agent predates --model',
  'effort-not-offered': 'this message asks for an --effort, which Fireworks models don\'t take',
  'no-box': 'there is no box',
  'no-owner': 'the project\'s owner is gone',
  'gateway-unconfigured': 'this orchestrator has no Fireworks gateway (FIREWORKS_GATEWAY_URL)',
  'claude-gateway-off': 'you turned termag\'s Claude gateway off, so you stay on your own Claude login',
  'sticky-claude': 'this thread already runs on Claude',
  'box-outdated': 'the box\'s agent can\'t fall back to Claude where Fireworks isn\'t ready (update the box)',
  'ask-flags-off': 'asks on Fireworks are not on for you on this box (flag ask-fireworks-enabled)',
  'no-models': 'fireworks-models lists no Fireworks models for you on this box',
  'own-key-invalid': 'your Fireworks key was rejected or has expired',
  'own-key-missing': 'Fireworks needs your own key, and none is stored',
  'own-key-unreadable': 'your Fireworks key could not be read just now',
};

/**
 * The line that says a defaulted turn ran on Claude, kept as the message's modelIgnored: the inbox and the 202 show
 * it, and the finish notice says the turn fell back. `model` is the default it would have run on, when known.
 */
export function askDefaultFallbackNote(model: string | null, reason: AskDefaultFallback, box: string): string {
  const what = model ? `termag's default for your asks (${model}, flag ask-default-model)` : "this thread's default, Fireworks,";
  return `${what} did not run on Fireworks on ${box}: ${REASON_TEXT[reason] ?? `Fireworks was not available (${reason})`}; this turn ran on ${box}'s default Claude model`;
}

/**
 * The line for a defaulted turn the box ran on Claude because Fireworks could not start there (ask-backend-fallback-v1:
 * Fireworks not delivered to the box, or its owner ran `termag-credentials skip fireworks`), kept as modelIgnored as
 * askDefaultFallbackNote's is. `why` is the box's reason, when it gave one.
 */
export function askDefaultBoxFallbackNote(model: string | null, why: string | null, box: string): string {
  const what = model ? `termag's default for your asks (${model}, flag ask-default-model)` : "this thread's default, Fireworks,";
  return `${what} could not start on ${box}${why ? ` (${why})` : ''}; this turn ran on ${box}'s default Claude model, and the thread stays on Claude`;
}

export interface AskDefaultInput {
  ownerId: string;
  instanceId: string;
  capabilities: readonly string[];
  askFacts: AskFireworksFacts;
  /** The default's Fireworks model (`fireworks:<id>` or `fireworks`), narrowed to when the owner's list has it; else the list's default. */
  model: string | null;
  /** What the thread's chat resolved to before (Workflow.defaultBackend), and whether this turn resumes it. */
  sticky: 'fireworks' | 'claude' | null;
  resume: boolean;
}

/**
 * A defaulted ask turn's launch: Fireworks with `backendFallback` (no model: the box's default Claude model), or
 * why it runs on Claude. Never a refusal; a failure is Claude.
 */
export async function askDefaultLaunch(i: AskDefaultInput): Promise<{ ok: true; tier: `fireworks:${string}`; launch: ChatLaunch } | { ok: false; reason: AskDefaultFallback }> {
  const d = await resolveDefaultInference({
    surface: 'ask', provider: ASK_CHAT_PROVIDER, ownerId: i.ownerId, instanceId: i.instanceId,
    capabilities: i.capabilities, sticky: i.sticky, resume: i.resume, askFacts: i.askFacts,
  });
  if (d.backend !== 'fireworks') return { ok: false, reason: d.reason };
  // The resolver requires ask-backend-fallback-v1 for an ask; checked again here, as the frame's fallback rides on it.
  if (!i.capabilities.includes(ASK_BACKEND_FALLBACK_CAPABILITY)) return { ok: false, reason: 'box-outdated' };
  const id = isFireworksAskModel(i.model) && i.model.startsWith(FIREWORKS_PREFIX) ? i.model.slice(FIREWORKS_PREFIX.length) || null : null;
  const fireworks = narrowToDefault(d.fireworks, { model: id, fast: null }, msg => console.log(`[ASK] ${msg}`));
  const l = launchChoice(ASK_CHAT_PROVIDER, 'fireworks', null, fireworks, d.toolSearch);
  if (!l.model) return { ok: false, reason: 'no-models' };
  return {
    ok: true,
    tier: `fireworks:${l.model}`,
    launch: {
      backend: 'fireworks', model: l.model, fastModel: l.fastModel, ...(l.context ? { context: l.context } : {}), ...(l.models ? { models: l.models } : {}),
      ...(l.modelTakesImages === false ? { modelTakesImages: false } : {}),
      ...(l.toolSearch ? { toolSearch: true } : {}),
      backendFallback: { model: null },
    },
  };
}

/**
 * Keep a defaulted turn's outcome on the thread's chat: no explicit backend or model, and what the default resolved
 * to, so its follow-ups keep it (sticky) and a kill switch moves them to Claude instead of refusing them. `onlyFrom`
 * writes only while the chat still follows that default. The write is the row as read, never one changed since, so a
 * model someone picked in the chat meanwhile (routes/chat.ts turnTarget) stays.
 */
export async function saveAskDefault(workstreamId: string, resolved: 'fireworks' | 'claude', onlyFrom?: 'fireworks'): Promise<void> {
  const wf = await prisma.workflow.findFirst({ where: { workstreamId, type: 'agent' }, select: { id: true, backend: true, model: true, defaultBackend: true } });
  if (!wf || (wf.backend === null && wf.model === null && wf.defaultBackend === resolved)) return;
  if (onlyFrom && (wf.backend !== null || wf.model !== null || wf.defaultBackend !== onlyFrom)) return;
  await prisma.workflow.updateMany({
    where: { id: wf.id, backend: wf.backend, model: wf.model, defaultBackend: wf.defaultBackend },
    data: { backend: null, model: null, defaultBackend: resolved },
  });
}

/** What a thread's chat resolved its default to (Workflow.defaultBackend), null when it never had one. */
export async function askChatDefaultBackend(workstreamId: string): Promise<'fireworks' | 'claude' | null> {
  const wf = await prisma.workflow.findFirst({ where: { workstreamId, type: 'agent' }, select: { backend: true, model: true, defaultBackend: true } });
  if (!wf || wf.backend !== null || wf.model !== null) return null;
  return wf.defaultBackend === 'fireworks' || wf.defaultBackend === 'claude' ? wf.defaultBackend : null;
}
