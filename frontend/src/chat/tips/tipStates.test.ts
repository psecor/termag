import { describe, expect, it, vi } from 'vitest';
import type { TipState } from '../../services/api';
import { createTipStates, type TipStatesApi } from './tipStates';

// The store's writes against slow or failed replies (Bugbot, #2661): a reply never puts back what the person has
// since changed, and a failed shown mark is taken back so the next showing tries again.
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const row = (tipId: string, over: Partial<TipState> = {}): TipState => ({ tipId, shownAt: null, kind: null, until: null, ...over });

function store(over: Partial<TipStatesApi> = {}) {
  const api: TipStatesApi = {
    list: vi.fn(async () => []),
    shown: vi.fn(async tipId => row(tipId, { shownAt: '2026-12-08T10:00:00.000Z' })),
    answer: vi.fn(async tipId => row(tipId, { shownAt: '2026-12-08T10:00:00.000Z', kind: 'dismiss' })),
    undo: vi.fn(async () => {}),
    ...over,
  };
  return { s: createTipStates(api), api };
}

describe('tipStates', () => {
  it('a shown reply that lands after a dismiss keeps the dismiss', async () => {
    const reply = deferred<TipState>();
    const { s } = store({ shown: vi.fn(() => reply.promise) });
    await s.load();
    const marking = s.shown('a');
    await s.answer('a', { dismiss: true });
    reply.resolve(row('a', { shownAt: '2026-12-08T10:00:00.000Z' }));
    await marking;
    expect(s.get()?.find(x => x.tipId === 'a')).toMatchObject({ kind: 'dismiss', shownAt: '2026-12-08T10:00:00.000Z' });
  });

  it('a failed shown mark is taken back, so the next showing tries again', async () => {
    const shown = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(row('a', { shownAt: '2026-12-08T11:00:00.000Z' }));
    const { s } = store({ shown });
    await s.load();
    await s.shown('a');
    expect(s.get()?.find(x => x.tipId === 'a')?.shownAt).toBeNull();
    await s.shown('a');
    expect(shown).toHaveBeenCalledTimes(2);
    expect(s.get()?.find(x => x.tipId === 'a')?.shownAt).toBe('2026-12-08T11:00:00.000Z');
  });

  it('an answer reply that lands after an undo is not put back', async () => {
    const reply = deferred<TipState>();
    const { s } = store({ answer: vi.fn(() => reply.promise) });
    await s.load();
    const answering = s.answer('a', { snooze: 'week' });
    expect(s.get()?.find(x => x.tipId === 'a')?.kind).toBe('snooze');
    await s.undo('a');
    reply.resolve(row('a', { kind: 'snooze', until: '2026-12-15T10:00:00.000Z' }));
    await answering;
    expect(s.get()?.find(x => x.tipId === 'a')).toMatchObject({ kind: null, until: null });
  });

  it('a failed answer reads the list again and throws', async () => {
    const list = vi.fn(async () => [row('a', { shownAt: '2026-12-08T10:00:00.000Z' })]);
    const { s } = store({ list, answer: vi.fn(async () => { throw new Error('down'); }) });
    await s.load();
    await expect(s.answer('a', { dismiss: true })).rejects.toThrow('not saved');
    expect(list).toHaveBeenCalledTimes(2);
    expect(s.get()?.find(x => x.tipId === 'a')?.kind).toBeNull();
  });
});
