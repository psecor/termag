import { chatModelFromWire, chatModelLabel, chatModelWire, isVercelModel, type ChatModelId, type ChatModelOption } from '../chat/composer';

/**
 * What an automation's runs start on, as the model pickers hold it (the
 * simple UI's chat/composer.ts ids: a Claude tier or a backend-prefixed model),
 * and the PATCH body that changes it (backend routes/automations.ts,
 * services/automations/model.ts). Shared by the simple UI's automation page
 * and the full UI's, like utils/automationDraft.ts.
 */

/** The view's backend and model as a picker id: no model on Claude is Sonnet, as a run with none starts on it. */
export function automationModelId(a: { chatProvider?: string | null; backend?: string | null; model?: string | null }): ChatModelId {
  if (a.chatProvider === 'codex-chat') return `codex:${a.model ?? ''}`;
  if (a.backend === 'vercel' && a.model == null) return 'vercel:';
  return chatModelFromWire(a.model, a.backend, 'claude') ?? 'sonnet';
}

/**
 * The picker's options with the automation's own choice in them: a Fireworks
 * model the owner is no longer offered (or Fireworks' default, which has no
 * id) still shows as the current one, though picking anything moves off it.
 */
export function automationModelOptions(current: ChatModelId, options: ChatModelOption[]): ChatModelOption[] {
  if (options.some(o => o.id === current)) return options;
  const label = current === 'fireworks:' ? 'Fireworks default' : current === 'vercel:' ? 'Vercel AI Gateway default' : chatModelLabel(current, options);
  const vercel = current === 'vercel:' || isVercelModel(current);
  return [...options, { id: current, label, fireworks: current.startsWith('fireworks:'), ...(current.startsWith('codex:') && { codex: true }), ...(vercel && { vercel: true }) }];
}

/** The PATCH body for a pick: both keys, so a Claude tier moves an automation off Fireworks. */
export function automationModelBody(id: ChatModelId): { backend: 'fireworks' | 'vercel' | 'codex' | null; model: string } {
  const wire = chatModelWire(id);
  // A Gateway model keeps Vercel as the backend: an automation runs it on claude-chat's
  // own backend (services/automations/model.ts), not as a Codex chat (#2266). Self-hosted's
  // backend is a chat's box, not a pick an automation carries: drop it to Claude's default.
  return { backend: wire.backend === 'selfhost' ? null : isVercelModel(id) ? 'vercel' : wire.backend ?? null, model: wire.model };
}

export function automationModelGroups(options: ChatModelOption[]) {
  return [
    { label: 'Claude', models: options.filter(o => !o.fireworks && !o.codex && !o.vercel) },
    { label: 'Fireworks', models: options.filter(o => o.fireworks) },
    { label: 'Codex', models: options.filter(o => o.codex && !o.vercel) },
    { label: 'Vercel AI Gateway', models: options.filter(o => o.vercel) },
  ].filter(g => g.models.length);
}
