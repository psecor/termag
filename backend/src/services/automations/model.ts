/**
 * What an automation's runs start on: the
 * backend and model on its main workstream's agent row, which every run's
 * workstream copies when it is made (routes/workstreams.ts createWorkstreamFor)
 * and the run's launch reads (runner.ts). Create puts the first choice there
 * (createProjectFor's initialAgent); a PATCH carrying `backend` or `model`
 * rewrites it, so the next run starts on it and a run already made keeps its
 * own row. Codex stores its choice on the codex-chat provider's default backend.
 */
import { prisma } from '../../db';
import { CHAT_CODEX_FLAG, CODEX_CHAT_PROVIDER_ID, CODEX_ERGO_ID } from '../codexChatModel';
import { offeredCodexBedrockFor } from '../codexModelFlag';
import { boolVariation } from '../featureFlags';
import type { FlagUser } from '../featureFlags';
import { isBackendFor } from '../../providers/registry';
import { storedChatChoice, type ChatChoice } from '../claudeChatModel';
import type { FireworksModels } from '../fireworksGateway';
import { isModelFor, normalizeModelChoice } from '../modelChoices';
import { storedEffortFor } from '../effortChoice';
import { vercelAutomationSelectionFor } from '../vercelGateway';
import { VERCEL_CAPABILITY, vercelModel } from '../vercelModels';
import { CHAT_BACKEND_CAPABILITY } from '../chatRunner';

/** Validate the same choice at save and dispatch. A parked box gets its capability check when it wakes. */
export async function codexAutomationLaunch(owner: FlagUser, model: unknown, full: boolean, caps: readonly string[] | null) {
  if (!full) return { ok: false as const, status: 400, body: { error: 'Codex requires a Full chat automation with automatic tool review', code: 'codex-tier' } };
  if (!await boolVariation(CHAT_CODEX_FLAG, owner, false)) return { ok: false as const, status: 403, body: { error: 'Codex is disabled for the owner', code: 'codex-off' } };
  if (caps && !caps.includes('chat-codex-auto-v1')) return { ok: false as const, status: 409, body: { error: 'Update the box agent to run Codex automations', code: 'runner-outdated' } };
  const config = await offeredCodexBedrockFor(owner);
  // Automatic review requires an entry in the installed Codex bundled catalog.
  const selected = config?.models.find(m => m.id === model && m.id !== CODEX_ERGO_ID);
  if (!config || !selected) return { ok: false as const, status: 400, body: { error: 'The selected Codex model is unavailable', code: 'codex-model' } };
  return {
    ok: true as const,
    choice: { backend: null, model: selected.id },
    launch: { engine: 'codex', model: selected.profile, codexGateway: config.gatewayUrl },
  };
}

/** Save an exact Vercel model. A parked box gets its capability check at dispatch. */
export async function vercelAutomationChoice(ownerId: string, instanceId: string | null, model: unknown, chat: boolean, caps: readonly string[] | null) {
  if (!chat) return { ok: false as const, status: 400, body: { error: 'Vercel AI Gateway requires a chat automation.' } };
  const id = model == null || model === '' ? null : vercelModel(model);
  if (model != null && model !== '' && !id) {
    return { ok: false as const, status: 400, body: { error: 'Choose a valid Vercel AI Gateway model.' } };
  }
  if (caps && (!caps.includes(CHAT_BACKEND_CAPABILITY) || !caps.includes(VERCEL_CAPABILITY))) {
    return { ok: false as const, status: 409, body: { error: 'Update the box to run Vercel AI Gateway automations.', code: 'runner-outdated' } };
  }
  const selected = await vercelAutomationSelectionFor(ownerId, instanceId, id);
  return selected.ok ? { ok: true as const, choice: { backend: 'vercel', model: selected.launch.model } } : selected;
}

export interface MainAgentRow { id: string; provider: string | null; backend: string | null; model: string | null; effort?: string | null }

/** Main's agent row, or null on a project that somehow has none. */
export async function mainAgentRow(projectId: string): Promise<MainAgentRow | null> {
  return prisma.workflow.findFirst({
    where: { projectId, type: 'agent', workstream: { name: 'main' } },
    select: { id: true, provider: true, backend: true, model: true, effort: true },
  });
}

/** Whether a create or PATCH body names a model choice at all. */
export function namesModelChoice(body: Record<string, unknown>): boolean {
  return body.backend !== undefined || body.model !== undefined;
}

/**
 * A PATCH's `backend` and `model` as the row's new choice, validated as
 * createProjectFor validates a create's: the backend must be one the agent
 * can run on (the registry's `backends`), Fireworks only while the owner is
 * offered it (`fireworks`, null when not), and the model one of that
 * backend's (services/modelChoices.ts). Both are read together: no
 * `backend` (or null) is the default backend, whose model is a Claude tier
 * or null for Sonnet; `fireworks` with no model is the flag's default.
 */
export function parseModelChoice(
  body: Record<string, unknown>, provider: string, fireworks: FireworksModels | null,
): { ok: true; choice: ChatChoice } | { ok: false; error: string } {
  const backend = body.backend == null || body.backend === '' ? null : body.backend;
  if (backend !== null && (typeof backend !== 'string' || !isBackendFor(provider, backend))) {
    return { ok: false, error: 'that agent cannot run on that model backend' };
  }
  if (backend === 'fireworks' && !fireworks) return { ok: false, error: 'Fireworks models are not on for you' };
  const rawModel = body.model == null || body.model === '' ? null : body.model;
  if (rawModel !== null && (typeof rawModel !== 'string' || !isModelFor(provider, backend, rawModel, fireworks))) {
    return { ok: false, error: 'that model is not offered for that agent and backend' };
  }
  // Store the id Termag sends: Auto's canonical resource id is `auto`.
  const model = typeof rawModel === 'string' ? normalizeModelChoice(backend, rawModel) : null;
  return { ok: true, choice: { backend, model } };
}

/**
 * The choice a project's automations launch on, the one its pickers and Settings
 * show. Codex runs its own GPT model (its rows carry no backend).
 */
export function launchChoiceFor(row: Pick<MainAgentRow, 'provider' | 'backend' | 'model'> | null): ChatChoice {
  if (!row) return { backend: null, model: null };
  if (row.provider === CODEX_CHAT_PROVIDER_ID) return { backend: null, model: row.model };
  return storedChatChoice(row.backend, row.model);
}

/** The view's `chatProvider`, `backend` and `model`: main's row as the chat reads it. */
export function modelView(row: MainAgentRow | null): { chatProvider: string | null; backend: string | null; model: string | null; effort: string | null } {
  if (!row) return { chatProvider: null, backend: null, model: null, effort: null };
  const choice = launchChoiceFor(row);
  // The effort its runs start at, when its model still takes it (services/effortChoice.ts); null is the default.
  return { chatProvider: row.provider, backend: choice.backend, model: choice.model, effort: storedEffortFor(row.effort, row.provider, choice.backend, choice.model) };
}
