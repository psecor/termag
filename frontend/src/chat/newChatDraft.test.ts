import { describe, expect, it } from 'vitest';
import {
  clearNewChatDraft, EMPTY_NEW_CHAT_DRAFT, newChatDraftKey, parseNewChatDraft, readNewChatDraft, serializeNewChatDraft, writeNewChatDraft,
} from './newChatDraft';

function memoryStore(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null,
    getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); },
  };
}

describe('newChatDraft', () => {
  it('is kept per account, and nowhere without one', () => {
    const store = memoryStore();
    writeNewChatDraft(store, 'u1', { ...EMPTY_NEW_CHAT_DRAFT, message: 'hello' });
    expect(readNewChatDraft(store, 'u1')?.message).toBe('hello');
    expect(readNewChatDraft(store, 'u2')).toBeNull();
    expect(newChatDraftKey(null)).toBeNull();
    writeNewChatDraft(store, null, { ...EMPTY_NEW_CHAT_DRAFT, message: 'nobody' });
    expect(store.length).toBe(1);
  });

  it('removes an empty draft rather than keeping it, and clears on demand', () => {
    const store = memoryStore();
    writeNewChatDraft(store, 'u1', { ...EMPTY_NEW_CHAT_DRAFT, box: 'b1' });
    expect(store.length).toBe(1);
    writeNewChatDraft(store, 'u1', EMPTY_NEW_CHAT_DRAFT);
    expect(store.length).toBe(0);
    expect(serializeNewChatDraft(EMPTY_NEW_CHAT_DRAFT)).toBeNull();
    writeNewChatDraft(store, 'u1', { ...EMPTY_NEW_CHAT_DRAFT, message: 'x' });
    clearNewChatDraft(store, 'u1');
    expect(readNewChatDraft(store, 'u1')).toBeNull();
  });

  it('round-trips every field it keeps', () => {
    const d = {
      ...EMPTY_NEW_CHAT_DRAFT, message: 'm', project: 'p1', fromRepository: true,
      more: [{ kind: 'listed' as const, fullName: 'acme/api', defaultBranch: 'trunk' }], environment: 'env', box: 'b1',
      name: 'n', boxName: 'bn', checkout: { box: 'b1', choice: 'own' }, worktreeBase: 'checkout' as const, orchestrate: true,
      scheduled: true, size: { for: 'https://github.com/acme/web.git', value: 'large' as const }, disk: { for: null, value: '200' },
    };
    expect(parseNewChatDraft(serializeNewChatDraft(d))).toEqual(d);
  });

  it('reads anything malformed as never picked, and keeps no field it does not know (no trust, no attachments)', () => {
    expect(parseNewChatDraft('{nope')).toBeNull();
    expect(parseNewChatDraft('[]')).toBeNull();
    expect(parseNewChatDraft(JSON.stringify({ v: 2, message: 'later version' }))).toBeNull();
    const d = parseNewChatDraft(JSON.stringify({
      v: 1, message: 7, project: { id: 'p' }, box: 'b'.repeat(201), more: [{ fullName: '../etc', defaultBranch: 'main' }, { fullName: 'acme/web', defaultBranch: 'main' }, null],
      worktreeBase: 'elsewhere', size: { for: null, value: 'huge' }, disk: { for: 3, value: '100' }, checkout: { box: 1, choice: 'x' },
      trusted: true, chatTrusted: true, images: ['data:image/png;base64,AAAA'],
      schedule: { tier: 'full', prompt: 'p', schedule: { preset: 'sometimes', weekday: -4 }, maxRunMinutes: 'lots', notifySlack: true },
    }))!;
    expect(d).toMatchObject({ message: '', project: null, box: null, worktreeBase: 'origin', size: null, disk: null, checkout: null });
    expect(d.more).toEqual([{ kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }]);
    expect(d.schedule).toMatchObject({ schedule: { preset: 'weekdays', weekday: 0 }, maxRunMinutes: 60, notifySlack: true });
    expect(d.schedule).not.toHaveProperty('tier');
    expect(d.schedule).not.toHaveProperty('prompt');
    // Where its notes go survives a reload; anything else is dropped.
    const kept = (notes: unknown) => parseNewChatDraft(JSON.stringify({ v: 1, schedule: { schedule: { preset: 'weekdays' }, notes } }))!.schedule;
    expect(kept('box')).toMatchObject({ notes: 'box' });
    expect(kept('mine')).toMatchObject({ notes: 'mine' });
    expect(kept('elsewhere')).not.toHaveProperty('notes');
    expect(d).not.toHaveProperty('trusted');
    expect(d).not.toHaveProperty('chatTrusted');
    expect(d).not.toHaveProperty('images');
  });

  it('says nothing when storage refuses to read or write', () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); }, removeItem: () => { throw new Error('blocked'); } };
    expect(readNewChatDraft(broken, 'u1')).toBeNull();
    expect(() => writeNewChatDraft(broken, 'u1', { ...EMPTY_NEW_CHAT_DRAFT, message: 'x' })).not.toThrow();
    expect(() => clearNewChatDraft(broken, 'u1')).not.toThrow();
    expect(readNewChatDraft(null, 'u1')).toBeNull();
  });
});
