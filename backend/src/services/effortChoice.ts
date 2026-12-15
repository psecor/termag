/**
 * The effort a turn nobody sends by hand runs at: an automation's runs, an ask thread's turns, a
 * project's main row that those start from. It is the chat's own effort (services/chatEffort.ts), kept on the
 * agent row as `Workflow.effort` the way `Workflow.model` keeps the model, and chosen from the CLI
 * (`--effort`). The simple UI still sends its effort with each message and stores nothing.
 *
 * Which efforts a model takes is the engine's (agent/chat-runner.js): Claude Code's `--effort` (all five
 * levels, on Claude's own models), pi's `--thinking` (Self-hosted, the same five), Codex's reasoning effort
 * (the levels its GPT model's catalog entry takes, services/codexChatModel.ts). None on a model backend
 * (Fireworks: the web offers none there either), and none for Cursor or Devin, whose turns take no effort.
 *
 * Unlike a chat send, which drops an effort it can't use, a CLI choice is refused with the levels the model
 * takes (`effort_not_offered`): an agent asking for `--effort max` on Kimi K3 should hear that, not run at the
 * default. Behind `effort-choice-enabled` (user+box): off, the effort is ignored and the answer says why.
 */
import { CHAT_EFFORTS, chatEffortFrom, type ChatEffort } from './chatEffort';
import { CODEX_CHAT_PROVIDER_ID, codexModelOrDefault } from './codexChatModel';
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import type { FlagBox } from './featureFlags';

export const EFFORT_FLAG = 'effort-choice-enabled' as const;

/** Why an asked-for effort was not applied with the flag off for the person and box. */
export const EFFORT_OFF_REASON = 'choosing the effort is not on for you yet (flag effort-choice-enabled)';

/** A refusal's code: the effort is not one this model takes. */
export const EFFORT_NOT_OFFERED_CODE = 'effort_not_offered';

/** The harnesses whose turns take an effort on their default backend (Claude Code's, pi's). */
const CLAUDE_OR_PI = new Set(['claude', 'claude-chat', 'pi', 'pi-chat']);

/** The efforts this harness, backend and model take, in order; none for a model that takes none. */
export function effortsFor(
  provider: string | null | undefined, backend: string | null | undefined, model: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): readonly ChatEffort[] {
  if (!provider || backend) return [];
  if (provider === CODEX_CHAT_PROVIDER_ID) return codexModelOrDefault(model ?? null, env)?.efforts ?? [];
  return CLAUDE_OR_PI.has(provider) ? CHAT_EFFORTS : [];
}

/** What a model is called in a refusal: the Fireworks id's last part, a tier, a GPT model's id. */
function modelName(backend: string | null | undefined, model: string | null | undefined): string {
  if (backend === 'fireworks') return model ? `${model.split('/').pop()} on Fireworks` : 'a Fireworks model';
  return model ?? 'its default model';
}

/**
 * `effort` as the CLI's routes take it: absent is no change (undefined), `default` (or null) the model's own
 * (null), else one of `efforts`, or an error naming the ones it takes.
 */
export function parseEffortChoice(
  raw: unknown, efforts: readonly ChatEffort[], what: { backend?: string | null; model?: string | null } = {},
): { ok: true; effort: ChatEffort | null | undefined } | { ok: false; error: string; code: string } {
  if (raw === undefined) return { ok: true, effort: undefined };
  if (raw === null || raw === 'default') return { ok: true, effort: null };
  const effort = chatEffortFrom(raw);
  if (!effort) return { ok: false, error: `effort must be ${CHAT_EFFORTS.join(', ')} or default`, code: 'invalid_request' };
  if (!efforts.includes(effort)) {
    const name = modelName(what.backend, what.model);
    return {
      ok: false, code: EFFORT_NOT_OFFERED_CODE,
      error: efforts.length ? `${name} takes no ${effort} effort: ${efforts.join(', ')}` : `${name} takes no effort; leave --effort out`,
    };
  }
  return { ok: true, effort };
}

/** A stored effort as a turn reads it: one this harness, backend and model still take, else none (the default). */
export function storedEffortFor(
  effort: string | null | undefined, provider: string | null | undefined, backend: string | null | undefined,
  model: string | null | undefined, env: NodeJS.ProcessEnv = process.env,
): ChatEffort | null {
  const e = chatEffortFrom(effort);
  return e && effortsFor(provider, backend, model, env).includes(e) ? e : null;
}

/** effort-choice-enabled for the person and box: off, a requested effort is ignored and none stored is applied. */
export function effortChoiceOn(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<boolean> {
  return boolVariation(EFFORT_FLAG, { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' }, false, box);
}

const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/** effortChoiceOn for a box's owner and the box by id (an automation run, an ask's start); false when either is gone. */
export async function effortChoiceOnForBox(userId: string, instanceId: string): Promise<boolean> {
  const [user, box] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT }),
    prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }),
  ]);
  return user && box ? boolVariation(EFFORT_FLAG, user, false, box) : false;
}
