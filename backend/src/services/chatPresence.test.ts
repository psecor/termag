/** Who is here and typing in a chat (services/chatPresence.ts). */
import { beforeEach, describe, expect, it } from 'vitest';
import { HERE_MS, TYPING_MS, forgetPresence, notePresence, presenceOf, resetPresence } from './chatPresence';

const t0 = Date.parse('2026-12-08T20:00:00Z');

beforeEach(() => resetPresence());

describe('chat presence', () => {
  it('is here for 20 s after a read or post, and typing for 6 s after typing: true, until typing: false', () => {
    notePresence('ws1', 'sammy', true, t0);
    expect(presenceOf('ws1', t0 + 1000)('sammy')).toEqual({ here: true, typing: true });
    expect(presenceOf('ws1', t0 + TYPING_MS)('sammy')).toEqual({ here: true, typing: false });
    notePresence('ws1', 'sammy', true, t0 + 7000);
    // A people read keeps typing as it was.
    notePresence('ws1', 'sammy', undefined, t0 + 8000);
    expect(presenceOf('ws1', t0 + 9000)('sammy')).toEqual({ here: true, typing: true });
    notePresence('ws1', 'sammy', false, t0 + 9500);
    expect(presenceOf('ws1', t0 + 10_000)('sammy')).toEqual({ here: true, typing: false });
    expect(presenceOf('ws1', t0 + 9500 + HERE_MS)('sammy')).toEqual({ here: false, typing: false });
  });

  it('is per chat, and forgotten at once for someone who left', () => {
    notePresence('ws1', 'sammy', true, t0);
    expect(presenceOf('ws2', t0)('sammy')).toEqual({ here: false, typing: false });
    forgetPresence('ws1', 'sammy');
    expect(presenceOf('ws1', t0)('sammy')).toEqual({ here: false, typing: false });
  });
});
