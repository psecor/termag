import type { DemoVoiceAccess } from './demoVoiceAccess';
import { randomBytes } from 'node:crypto';

export const DEMO_VOICE_TURN_CAPABILITY = 'chat-demo-voice-v1';

// This value is accepted by the existing runner transport but never issued as a token.
export const DEMO_VOICE_DISABLED_CONTEXT = 'demo_voice_disabled_for_this_job';

type Host = { userId: string; instanceId: string | null };

// This identifies the sender of a person's message on a box. Any process
// under the box's Unix user can read turn state.
// The intended actor must separately approve the exact script in their browser.
export function demoVoiceTurnContexts(now = Date.now) {
  const ttl = 8 * 60 * 60_000;
  const limit = 4096;
  const byKey = new Map<string, string>();
  const contexts = new Map<string, { actor: string; host: Host; key: string; expires: number }>();
  const remove = (token: string) => {
    const entry = contexts.get(token);
    if (entry) byKey.delete(entry.key);
    contexts.delete(token);
  };
  return {
    issue(actor: string, host: Host): string {
      const key = JSON.stringify([actor, host.userId, host.instanceId]);
      const previous = byKey.get(key);
      if (previous) {
        const entry = contexts.get(previous)!;
        if (entry.expires > now()) return previous;
        remove(previous);
      }
      if (contexts.size >= limit) remove(contexts.keys().next().value!);
      let token: string;
      do { token = randomBytes(24).toString('base64url'); } while (token === DEMO_VOICE_DISABLED_CONTEXT || contexts.has(token));
      contexts.set(token, { actor, host, key, expires: now() + ttl });
      byKey.set(key, token);
      return token;
    },
    actor(token: unknown, host: Host): string | null {
      if (typeof token !== 'string' || token.length !== 32) return null;
      const entry = contexts.get(token);
      if (!entry) return null;
      if (entry.expires <= now()) { remove(token); return null; }
      return entry.host.userId === host.userId && entry.host.instanceId === host.instanceId ? entry.actor : null;
    },
  };
}

export const demoVoiceTurn = demoVoiceTurnContexts();

export async function demoVoiceContextFor(actor: string, host: Host, enabled: DemoVoiceAccess): Promise<string> {
  if (!await enabled(actor)) return DEMO_VOICE_DISABLED_CONTEXT;
  return demoVoiceTurn.issue(actor, host);
}
