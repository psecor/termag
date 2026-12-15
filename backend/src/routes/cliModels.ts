/**
 * The models a person can choose from the CLI, for `termag models`, under /api/cli/v1:
 *
 *   GET /models              per harness, the backends and models this person may pick: the list the web's
 *                            pickers read (GET /api/providers/models, services/modelChoices.ts backendChoices),
 *                            each model with `arg`, what `--model` takes for it, and `efforts`, what `--effort` takes
 *   GET /models?box=<id>     the same, plus `ask`: what an ask on that box of theirs may run on, Fireworks and
 *                            Codex's GPT models read for them and the box, as POST /ask checks them (services/askService.ts)
 *
 * Read-only: every route that records a choice checks it again (isModelFor, askFireworksRefusal). A device
 * sign-in or a box's own credential, acting as its owner. Nothing is gated here that the web's list does not
 * gate: Fireworks needs the gateway and the person's `fireworks-models`, Codex's chat their `chat-codex-enabled`.
 * The provider registries are not read for ids beyond what backendChoices already does: the CLI shows this list
 * instead of keeping one of its own.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import type { BackendChoice, ModelChoice } from '../services/modelChoices';
import { CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { effortsFor } from '../services/effortChoice';
import type { CliAuth } from './cliApi';

/** A model as the CLI shows it: what `--model` takes for it, beside its id and label. */
export interface CliModelChoice extends ModelChoice {
  arg: string;
}

export interface CliBackendChoice extends Omit<BackendChoice, 'models'> {
  models: CliModelChoice[];
}

/** What an ask on one box may run on. */
export interface CliAskModels {
  box: string;
  /** ask-model-choice-enabled for the person and box: off, `--model` is ignored (the box's default). */
  modelChoice: boolean;
  /** The Fireworks models an ask there may run on, or none with `fireworksRefusal` saying why. */
  fireworks: CliModelChoice[];
  fireworksRefusal: string | null;
  /** The GPT models an ask there may run on Codex (`codex:<id>`), or none with `codexRefusal` saying why. */
  codex: CliModelChoice[];
  /** What a bare `--model codex` runs on; null with none. */
  codexDefault: string | null;
  codexRefusal: string | null;
}

export interface CliModels {
  /** backendChoices for the person: their Fireworks models and Codex's chat as their flags say. */
  choices(user: CliUser): Promise<Record<string, BackendChoice[]>>;
  /** What an ask on that box may run on; null when it is not one of theirs. */
  askOn(user: CliUser, boxId: string): Promise<{
    box: string; modelChoice: boolean; fireworks: ModelChoice[]; fireworksRefusal: string | null;
    codex: ModelChoice[]; codexDefault: string | null; codexRefusal: string | null;
  } | null>;
}

const BOX_ID = /^[A-Za-z0-9_-]{1,64}$/;

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

/**
 * What `--model` takes for a model: a Claude tier as it is, a Fireworks model as `fireworks:<last segment>`
 * (the short name termag ask resolves; the full id when another listed model ends the same way), and one of
 * Codex's GPT models as `codex:<id>`, the simple UI's wire form.
 */
export function cliModelArg(provider: string, backend: string | null, model: ModelChoice, siblings: readonly ModelChoice[]): string {
  if (backend === 'fireworks') {
    const short = model.id.split('/').pop() ?? model.id;
    const clash = siblings.some(m => m.id !== model.id && m.id.split('/').pop() === short);
    return `fireworks:${clash ? model.id : short}`;
  }
  if (provider === CODEX_CHAT_PROVIDER_ID) return `codex:${model.id}`;
  return model.id;
}

/** backendChoices with each model's `arg`. */
export function withArgs(providers: Record<string, BackendChoice[]>): Record<string, CliBackendChoice[]> {
  const out: Record<string, CliBackendChoice[]> = {};
  for (const [provider, choices] of Object.entries(providers)) {
    // Each model's efforts, what --effort takes for it (services/effortChoice.ts; Fireworks models take none).
    out[provider] = choices.map(c => ({ ...c, models: c.models.map(m => ({ ...m, arg: cliModelArg(provider, c.id, m, c.models), efforts: [...(m.efforts ?? effortsFor(provider, c.id, m.id))] })) }));
  }
  return out;
}

export function mountCliModelRoutes(router: Router, deps: CliModels, bearer: RequestHandler): void {
  router.get('/models', bearer, asyncHandler(async (req, res) => {
    const { user } = cliAuth(res);
    const box = req.query.box;
    if (box !== undefined && (typeof box !== 'string' || !BOX_ID.test(box))) {
      res.status(400).json({ error: 'box must be a box id', code: 'usage' });
      return;
    }
    const [providers, ask] = await Promise.all([deps.choices(user), typeof box === 'string' ? deps.askOn(user, box) : Promise.resolve(undefined)]);
    if (ask === null) { res.status(404).json({ error: 'no such box of yours', code: 'not_found' }); return; }
    res.json({
      providers: withArgs(providers),
      ...(ask ? { ask: {
        ...ask,
        fireworks: ask.fireworks.map(m => ({ ...m, arg: cliModelArg('claude-chat', 'fireworks', m, ask.fireworks) })),
        codex: ask.codex.map(m => ({ ...m, arg: cliModelArg(CODEX_CHAT_PROVIDER_ID, null, m, ask.codex), efforts: [...(m.efforts ?? effortsFor(CODEX_CHAT_PROVIDER_ID, null, m.id))] })),
      } satisfies CliAskModels } : {}),
    });
  }));
}
