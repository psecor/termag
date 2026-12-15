import { beforeEach, describe, expect, it } from 'vitest';
import { chromeFromHistory, composerChrome, forgetChrome, keepGrantedTrust, noChrome, rememberChrome, rememberedChrome, trustRank, updateRememberedChrome } from './composerChrome';

const untrusted = chromeFromHistory({ trust: { trusted: false, reason: null, mode: 'default' }, canTrust: true, imageInput: true, model: 'opus' });

beforeEach(() => forgetChrome());

describe('composerChrome', () => {
  it('reserves on a first open while loading, and only then', () => {
    expect(composerChrome({ live: null, remembered: null, loading: true })).toEqual({ chrome: noChrome, reserve: true });
    expect(composerChrome({ live: null, remembered: null, loading: false }).reserve).toBe(false);
    expect(composerChrome({ live: untrusted, remembered: null, loading: true }).reserve).toBe(false);
  });

  it('draws what was kept until the answer, then the answer', () => {
    const answered = { ...untrusted, imageInput: false };
    expect(composerChrome({ live: null, remembered: untrusted, loading: true })).toEqual({ chrome: untrusted, reserve: false });
    expect(composerChrome({ live: answered, remembered: untrusted, loading: false }).chrome).toBe(answered);
  });
});

describe('rememberChrome', () => {
  it('keeps each chat apart, and updates only a chat it kept', () => {
    rememberChrome('p1|main', untrusted);
    expect(rememberedChrome('p1|main')).toBe(untrusted);
    expect(rememberedChrome('p1|other')).toBeNull();
    updateRememberedChrome('p1|main', { trust: { trusted: true, reason: 'trusted' } as never });
    expect(rememberedChrome('p1|main')?.trust?.trusted).toBe(true);
    updateRememberedChrome('p2|main', { canTrust: true });
    expect(rememberedChrome('p2|main')).toBeNull();
  });

  it('reads a history answer as the composer does (no model is Sonnet)', () => {
    expect(chromeFromHistory({})).toEqual({ ...noChrome, model: 'sonnet' });
    expect(untrusted).toMatchObject({ canTrust: true, imageInput: true, effortInput: false, model: 'opus' });
    expect(chromeFromHistory({ imageInput: false, pdfInput: true }).pdfInput).toBe(false);
    expect(chromeFromHistory({ imageInput: true, pdfInput: true }).pdfInput).toBe(true);
  });
});

describe('keptEffort', () => {
  it('an ask thread\'s kept level, and none for default, an unknown word or none', async () => {
    const { chromeFromHistory } = await import('./composerChrome');
    expect(chromeFromHistory({ keptEffort: 'high' }).keptEffort).toBe('high');
    expect([chromeFromHistory({ keptEffort: 'default' }), chromeFromHistory({ keptEffort: 'ultra' }), chromeFromHistory({})].map(c => c.keptEffort)).toEqual([null, null, null]);
  });
});

describe('keepGrantedTrust', () => {
  const projectTrusted = { trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked' as const, projectTrusted: true };
  const sessionTrusted = { trusted: true, reason: 'trusted' as const, mode: 'bypassPermissions' };

  it('ranks a session trust above a trusted project above none', () => {
    expect([trustRank(null), trustRank({ trusted: false, reason: null, mode: 'default' }), trustRank(projectTrusted), trustRank(sessionTrusted)]).toEqual([0, 0, 1, 2]);
  });

  it('keeps the grant over a reply that says less (the stale reply that raced the trust POST)', () => {
    // The failing chrome tests' shape: the session grant stands though history still says read only.
    expect(keepGrantedTrust({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked', projectTrusted: false }, sessionTrusted)).toBe(sessionTrusted);
    // Trusting the project, with history still saying the project has no tick.
    expect(keepGrantedTrust({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked', projectTrusted: false }, projectTrusted)).toBe(projectTrusted);
  });

  it('lets a fresher reply that allows more win (another tab lifted the session), and passes a reply through with no grant', () => {
    expect(keepGrantedTrust(sessionTrusted, projectTrusted)).toBe(sessionTrusted);
    expect(keepGrantedTrust(projectTrusted, null)).toBe(projectTrusted);
    expect(keepGrantedTrust(null, null)).toBeNull();
  });
});
