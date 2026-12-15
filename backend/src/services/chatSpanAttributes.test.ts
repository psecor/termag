import { describe, expect, it } from 'vitest';
import { chatHistorySpanAttributes } from './chatSpanAttributes';

describe('chatHistorySpanAttributes', () => {
  it('records the reply: entries, bytes read and reply bytes, more, delta, stored and the engine', () => {
    expect(chatHistorySpanAttributes({
      entries: [{ type: 'user' }, { type: 'assistant' }], more: true, bytesRead: 1234.6, replyBytes: 900, stored: false, engine: 'claude', delta: true,
    })).toEqual({
      'termag.chat.entries': 2, 'termag.chat.bytes_read': 1235, 'termag.chat.reply_bytes': 900,
      'termag.chat.more': true, 'termag.chat.delta': true, 'termag.chat.stored': false, 'termag.chat.engine': 'claude',
    });
  });

  it('records a whole read as delta: false, so the fallback rate is countable', () => {
    // The callers pass `delta: reply.delta === true`: a reply without the flag is a whole read, not an unknown.
    expect(chatHistorySpanAttributes({ entries: [], delta: false })).toEqual({
      'termag.chat.entries': 0, 'termag.chat.delta': false,
    });
  });

  it('records no delta for a version match, which read nothing and is no fallback', () => {
    // The callers pass `delta: reply.delta === true`, which a `notModified` reply would turn into a false fallback.
    expect(chatHistorySpanAttributes({ notModified: true, delta: false })).toEqual({});
    expect(chatHistorySpanAttributes({ notModified: false, entries: [], delta: true })).toEqual({
      'termag.chat.entries': 0, 'termag.chat.delta': true,
    });
  });

  it('leaves out what the reply does not say: an older agent\'s bytes, a non-history body, an unknown engine', () => {
    expect(chatHistorySpanAttributes({ entries: [], replyBytes: 20 })).toEqual({
      'termag.chat.entries': 0, 'termag.chat.reply_bytes': 20,
    });
    expect(chatHistorySpanAttributes({ bytesRead: '4096', replyBytes: -1, engine: 'someone-else' })).toEqual({});
    expect(chatHistorySpanAttributes({ engine: 'cursor', stored: true, more: false })).toEqual({
      'termag.chat.more': false, 'termag.chat.stored': true, 'termag.chat.engine': 'cursor',
    });
  });

  it('never names the engine under termag.agent, which is the agent telemetry\'s agent id', () => {
    expect(chatHistorySpanAttributes({ engine: 'pi' })).not.toHaveProperty('termag.agent');
  });
});
