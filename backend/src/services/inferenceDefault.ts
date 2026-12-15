/**
 * Fireworks as the default inference for Claude Code sessions nobody picked a backend or model for
 * (artifacts/fireworks-default/design.md §2.1). resolveDefaultInference is the one place that decides
 * "Fireworks or Bedrock" for such a session: a pane launch, a chat turn, an automation run or an ask turn
 * calls it once, at launch or turn time, never mid-session. Every "no" is Bedrock exactly as today, with a
 * logged reason; it never refuses.
 *
 * Off unless the `fireworks-default` flag serves the surface for the box's owner and the box. Callers
 * resolve only rows with `backend` and `model` both null: a stored Claude tier is an explicit Bedrock
 * choice and a stored `fireworks` backend keeps its refuse-don't-fall-back rules.
 */
import { trace } from '@opentelemetry/api';
import { prisma } from '../db';
import { ASK_CHAT_CAPABILITY } from './agentMessages';
import { ASK_BACKEND_CAPABILITY, ASK_BACKEND_FALLBACK_CAPABILITY, askFireworksRefusal, type AskFireworksFacts } from './askModel';
import { CHAT_BACKEND_CAPABILITY, CHAT_BACKEND_FALLBACK_CAPABILITY } from './chatRunner';
import {
  FIREWORKS_CAPABILITY, FIREWORKS_MODEL_ID, FIREWORKS_MODELS_FLAG, FIREWORKS_TOOL_SEARCH_FLAG,
  normalizeFireworksModelId,
  getFireworksGatewayConfig, parseFireworksModels, type FireworksModels,
} from './fireworksGateway';
import { boolVariation, jsonVariation, jsonVariationOrUnknown } from './featureFlags';
import { isClaudeCode } from './modelChoices';
import { withoutSurface } from './requestSurface';

export const FIREWORKS_DEFAULT_FLAG = 'fireworks-default';

/** The surfaces fireworks-default can serve. Asks decide from ask-default-model instead (design §1.2). */
export type FlagSurface = 'pane' | 'chat' | 'automation';
export type DefaultSurface = FlagSurface | 'ask';
const FLAG_SURFACES: readonly FlagSurface[] = ['pane', 'chat', 'automation'];

export interface FireworksDefault {
  surfaces: ReadonlySet<FlagSurface>;
  // A Fireworks id the default runs on, and its small/fast model; null is fireworks-models' default / fast.
  model: string | null;
  fast: string | null;
}

/**
 * The fireworks-default flag's value: `{ "surfaces": ["pane","chat","automation"], "model"?: "<id>", "fast"?: "<id>" }`.
 * Unknown surfaces are dropped, and a model that is not a Fireworks id reads as absent. Null (off) for the
 * fallback, anything malformed, or no surface left: `{"surfaces":[]}` is the flag's `off` variation.
 */
export function parseFireworksDefault(value: unknown): FireworksDefault | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { surfaces?: unknown; model?: unknown; fast?: unknown };
  if (!Array.isArray(v.surfaces)) return null;
  const surfaces = new Set(v.surfaces.filter((s): s is FlagSurface => FLAG_SURFACES.includes(s as FlagSurface)));
  if (surfaces.size === 0) return null;
  const id = (x: unknown) => {
    if (typeof x !== 'string') return null;
    const normalized = normalizeFireworksModelId(x);
    return FIREWORKS_MODEL_ID.test(normalized) ? normalized : null;
  };
  return { surfaces, model: id(v.model), fast: id(v.fast) };
}

export type DefaultFallback =
  | 'provider' // not Claude Code: pi's default is Self-hosted, Codex is GPT
  | 'no-box' // no box, or the box row is gone
  | 'no-owner' // the owner's row is gone
  | 'gateway-unconfigured' // FIREWORKS_GATEWAY_URL unset on this orchestrator
  | 'claude-gateway-off' // the owner turned termag's Claude gateway off: they stay on their own login
  | 'sticky-claude' // a resumed conversation that started on Bedrock stays there
  | 'flag-off' // fireworks-default serves nothing (off, null, malformed)
  | 'surface-off' // it serves other surfaces only
  | 'flag-unreadable' // the flag source could not answer
  | 'box-outdated' // the box's agent lacks a capability the default needs
  | 'ask-flags-off' // asks: askFireworksRefusal gave a reason
  | 'no-models' // fireworks-models lists none for the owner and box
  | 'own-key-invalid' // the stored Fireworks key was rejected or expired: the gateway would 403 it
  | 'own-key-missing' // fireworks-own-key-required-enabled is on and no key is stored
  | 'own-key-unreadable' // the stored key could not be read (KMS or decrypt error)
  | 'error'; // anything else threw: Bedrock, never a refusal

