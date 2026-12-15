/**
 * `termag ask --model`, behind
 * `ask-model-choice-enabled`, read for the asker (who owns the project, as
 * asks are owner-only) and the target box. Off, an ask's requested model is
 * ignored as an older box agent's would be (no stored choice written, the turn
 * on the box's default, `modelIgnored` saying why), an ask thread's stored
 * tier is not applied, and `project create --model` is ignored with a warning.
 */
import { boolVariation, stringVariation, type FlagBox } from './featureFlags';
import { CHAT_CODEX_FLAG } from './codexChatModel';
import { ADD_KEY_MESSAGE, expiredKeyMessage, REJECTED_KEY_MESSAGE } from './fireworksAuthz';
import { prisma } from '../db';
import { withoutSurface } from './requestSurface';

/**
 * Why the gateway would refuse this asker's Fireworks calls from this box, as its check decides
 * (fireworksAuthz.ts decideForOwner): a stored key Fireworks rejected or that expired, or none while
 * fireworks-own-key-required-enabled is on for them and the box; null when it would serve them. Read for a
 * model nobody asked for (askService.ts runnableAskModel), so a default never becomes a turn the gateway
 * refuses. An unreadable key reads as none. The flag is read as the gateway reads it (routes/fireworksAuthz.ts
 * keyRequired): for the owner's own row, with its agent provider and opt-ins, and no request surface (a model
 * call from the box has none), so provider or surface targeting can't make the two disagree. fireworksKey is
 * loaded here, not at import: it subscribes to the credential store when loaded, and most readers of this file
 * never need a key.
 */
export async function askFireworksKeyRefusal(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<string | null> {
  const { ownerKeyState, readFireworksKey } = await import('./fireworksKey');
  const owner = ownerKeyState(await readFireworksKey(user.id).catch(() => null));
  if (owner.state === 'invalid') return owner.reason === 'expired' ? expiredKeyMessage(owner.at) : REJECTED_KEY_MESSAGE;
  if (owner.state !== 'none') return null;
  // An unreadable row reads as the asker's request context: the check still runs, never failing the ask.
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  }).catch(() => null);
  const ldUser = row ?? { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' };
  return await withoutSurface(() => boolVariation('fireworks-own-key-required-enabled', ldUser, false, box)) ? ADD_KEY_MESSAGE : null;
}

export const ASK_DEFAULT_MODEL_FLAG = 'ask-default-model' as const;

/**
 * The model a new ask thread starts on without --model, in place of a Claude tier on the asking chat or the
 * project (askService.ts defaultAskModel), read for the asker and the target box: a `termag ask --model` value,
 * as is (`fireworks`, `fireworks:<id>`, a Claude tier, `codex:<id>`), or empty for none. Its reader parses it and
 * checks the box can run it.
 */
export function askDefaultModel(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<string> {
  return stringVariation(ASK_DEFAULT_MODEL_FLAG, { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' }, '', box);
}

export const ASK_MODEL_FLAG = 'ask-model-choice-enabled' as const;

/** Why a requested model was ignored with the flag off for the asker and box (a 202, a project create). */
export const ASK_MODEL_OFF_REASON = 'choosing the model is not on for you yet (flag ask-model-choice-enabled)';

export function askModelChoiceOn(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<boolean> {
  return boolVariation(ASK_MODEL_FLAG, { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' }, false, box);
}

export const ASK_FIREWORKS_FLAG = 'ask-fireworks-enabled' as const;

/**
 * `termag ask --model fireworks:<id>`, read
 * for the asker and the target box, on top of ask-model-choice-enabled and the
 * `fireworks-models` list. Its own off switch: an ask runs unattended, often
 * on code and PRs, so sending one to another inference provider is released
 * apart from a person's own Fireworks chat. Off, a Fireworks ask is refused
 * (fireworks_unavailable), and so is a follow-up on a thread whose chat keeps
 * a Fireworks model, until one switches it back with a Claude --model.
 */
export function askFireworksOn(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<boolean> {
  return boolVariation(ASK_FIREWORKS_FLAG, { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' }, false, box);
}

/**
 * An ask on Codex (a new thread asked from a Codex chat inherits its GPT model):
 * chat-codex-enabled, the flag that offers Codex in the chat and lets the gateway's /openai/ route serve the
 * asker's box (services/claudeAuthz.ts), read for the asker and the target box. No flag of its own: off, the ask is
 * refused (or an inherited Codex model is not applied), never run on Claude in its place.
 */
export function askCodexOn(
  user: { id: string; googleEmail: string; displayName: string | null; unixUsername: string },
  box: FlagBox | null,
): Promise<boolean> {
  return boolVariation(CHAT_CODEX_FLAG, { ...user, displayName: user.displayName ?? '', defaultAgentProvider: '' }, false, box);
}
