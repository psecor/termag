import { offeredCodexBedrockConfig } from './codexChatModel';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';
import { withoutSurface } from './requestSurface';

type AstraUser = Pick<FlagUser, 'id' | 'googleEmail' | 'unixUsername'> & { displayName: string | null };

export function codexAstraOn(user: AstraUser): Promise<boolean> {
  // Evaluate a person's grant the same way from the picker, from an ask, and from the box.
  const { id, googleEmail, unixUsername, displayName } = user;
  const context = { id, googleEmail, unixUsername, displayName: displayName ?? '', defaultAgentProvider: '' };
  return withoutSurface(() => boolVariation('chat-codex-astra-enabled', context, false));
}

export async function offeredCodexBedrockFor(user: AstraUser | undefined) {
  return offeredCodexBedrockConfig(user ? await codexAstraOn(user) : false);
}