export type DefaultResolution =
  // `fireworks` is the owner's fireworks-models with defaultModel / fastModel narrowed to the default's.
  | { backend: 'fireworks'; fireworks: FireworksModels; toolSearch: boolean }
  | { backend: null; reason: DefaultFallback };

export interface DefaultInferenceInput {
  surface: DefaultSurface;
  provider: string;
  ownerId: string;
  instanceId: string | null;
  // The box agent's advertised capabilities (instanceAgentTransport).
  capabilities: readonly string[];
  // What this session resolved to before (Workflow.defaultBackend), null when never.
  sticky?: 'fireworks' | 'claude' | null;
  // A resume of that session (a pane's --continue, a chat's --resume turn), not a fresh one.
  resume?: boolean;
  // Asks: the asker's flags and the box, from askTurnModel. Required for surface 'ask'.
  askFacts?: AskFireworksFacts;
}

/** What a default session on each surface needs the box's agent to advertise (design §2.1 step 7). */
export function requiredCapabilities(surface: DefaultSurface): readonly string[] {
  if (surface === 'pane') return [FIREWORKS_CAPABILITY];
  const chat = [CHAT_BACKEND_CAPABILITY, FIREWORKS_CAPABILITY, CHAT_BACKEND_FALLBACK_CAPABILITY];
  if (surface !== 'ask') return chat;
  return [...chat, ASK_CHAT_CAPABILITY, ASK_BACKEND_CAPABILITY, ASK_BACKEND_FALLBACK_CAPABILITY];
}

/**
 * The default's model and fast model against the owner's list: each listed one replaces the list's
 * default, an unlisted one is left out, the substitution logged.
 */
export function narrowToDefault(fw: FireworksModels, d: Pick<FireworksDefault, 'model' | 'fast'>, log: (msg: string) => void = () => {}): FireworksModels {
  const listed = (id: string | null, what: string, instead: string) => {
    if (!id) return instead;
    if (fw.models.some(m => m.id === id)) return id;
    log(`fireworks-default ${what} ${id} is not in fireworks-models; using ${instead}`);
    return instead;
  };
  return { ...fw, defaultModel: listed(d.model, 'model', fw.defaultModel), fastModel: listed(d.fast, 'fast', fw.fastModel) };
}

const USER_SELECT = {
  id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true,
  earlyAccess: true, earlyAccessOff: true, claudeGatewayEnabled: true,
} as const;

type Steps = { fallback: (reason: DefaultFallback) => DefaultResolution; note: (msg: string) => void };

