import { describe, expect, it } from 'vitest';
import { onConversationReset, resetAgentConversation } from './claims';

describe('onConversationReset', () => {
  it('hears a Clear with the thread key, and not a refused one; a failing listener never fails the reset', async () => {
    const heard: string[] = [];
    const off = onConversationReset((key, landed) => { heard.push(key); expect(landed).toBeInstanceOf(Promise); });
    const offBad = onConversationReset(() => { throw new Error('boom'); });
    expect(resetAgentConversation({ channel: 'D77', threadTs: '1.5', userId: 'U1', inDM: true })).toEqual({ reset: true });
    // Told at once, before the reset returns: a listener can mark the thread busy before any next message.
    expect(heard).toEqual(['D77:1.5']);
    off(); offBad();
    resetAgentConversation({ channel: 'D77', threadTs: '1.6', userId: 'U1', inDM: true });
    await new Promise(r => setTimeout(r, 0));
    expect(heard).toEqual(['D77:1.5']);
  });
});
