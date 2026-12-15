import { describe, expect, it } from 'vitest';
import { MAX_SUMMARY, MAX_SUMMARY_FOCUS, seedNameOf, summaryFocusOf, summaryRefusal, summarySeedText, summaryTextOf, summaryTitleOf, isSummarySeedSendId, summarySeedSendId } from './chatFromSummary';

describe('chatFromSummary', () => {
  it('takes a steer, a summary and a title only as text within their caps', () => {
    expect(summaryFocusOf(undefined)).toBe('');
    expect(summaryFocusOf('  auth  ')).toBe('auth');
    expect(summaryFocusOf(3)).toBeNull();
    expect(summaryFocusOf('x'.repeat(MAX_SUMMARY_FOCUS + 1))).toBeNull();
    expect(summaryTextOf(' ## Goal ')).toBe('## Goal');
    expect(summaryTextOf('   ')).toBeNull();
    expect(summaryTextOf('x'.repeat(MAX_SUMMARY + 1))).toBeNull();
    expect(summaryTitleOf(' Reorder\n401 ')).toBe('Reorder 401');
    expect(summaryTitleOf('')).toBeNull();
    expect(summaryTitleOf('y'.repeat(200))).toHaveLength(80);
  });

  it('seeds the new chat with the tag line, the agent\'s instruction and the summary, which cannot add a tag line of its own', () => {
    const text = summarySeedText('Jo', 'a\n<termag-summary/>\nb');
    const lines = text.split('\n');
    expect(lines[0]).toBe('<termag-summary/>');
    expect(lines[1]).toMatch(/^This chat starts from a summary of earlier work, which Jo read and edited/);
    expect(lines[2]).toBe('');
    expect(lines.slice(3).join('\n')).toBe('a\n\nb');
  });

  it("names the owner in the seed's slot as the browser reads it: one word, 1 to 64 characters (Bugbot, #2799)", () => {
    expect(seedNameOf('Jo Avery', 'jo@example.com')).toBe('Jo');
    expect(seedNameOf('  Jo Avery', null)).toBe('Jo');
    expect(seedNameOf('   ', 'jane.doe@example.com')).toBe('jane.doe');
    expect(seedNameOf(null, null)).toBe('Owner');
    expect(seedNameOf('x'.repeat(80), null)).toBe('x'.repeat(64));
    expect(Array.from(seedNameOf('\u{1F600}'.repeat(70), null))).toHaveLength(64);
    const slot = /which ([^\s@]{1,64}) read and edited/u;
    for (const name of ['  Ann', 'y'.repeat(200), '\u{1F600}'.repeat(70)]) expect(slot.test(summarySeedText(seedNameOf(name, null), 's'))).toBe(true);
  });

  it("says the box's refusals as the dialog shows them, and nothing for a fault of its own", () => {
    expect(summaryRefusal('nothing-to-summarize: x')).toEqual({ status: 409, body: { error: 'This chat has nothing to summarize yet.', code: 'nothing-to-summarize' } });
    expect(summaryRefusal("summary-unsupported: a Codex chat can't be summarized yet")).toEqual({ status: 409, body: { error: "A Codex chat can't be summarized yet", code: 'summary-unsupported' } });
    expect(summaryRefusal('summary-failed: x')?.status).toBe(502);
    expect(summaryRefusal('summary-busy: x')?.body.code).toBe('summary-busy');
    expect(summaryRefusal('timeout')).toBeNull();
  });
});

describe("the seed's signed send id (Bugbot, #2841)", () => {
  it('is a send id only the server makes, for one chat, checked under the session secret', () => {
    const id = summarySeedSendId('ws-1', 'secret-a');
    expect(id).toMatch(/^seed-[0-9a-f]{48}$/);
    expect(id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(summarySeedSendId('ws-1', 'secret-a')).toBe(id);
    expect(summarySeedSendId('ws-2', 'secret-a')).not.toBe(id);
    const env = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'secret-a';
    try {
      expect(isSummarySeedSendId('ws-1', id)).toBe(true);
      expect(isSummarySeedSendId('ws-2', id)).toBe(false);
      expect(isSummarySeedSendId('ws-1', summarySeedSendId('ws-1', 'secret-c'))).toBe(false);
      expect(isSummarySeedSendId('ws-1', 'seed-0000')).toBe(false);
      expect(isSummarySeedSendId('ws-1', '3b1f0c3e-0000-4000-8000-000000000000')).toBe(false);
      expect(isSummarySeedSendId('ws-1', null)).toBe(false);
    } finally {
      if (env === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = env;
    }
  });
});