async function resolve(i: DefaultInferenceInput, { fallback, note }: Steps): Promise<DefaultResolution> {
  // 1. Provider: Claude Code only (a pane's claude, the chat's claude-chat; asks run on the chat).
  if (!isClaudeCode(i.provider)) return fallback('provider');
  // 2. Box.
  if (!i.instanceId) return fallback('no-box');
  // 3. Gateway: no flag read on an orchestrator that has no Fireworks route.
  if (!getFireworksGatewayConfig()) return fallback('gateway-unconfigured');
  // 4. Owner.
  const [row, instance] = await Promise.all([
    prisma.user.findUnique({ where: { id: i.ownerId }, select: USER_SELECT }),
    prisma.instance.findUnique({ where: { id: i.instanceId }, select: { id: true, name: true, kind: true } }),
  ]);
  if (!instance) return fallback('no-box');
  if (!row) return fallback('no-owner');
  const { claudeGatewayEnabled, ...user } = row;
  if (!claudeGatewayEnabled) return fallback('claude-gateway-off');
  // 5. Stickiness: a resumed Bedrock conversation stays on Bedrock. Sticky Fireworks is re-checked below, so
  // the kill switch still wins.
  if (i.sticky === 'claude' && i.resume) return fallback('sticky-claude');
  // 6. Flag (panes, chats, automations; an ask's caller decided from ask-default-model).
  let flag: FireworksDefault | null = null;
  if (i.surface !== 'ask') {
    const read = await jsonVariationOrUnknown(FIREWORKS_DEFAULT_FLAG, user, null, instance);
    if (!read) return fallback('flag-unreadable');
    flag = parseFireworksDefault(read.value);
    if (!flag) return fallback('flag-off');
    if (!flag.surfaces.has(i.surface)) return fallback('surface-off');
  }
  // 7. Box capabilities: an older agent would end a default turn on a box where Fireworks isn't ready.
  const missing = requiredCapabilities(i.surface).filter(c => !i.capabilities.includes(c));
  if (missing.length) {
    note(`missing=${missing.join(',')}`);
    return fallback('box-outdated');
  }
  // 8. Ask flags.
  if (i.surface === 'ask') {
    const refusal = i.askFacts ? askFireworksRefusal(i.askFacts) : 'no ask facts';
    if (refusal) {
      note(`ask=${JSON.stringify(refusal.slice(0, 120))}`);
      return fallback('ask-flags-off');
    }
  }
  // 9. Models, narrowed to the default's.
  const listed = parseFireworksModels(await jsonVariation(FIREWORKS_MODELS_FLAG, user, null, instance));
  if (!listed) return fallback('no-models');
  const fireworks = flag ? narrowToDefault(listed, flag, note) : listed;
  // 10. Own key, as the gateway's check decides (fireworksAuthz.ts decideForOwner). fireworksKey is loaded
  // here, not at import: it subscribes to the credential store when loaded.
  const { ownerKeyState, readFireworksKey } = await import('./fireworksKey');
  let secret;
  try {
    secret = await readFireworksKey(user.id);
  } catch (err) {
    note(`key=${JSON.stringify((err as Error).message.slice(0, 120))}`);
    return fallback('own-key-unreadable');
  }
  const key = ownerKeyState(secret);
  if (key.state === 'invalid') return fallback('own-key-invalid');
  // Read as the gateway reads it (routes/fireworksAuthz.ts keyRequired): no request surface.
  if (key.state === 'none' && await withoutSurface(() => boolVariation('fireworks-own-key-required-enabled', user, false, instance))) {
    return fallback('own-key-missing');
  }
  // 11. (Phase 2: the spend cap.) 12. Fireworks, with tool search as today. Anyone served the default should
  // be served tool search too (design §6.1): say so when they aren't, but don't fall back for it.
  const toolSearch = await boolVariation(FIREWORKS_TOOL_SEARCH_FLAG, user, false, instance);
  if (!toolSearch) note('tool-search=off');
  note(`model=${fireworks.defaultModel} fast=${fireworks.fastModel}`);
  return { backend: 'fireworks', fireworks, toolSearch };
}

/**
 * Fireworks or the Bedrock default for a Claude Code session with no explicit backend or model: one call
 * per pane launch, chat turn, automation run or ask turn. Logs one `[INFERENCE-DEFAULT]` line and sets
 * `termag.inference.default.resolved` / `.reason` on the active span. Never throws: a failure is Bedrock.
 */
export async function resolveDefaultInference(i: DefaultInferenceInput): Promise<DefaultResolution> {
  const notes: string[] = [];
  const steps: Steps = { fallback: reason => ({ backend: null, reason }), note: msg => { notes.push(msg); } };
  let out: DefaultResolution;
  try {
    out = await resolve(i, steps);
  } catch (err) {
    // Anything can be thrown (a string, null), so the note never assumes an Error.
    notes.push(`error=${JSON.stringify(String(err instanceof Error ? err.message : err).slice(0, 200))}`);
    out = { backend: null, reason: 'error' };
  }
  const resolved = out.backend === 'fireworks' ? 'fireworks' : 'bedrock';
  const reason = out.backend === 'fireworks' ? 'ok' : out.reason;
  const line = `[INFERENCE-DEFAULT] surface=${i.surface} user=${i.ownerId} instance=${i.instanceId ?? '-'} resolved=${resolved} reason=${reason}`;
  console.log(notes.length ? `${line} ${notes.join(' ')}` : line);
  trace.getActiveSpan()?.setAttributes({ 'termag.inference.default.resolved': resolved, 'termag.inference.default.reason': reason });
  return out;
}
