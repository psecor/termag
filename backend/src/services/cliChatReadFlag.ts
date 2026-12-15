/**
 * cli-chat-read-enabled: the CLI's chat read (`termag chat read`), a kill
 * switch kept on so the trust-boundary routes can be turned off without a bake.
 * Read for the person: off (the fallback, and while
 * the flag source cannot answer), the transcript read and the box's grant routes
 * answer 403 `chat_read_disabled`, and the approval page refuses, as if the
 * feature were not there.
 *
 * Evaluated without the request's surface, so the CLI request that opens the
 * grant and the browser request that approves it get the same value: a flag
 * targeted to `surface: cli` would otherwise let a box ask for a grant and then
 * refuse its browser approval, and the box would never read the chat.
 */
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';
import { withoutSurface } from './requestSurface';

export const CLI_CHAT_READ_FLAG = 'cli-chat-read-enabled';

export function cliChatReadEnabled(user: FlagUser): Promise<boolean> {
  return withoutSurface(() => boolVariation(CLI_CHAT_READ_FLAG, user, false));
}
